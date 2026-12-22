import { describe, expect, it } from 'vitest';
import { RBI_USD_INR_2026_12_21, usdInrRateFromEnv } from './fx';

describe('usdInrRateFromEnv', () => {
  it('defaults to the approved RBI rate for 21 Dec 2026', () => {
    expect(usdInrRateFromEnv({})).toEqual({
      rate: '92.3532',
      date: '2026-12-21',
      source: RBI_USD_INR_2026_12_21.source,
    });
  });

  it('takes all three settings together', () => {
    expect(
      usdInrRateFromEnv({
        USD_INR_RATE: '93.1',
        USD_INR_RATE_DATE: '2027-01-02',
        USD_INR_RATE_SOURCE: 'RBI',
      }),
    ).toEqual({ rate: '93.1', date: '2027-01-02', source: 'RBI' });
  });

  it('refuses a rate without its date and source, or a malformed one', () => {
    expect(() => usdInrRateFromEnv({ USD_INR_RATE: '93' })).toThrow(/together/);
    expect(() =>
      usdInrRateFromEnv({
        USD_INR_RATE: '93.12345',
        USD_INR_RATE_DATE: '2027-01-02',
        USD_INR_RATE_SOURCE: 'x',
      }),
    ).toThrow(/decimal places/);
    expect(() =>
      usdInrRateFromEnv({
        USD_INR_RATE: '0',
        USD_INR_RATE_DATE: '2027-01-02',
        USD_INR_RATE_SOURCE: 'x',
      }),
    ).toThrow(/positive/);
    expect(() =>
      usdInrRateFromEnv({
        USD_INR_RATE: '93',
        USD_INR_RATE_DATE: '2/1/2027',
        USD_INR_RATE_SOURCE: 'x',
      }),
    ).toThrow(/YYYY-MM-DD/);
  });
});
