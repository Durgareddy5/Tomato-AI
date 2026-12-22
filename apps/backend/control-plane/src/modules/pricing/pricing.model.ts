/** One price version of a model (platform.provider_pricing). Decimals are strings: money is exact. */
export interface PriceVersion {
  id: string;
  provider: string;
  model: string;
  inputPer1M: string;
  cachedInputPer1M: string | null;
  outputPer1M: string;
  usdInrRate: string;
  usdInrRateDate: string;
  usdInrRateSource: string;
  priceSource: string;
  priceCheckedOn: string;
  /** ISO time, or '-infinity' for "in force since before we checked". */
  effectiveFrom: string;
  effectiveTo: string | null;
}

/** The USD->INR rate stamped on newly created price versions. */
export interface UsdInrRate {
  rate: string;
  /** The day the rate was published for (YYYY-MM-DD). */
  date: string;
  source: string;
}
