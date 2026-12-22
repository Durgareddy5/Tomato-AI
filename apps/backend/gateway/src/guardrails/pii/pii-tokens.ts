import { PII_TYPES, type PiiType } from '@tomato/core';

/**
 * What replaces a value in text (§8.2):
 * - token `[PHONE_a7f3c9d2e1]`: the type, then the first 10 hex characters
 *   (40 bits) of the value's fingerprint. Restorable, in this scope only.
 * - mask `[PHONE_REDACTED]`: the value is gone for good.
 * Neither can be mistaken for PII by the detector: the hex suffix follows
 * `_`, a word character, so it can never start a phone or Aadhaar match.
 * Both are plain ASCII without `"` or `\`, so a replacement inside a JSON
 * string (tool-call arguments) keeps the JSON valid, and so does restoring:
 * no detected value contains a quote or a backslash.
 */
export const TOKEN_SUFFIX_LENGTH = 10;

export const tokenName = (type: PiiType, fingerprint: string) =>
  `${type}_${fingerprint.slice(0, TOKEN_SUFFIX_LENGTH)}`;
export const tokenText = (name: string) => `[${name}]`;
export const maskText = (type: PiiType) => `[${type}_REDACTED]`;

/** A complete token in text; group 1 = its name (`PHONE_a7f3c9d2e1`), group 2 = the type. */
export const TOKEN_PATTERN = new RegExp(
  String.raw`\[((${PII_TYPES.join('|')})_[0-9a-f]{${TOKEN_SUFFIX_LENGTH}})\]`,
  'g',
);

/** The longest token: `[AADHAAR_` + 10 + `]`. A stream holds back at most this much minus one. */
export const MAX_TOKEN_LENGTH =
  Math.max(...PII_TYPES.map((t) => t.length)) + TOKEN_SUFFIX_LENGTH + 3;

/**
 * Whether `tail` (text from a `[` to the end of what has arrived) could
 * still grow into a token: `[`, `[PH`, `[PHONE_a7`… A stream keeps such a
 * tail back until the next chunk decides it (§8.2 "Stream-safe").
 */
export function couldBeTokenStart(tail: string): boolean {
  if (tail[0] !== '[' || tail.length >= MAX_TOKEN_LENGTH) return false;
  const body = tail.slice(1);
  const underscore = body.indexOf('_');
  if (underscore === -1) return PII_TYPES.some((t) => t.startsWith(body));
  const type = body.slice(0, underscore);
  const suffix = body.slice(underscore + 1);
  return (
    (PII_TYPES as readonly string[]).includes(type) &&
    suffix.length <= TOKEN_SUFFIX_LENGTH && // all 10 there, `]` still to come
    /^[0-9a-f]*$/.test(suffix)
  );
}
