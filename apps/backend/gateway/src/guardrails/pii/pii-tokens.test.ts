import { describe, expect, it } from 'vitest';
import { detectPii } from './pii-detector';
import {
  couldBeTokenStart,
  MAX_TOKEN_LENGTH,
  maskText,
  TOKEN_PATTERN,
  tokenName,
  tokenText,
} from './pii-tokens';

describe('PII tokens', () => {
  it('formats tokens and masks', () => {
    expect(tokenText(tokenName('PHONE', 'a7f3c9d2e1ffff'))).toBe('[PHONE_a7f3c9d2e1]');
    expect(maskText('AADHAAR')).toBe('[AADHAAR_REDACTED]');
    expect(MAX_TOKEN_LENGTH).toBe('[AADHAAR_0123456789]'.length);
  });

  it('TOKEN_PATTERN finds complete tokens only', () => {
    const text =
      'a [PHONE_a7f3c9d2e1] b [EMAIL_0123456789] [PHONE_REDACTED] [PHONE_a7f3] [SSN_0123456789]';
    expect([...text.matchAll(TOKEN_PATTERN)].map((m) => [m[1], m[2]])).toEqual([
      ['PHONE_a7f3c9d2e1', 'PHONE'],
      ['EMAIL_0123456789', 'EMAIL'],
    ]);
  });

  it('the detector never mistakes a token or a mask for PII, even an all-digit suffix', () => {
    for (const t of [
      '[PHONE_9876543210]',
      '[AADHAAR_2341234123]',
      '[PAN_REDACTED]',
      '[EMAIL_0123456789]',
    ]) {
      expect(detectPii(`see ${t} here`)).toEqual([]);
    }
  });

  it.each([
    ['[', true],
    ['[P', true],
    ['[PH', true],
    ['[PHONE', true],
    ['[PHONE_', true],
    ['[PHONE_a7f3', true],
    ['[PHONE_a7f3c9d2e1', true], // all 10 there, waiting for the `]`
    ['[AADHAAR_0123456789', true],
    ['[PHONE_a7f3c9d2e1]', false], // complete: nothing to wait for
    ['[PHONE_a7f3c9d2e12', false], // too long
    ['[PHONE_XYZ', false], // not hex
    ['[Python', false],
    ['[x', false],
    ['[SSN_', false],
    ['[REDACTED', false],
    ['no bracket', false],
  ])('couldBeTokenStart(%j) = %s', (tail, expected) => {
    expect(couldBeTokenStart(tail)).toBe(expected);
  });
});
