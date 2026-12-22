import type { PiiType } from '@tomato/core';
import { isValidVerhoeff } from './verhoeff';

/**
 * Finds Indian PII in text (docs/ARCHITECTURE.md §8.1): phone numbers,
 * emails, Aadhaar and PAN numbers. Built to be precise, because a false
 * positive damages business data the model needs: order IDs, amounts and
 * dates are never matched.
 *
 * How each match is kept honest:
 * - Every pattern is anchored by look-arounds, so it never starts or ends in
 *   the middle of a longer word or number.
 * - A number glued to a letter or digit by `-` or `/` (`TMT-9876543210`,
 *   `INV/9876543210`) or after `#` is an identifier, not a phone number.
 * - A number after a currency sign (`₹`, `Rs`, `INR`, `$`) is an amount.
 * - Aadhaar needs a valid Verhoeff check digit; PAN needs a valid holder
 *   type in its 4th letter.
 *
 * The regexes are compiled once (§5.2) and avoid nested quantifiers, so the
 * scan is linear in the text length, even on hostile input.
 */
export interface PiiMatch {
  type: PiiType;
  /** UTF-16 offsets into the scanned text: `text.slice(start, end) === value`. */
  start: number;
  end: number;
  /** Exactly as written. */
  value: string;
  /**
   * One spelling per real value, so `+91 98765 43210` and `9876543210` get
   * the same token (§8.2 "Consistent"): phone = its 10 digits, email = lower
   * case, Aadhaar = its 12 digits, PAN = upper case.
   */
  canonical: string;
}

/** Before an identifier or amount: what a phone or Aadhaar match must not follow. */
const NOT_AFTER_ID = String.raw`[\w@+#]|\d\.|[A-Za-z0-9][-/]|(?:₹|[Rr][Ss]\.?|INR|\$) ?`;

/**
 * Optional +91 or 0, then 10 digits starting with 6-9, single spaces or
 * dashes allowed between digits. Not followed by more of the number: a
 * letter or digit, `-digit`, or a decimal part (`9876543210.50` is an
 * amount). A UPI handle (`9876543210@ybl`) still has its number found; in a
 * real email the email is longer and wins.
 */
const PHONE = new RegExp(
  String.raw`(?<!${NOT_AFTER_ID})(?:\+91[ -]?|0)?[6-9](?:[ -]?\d){9}(?!\w|-\d|[.,]\d)`,
  'g',
);

/**
 * 12 digits in groups of 4, one consistent separator (space, dash or none),
 * never starting with 0 or 1 (UIDAI). Not followed by another group: a 16-
 * digit card number is not an Aadhaar number. The checksum is checked after.
 */
const AADHAAR = new RegExp(
  String.raw`(?<!${NOT_AFTER_ID}|\d[ -])[2-9]\d{3}([ -]?)\d{4}\1\d{4}(?!\w|[ -]\d)`,
  'g',
);

/**
 * RFC-practical: a local part, `@`, dot-separated labels, a 2-24 letter
 * TLD. The look-behind forces the match to start where a run of local-part
 * characters starts, which keeps the scan linear. A trailing sentence dot
 * is not part of the address.
 */
const EMAIL =
  /(?<![\w.%+-])[\w.%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})*\.[A-Za-z]{2,24}(?![\w-]|\.[A-Za-z0-9])/g;

/**
 * 5 letters, 4 digits, 1 letter; the 4th letter is the holder type:
 * Person, Company, HUF, Firm, AOP, Trust, BOI, Local authority, artificial
 * Juridical person, Government. Accepted in any case, as people type it.
 */
const PAN = /(?<![\w-])[A-Za-z]{3}[ABCFGHJLPTabcfghjlpt][A-Za-z]\d{4}[A-Za-z](?![\w-])/g;

/** Every pattern needs a digit or an `@`: text without one cannot contain PII. */
const MAY_CONTAIN_PII = /[\d@]/;

const digitsOf = (s: string) => s.replace(/\D/g, '');

interface Detector {
  type: PiiType;
  pattern: RegExp;
  canonical: (value: string) => string;
  accept?: (canonical: string) => boolean;
}

const DETECTORS: readonly Detector[] = [
  { type: 'EMAIL', pattern: EMAIL, canonical: (v) => v.toLowerCase() },
  {
    type: 'AADHAAR',
    pattern: AADHAAR,
    canonical: digitsOf,
    accept: isValidVerhoeff,
  },
  { type: 'PHONE', pattern: PHONE, canonical: (v) => digitsOf(v).slice(-10) },
  { type: 'PAN', pattern: PAN, canonical: (v) => v.toUpperCase() },
];

/**
 * All PII in `text`, sorted by position, never overlapping. When two
 * matches overlap, the longer one wins (an email whose local part is a
 * phone number is one email), then the earlier one.
 */
export function detectPii(text: string): PiiMatch[] {
  if (!MAY_CONTAIN_PII.test(text)) return [];

  const found: PiiMatch[] = [];
  for (const { type, pattern, canonical, accept } of DETECTORS) {
    for (const m of text.matchAll(pattern)) {
      const value = m[0];
      const normal = canonical(value);
      if (accept && !accept(normal)) continue;
      found.push({ type, start: m.index, end: m.index + value.length, value, canonical: normal });
    }
  }
  if (found.length <= 1) return found;

  found.sort((a, b) => a.start - b.start || b.end - b.start - (a.end - a.start));
  const kept: PiiMatch[] = [];
  for (const match of found) {
    const last = kept.at(-1);
    if (!last || match.start >= last.end) {
      kept.push(match);
    } else if (match.end - match.start > last.end - last.start) {
      kept[kept.length - 1] = match; // starts inside `last` but is longer
    }
  }
  return kept;
}
