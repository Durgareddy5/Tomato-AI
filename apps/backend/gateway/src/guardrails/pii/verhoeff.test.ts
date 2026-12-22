import { describe, expect, it } from 'vitest';
import { isValidVerhoeff, verhoeffCheckDigit } from './verhoeff';

describe('Verhoeff checksum', () => {
  it('matches the published examples', () => {
    // Worked examples from Verhoeff's scheme: 236 -> 3, 12345 -> 1.
    expect(verhoeffCheckDigit('236')).toBe(3);
    expect(verhoeffCheckDigit('12345')).toBe(1);
    expect(isValidVerhoeff('2363')).toBe(true);
    expect(isValidVerhoeff('123451')).toBe(true);
  });

  it('a number with its check digit always validates', () => {
    for (let i = 0; i < 500; i++) {
      const body = String(23_412_341_234 + i * 7_919);
      expect(isValidVerhoeff(body + verhoeffCheckDigit(body))).toBe(true);
    }
  });

  it('catches every single-digit change and every neighbour swap', () => {
    const body = '98765432101';
    const valid = body + verhoeffCheckDigit(body);
    for (let i = 0; i < valid.length; i++) {
      for (let d = 0; d <= 9; d++) {
        if (String(d) === valid[i]) continue;
        expect(isValidVerhoeff(valid.slice(0, i) + d + valid.slice(i + 1))).toBe(false);
      }
      if (i + 1 < valid.length && valid[i] !== valid[i + 1]) {
        const swapped = valid.slice(0, i) + valid[i + 1] + valid[i] + valid.slice(i + 2);
        expect(isValidVerhoeff(swapped)).toBe(false);
      }
    }
  });

  it('rejects anything that is not only digits', () => {
    for (const bad of ['', '12a4', '1234 5678', '-123']) expect(isValidVerhoeff(bad)).toBe(false);
    expect(() => verhoeffCheckDigit('12a')).toThrow();
  });
});
