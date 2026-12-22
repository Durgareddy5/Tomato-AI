/**
 * Exact fixed-point decimals for money (§7.3).
 *
 * A value is a bigint count of units at a fixed scale: at scale 4,
 * "92.3532" is 923532n. Sums and products of such values are exact, which
 * floating point is not (0.1 + 0.2 !== 0.3). Money never passes through a
 * JavaScript number.
 *
 * - Parsing never rounds: more decimals than the scale is an error, so a
 *   price can't be silently changed on the way in.
 * - Rounding happens only where the caller asks, with an explicit
 *   direction (a reservation rounds up, so it can never be too small).
 */

const DECIMAL_PATTERN = /^(-)?(\d+)(?:\.(\d+))?$/;

export function parseDecimal(text: string, scale: number): bigint {
  const match = DECIMAL_PATTERN.exec(text.trim());
  if (!match) throw new Error(`not a decimal number: "${text}"`);
  const [, sign, whole, fraction = ''] = match;
  if (fraction.length > scale) {
    throw new Error(`"${text}" has more than ${scale} decimal places`);
  }
  const units = BigInt(whole!) * 10n ** BigInt(scale) + BigInt(fraction.padEnd(scale, '0') || '0');
  return sign ? -units : units;
}

/** Units at `scale` -> "123.4500" (always exactly `scale` decimals). */
export function formatDecimal(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, '0');
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale);
  return `${negative ? '-' : ''}${whole}${scale > 0 ? `.${fraction}` : ''}`;
}

/**
 * - 'up':      ceiling (toward +infinity). Reservations: never too small.
 * - 'down':    floor (toward -infinity).
 * - 'half_up': nearest; a tie goes away from zero (commercial rounding).
 */
export type Rounding = 'up' | 'down' | 'half_up';

/** numerator / denominator as an integer, rounded as asked. */
export function divide(numerator: bigint, denominator: bigint, rounding: Rounding): bigint {
  if (denominator <= 0n) throw new Error('denominator must be positive');
  // bigint division truncates toward zero; correct it per direction.
  const quotient = numerator / denominator;
  const remainder = numerator % denominator; // same sign as numerator
  if (remainder === 0n) return quotient;
  const negative = numerator < 0n;
  switch (rounding) {
    case 'up':
      return negative ? quotient : quotient + 1n;
    case 'down':
      return negative ? quotient - 1n : quotient;
    case 'half_up': {
      const twice = (negative ? -remainder : remainder) * 2n;
      if (twice < denominator) return quotient;
      return negative ? quotient - 1n : quotient + 1n;
    }
  }
}

/** Changes the scale of a value, rounding as asked when precision is lost. */
export function rescale(units: bigint, from: number, to: number, rounding: Rounding): bigint {
  if (to >= from) return units * 10n ** BigInt(to - from);
  return divide(units, 10n ** BigInt(from - to), rounding);
}
