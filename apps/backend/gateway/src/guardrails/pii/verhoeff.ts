/**
 * The Verhoeff checksum, which the last digit of every Aadhaar number
 * satisfies (UIDAI). It catches every single-digit error and every swap of
 * two neighbouring digits, so a random 12-digit number (an order ID, a
 * tracking number) passes only 1 time in 10. That is what lets the
 * detector tell an Aadhaar number from other 12-digit numbers (§8.1).
 */

/** Multiplication table of the dihedral group D5. */
const D: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 2, 3, 4, 0, 6, 7, 8, 9, 5],
  [2, 3, 4, 0, 1, 7, 8, 9, 5, 6],
  [3, 4, 0, 1, 2, 8, 9, 5, 6, 7],
  [4, 0, 1, 2, 3, 9, 5, 6, 7, 8],
  [5, 9, 8, 7, 6, 0, 4, 3, 2, 1],
  [6, 5, 9, 8, 7, 1, 0, 4, 3, 2],
  [7, 6, 5, 9, 8, 2, 1, 0, 4, 3],
  [8, 7, 6, 5, 9, 3, 2, 1, 0, 4],
  [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
];

/** Position-dependent permutation: row i is applied to the i-th digit from the right. */
const P: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
  [1, 5, 7, 6, 2, 8, 3, 0, 9, 4],
  [5, 8, 0, 3, 7, 9, 6, 1, 4, 2],
  [8, 9, 1, 6, 0, 4, 3, 5, 2, 7],
  [9, 4, 5, 3, 1, 2, 6, 8, 7, 0],
  [4, 2, 8, 6, 5, 7, 3, 9, 0, 1],
  [2, 7, 9, 3, 8, 0, 6, 4, 1, 5],
  [7, 0, 4, 6, 9, 1, 3, 2, 5, 8],
];

/** Inverse of each element of D5. */
const INV: readonly number[] = [0, 4, 3, 2, 1, 5, 6, 7, 8, 9];

/** Runs the checksum over digits; `offset` 1 leaves room for a check digit. */
function checksum(digits: string, offset: number): number {
  let c = 0;
  for (let i = 0; i < digits.length; i++) {
    const digit = digits.charCodeAt(digits.length - 1 - i) - 48;
    c = D[c]![P[(i + offset) % 8]![digit]!]!;
  }
  return c;
}

const DIGITS = /^\d+$/;

/** True when the last digit is the Verhoeff check digit of the rest. */
export function isValidVerhoeff(digits: string): boolean {
  return DIGITS.test(digits) && checksum(digits, 0) === 0;
}

/** The check digit to append to `digits` (used by tests to build valid numbers). */
export function verhoeffCheckDigit(digits: string): number {
  if (!DIGITS.test(digits)) throw new Error('digits only');
  return INV[checksum(digits, 1)]!;
}
