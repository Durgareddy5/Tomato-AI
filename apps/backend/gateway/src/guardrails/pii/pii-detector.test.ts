import { describe, expect, it } from 'vitest';
import { detectPii } from './pii-detector';
import { verhoeffCheckDigit } from './verhoeff';

/** A synthetic Aadhaar number with a valid check digit (never a real person's). */
const aadhaar = (first11: string) => first11 + verhoeffCheckDigit(first11);
const VALID_AADHAAR = aadhaar('23412341234');
const spaced = (n: string, sep: string) =>
  `${n.slice(0, 4)}${sep}${n.slice(4, 8)}${sep}${n.slice(8)}`;
/** The same 12 digits with the last one changed: the checksum fails. */
const INVALID_AADHAAR = VALID_AADHAAR.slice(0, 11) + ((Number(VALID_AADHAAR[11]) + 1) % 10);

const found = (text: string) => detectPii(text).map((m) => [m.type, m.value]);
const one = (text: string) => {
  const matches = detectPii(text);
  expect(matches).toHaveLength(1);
  return matches[0]!;
};

describe('detectPii', () => {
  describe('phone numbers (IN)', () => {
    it.each([
      ['9876543210'],
      ['+91 98765 43210'],
      ['+91-9876543210'],
      ['+919876543210'],
      ['09876543210'],
      ['98765-43210'],
      ['987 654 3210'],
      ['6000000000'],
    ])('finds %s, canonical = its 10 digits', (phone) => {
      const m = one(`Call me on ${phone} please`);
      expect(m).toMatchObject({ type: 'PHONE', value: phone });
      expect(m.canonical).toBe(phone.replace(/\D/g, '').slice(-10));
    });

    it('finds it at the edges of the text and next to punctuation', () => {
      expect(found('9876543210')).toEqual([['PHONE', '9876543210']]);
      expect(found('(9876543210).')).toEqual([['PHONE', '9876543210']]);
      expect(found('Ph:9876543210, thanks')).toEqual([['PHONE', '9876543210']]);
      expect(found('Tel.9876543210')).toEqual([['PHONE', '9876543210']]);
      expect(found('मेरा नंबर 9876543210 है')).toEqual([['PHONE', '9876543210']]);
    });

    it('still finds the number inside a UPI handle', () => {
      expect(found('pay 9876543210@ybl now')).toEqual([['PHONE', '9876543210']]);
    });

    it.each([
      ['starts with 5', 'call 5876543210'],
      ['9 digits', 'call 987654321'],
      ['11 digits', 'call 98765432101'],
      ['13 digits', 'id 9876543210123'],
      ['glued to letters', 'ref9876543210'],
    ])('ignores a number that is not a phone (%s)', (_why, text) => {
      expect(found(text)).toEqual([]);
    });
  });

  describe('never alters order IDs, amounts or dates', () => {
    it.each([
      ['TMT-1042'],
      ['TMT-9876543210'],
      ['ORD/9876543210'],
      ['order #9876543210'],
      ['SKU-23412341234' + verhoeffCheckDigit('23412341234')],
      ['₹9876543210'],
      ['₹ 9876543210'],
      ['Rs. 9876543210'],
      ['rs 9876543210'],
      ['INR 9876543210'],
      ['$9876543210'],
      ['9876543210.50'],
      ['0.9876543210'],
      ['₹1,299.00'],
      ['2026-12-22'],
      ['22/12/2026'],
      ['22-12-2026 10:30'],
      ['1766400000'], // a Unix timestamp
      ['9876543210-1'],
    ])('%s', (text) => {
      expect(found(`Refund for ${text} approved`)).toEqual([]);
    });

    it('the doc example: the phone is found, the order ID is not', () => {
      expect(found('Call me on 9876543210 about TMT-1042')).toEqual([['PHONE', '9876543210']]);
    });
  });

  describe('emails', () => {
    it.each([
      'priya.sharma+orders@example.co.in',
      'a_b-c%d@sub-domain.example.com',
      'x@y.io',
      '9876543210@example.com',
    ])('finds %s as one email', (email) => {
      expect(found(`write to ${email} today`)).toEqual([['EMAIL', email]]);
    });

    it('canonical is lower case; a sentence dot is not part of it', () => {
      const m = one('Mail Priya.Sharma@Example.COM.');
      expect(m).toMatchObject({
        value: 'Priya.Sharma@Example.COM',
        canonical: 'priya.sharma@example.com',
      });
    });

    it.each(['a@b', 'x@y.c', '@handle', 'name@ okaxis', 'user@domain.c0m'])(
      'ignores %s',
      (text) => {
        expect(found(`say ${text} here`)).toEqual([]);
      },
    );
  });

  describe('Aadhaar', () => {
    it.each(['', ' ', '-'])('finds a valid number with separator "%s"', (sep) => {
      const written = spaced(VALID_AADHAAR, sep);
      const m = one(`my aadhaar is ${written}.`);
      expect(m).toMatchObject({ type: 'AADHAAR', value: written, canonical: VALID_AADHAAR });
    });

    it('needs a valid Verhoeff checksum, and finds nothing else in the digits', () => {
      expect(found(`my aadhaar is ${INVALID_AADHAAR}`)).toEqual([]);
      expect(found(`my aadhaar is ${spaced(INVALID_AADHAAR, ' ')}`)).toEqual([]);
    });

    it('a phone-like start inside an invalid 12-digit number is not a phone', () => {
      const twelve = aadhaar('98765432101');
      const broken = twelve.slice(0, 11) + ((Number(twelve[11]) + 1) % 10);
      expect(found(`ref ${broken}`)).toEqual([]);
    });

    it.each([
      ['starts with 1', aadhaar('13412341234')],
      ['starts with 0', aadhaar('03412341234')],
      [
        'mixed separators',
        `${VALID_AADHAAR.slice(0, 4)} ${VALID_AADHAAR.slice(4, 8)}-${VALID_AADHAAR.slice(8)}`,
      ],
      ['a 16-digit card number', `${spaced(VALID_AADHAAR, ' ')} 1234`],
      ['13 digits', `${VALID_AADHAAR}1`],
    ])('ignores %s', (_why, text) => {
      expect(found(`number ${text} end`).filter(([t]) => t === 'AADHAAR')).toEqual([]);
    });
  });

  describe('PAN', () => {
    it.each(['P', 'C', 'H', 'F', 'A', 'T', 'B', 'L', 'J', 'G'])(
      'accepts holder type %s in the 4th position',
      (type) => {
        expect(found(`PAN ABC${type}E1234F`)).toEqual([['PAN', `ABC${type}E1234F`]]);
      },
    );

    it('accepts any case; canonical is upper case', () => {
      expect(one('pan abcpe1234f')).toMatchObject({ value: 'abcpe1234f', canonical: 'ABCPE1234F' });
    });

    it.each([
      'ABCDE1234F',
      'ABCPE1234',
      'XABCPE1234F',
      'ABCPE1234F9',
      'ABCPE1234F-2',
      'AB1PE1234F',
    ])('ignores %s', (text) => {
      expect(found(`code ${text} end`)).toEqual([]);
    });
  });

  it('overlap: a longer match that starts inside an earlier one replaces it', () => {
    // The phone match is "+91 9876543210"; the email starts at the 9 and is longer.
    expect(found('reach +91 9876543210@example.com')).toEqual([
      ['EMAIL', '9876543210@example.com'],
    ]);
  });

  it('finds several kinds in order, with offsets that slice back to the value', () => {
    const text = `Email a.b@c.in or call +91 98765 43210; PAN ABCPE1234F, UID ${VALID_AADHAAR}.`;
    const matches = detectPii(text);
    expect(matches.map((m) => m.type)).toEqual(['EMAIL', 'PHONE', 'PAN', 'AADHAAR']);
    for (const m of matches) expect(text.slice(m.start, m.end)).toBe(m.value);
  });

  it('returns nothing, cheaply, for text without a digit or @', () => {
    expect(detectPii('How do I return a damaged item?')).toEqual([]);
    expect(detectPii('')).toEqual([]);
  });

  it('stays linear on hostile input (no catastrophic backtracking)', () => {
    const hostile = [
      '9'.repeat(200_000),
      '9 '.repeat(100_000),
      'a.'.repeat(100_000) + '@',
      'a@' + 'b.'.repeat(100_000),
      '1234 '.repeat(50_000),
      'ABCPE'.repeat(50_000),
    ];
    for (const text of hostile) {
      // CPU time, not wall-clock, so a busy machine running the suite in parallel
      // cannot fail it. A quadratic scan of 200k characters would take minutes.
      const started = process.cpuUsage();
      detectPii(text);
      const used = process.cpuUsage(started);
      expect((used.user + used.system) / 1_000).toBeLessThan(2_000);
    }
  });
});
