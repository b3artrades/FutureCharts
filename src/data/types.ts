/** Contract specification for a tradable instrument. */
export interface SymbolSpec {
  /** Display / lookup symbol, e.g. "MNQ". */
  symbol: string;
  /** Long name shown in the symbol picker. */
  description: string;
  exchange: string;
  /** Minimum price increment. */
  tickSize: number;
  /** Dollar value of one tick for one contract. */
  tickValue: number;
  /** Price series this contract trades on (MNQ and NQ share "NQ"). */
  underlying: string;
  /** "futures" (default), "crypto" (spot pair, fractional sizes, 24/7 with days from 00:00 UTC) or "stock" (US stocks and ETFs, shares). */
  kind?: "futures" | "crypto" | "stock";
  /** Popularity, 0 = most traded (symbol search lists the top ones first). */
  rank?: number;
  /** What it is: a spot pair, a dated future or a perpetual (sorts it into Crypto, Futures or Perps). */
  contract?: "spot" | "future" | "perp";
  /** Dated futures: expiry (Unix seconds). */
  expiry?: number;
}

export interface Timeframe {
  id: string;
  label: string;
  /** Bar length in seconds (nominal for bars that aren't time-based). */
  seconds: number;
  /** Bars are not time-based (renko, tick, range...): no countdown, uneven spacing in time. */
  nonTime?: boolean;
  /** Changes to this key reset the chart's zoom (defaults to `id`). Lets settings tweaks keep the view. */
  viewKey?: string;
}

/** A single executed trade (time & sales print). */
export interface Trade {
  /** Unix time in milliseconds. */
  time: number;
  price: number;
  size: number;
  /** +1 = buyer-initiated (lifted the offer), -1 = seller-initiated. */
  side: 1 | -1;
}

/** Result of a live update to a bar series. */
export interface BarUpdate {
  /** True if a new bar was appended; false if the last bar changed. */
  appended: boolean;
}

export type FeedState = "loading" | "live" | "closed" | "error";
