import { parseDecimal } from '@tomato/core';
import type { UsdInrRate } from './pricing.model';

/**
 * RBI reference rate for 21 Dec 2026, read from the official archive on
 * 22 Dec 2026 (the 22 Dec rate was not yet published). Approved 2026-12-22.
 */
export const RBI_USD_INR_2026_12_21: UsdInrRate = {
  rate: '92.3532',
  date: '2026-12-21',
  source: 'RBI reference rate, https://www.rbi.org.in/scripts/ReferenceRateArchive.aspx',
};

/**
 * The rate for NEW price versions. USD_INR_RATE, USD_INR_RATE_DATE and
 * USD_INR_RATE_SOURCE must be set together, or not at all: a rate without
 * its date and source can't be audited later.
 */
export function usdInrRateFromEnv(env: Record<string, string | undefined>): UsdInrRate {
  const { USD_INR_RATE: rate, USD_INR_RATE_DATE: date, USD_INR_RATE_SOURCE: source } = env;
  const given = [rate, date, source].filter((v) => v !== undefined && v.trim() !== '');
  if (given.length === 0) return RBI_USD_INR_2026_12_21;
  if (given.length !== 3) {
    throw new Error('Set USD_INR_RATE, USD_INR_RATE_DATE and USD_INR_RATE_SOURCE together.');
  }
  if (parseDecimal(rate!, 4) <= 0n)
    throw new Error('USD_INR_RATE must be positive (max 4 decimals).');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date!)) throw new Error('USD_INR_RATE_DATE must be YYYY-MM-DD.');
  return { rate: rate!.trim(), date: date!, source: source!.trim() };
}
