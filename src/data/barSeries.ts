/**
 * Columnar OHLCV storage. Typed arrays keep large histories (hundreds of
 * thousands of bars) compact and fast to scan when drawing.
 *
 * `buyVolume` is stored from day one so delta / order flow can be derived
 * later without changing the storage format (sell volume = volume - buyVolume).
 */
export class BarSeries {
  time: Float64Array; // bar open time, unix seconds
  open: Float64Array;
  high: Float64Array;
  low: Float64Array;
  close: Float64Array;
  volume: Float64Array;
  buyVolume: Float64Array;
  length = 0;
  /**
   * Buy volume is real from this time on (unix s). Bars that end before it came
   * from history candles with no buy / sell split (counted half each): their delta
   * is unknown, not zero. -Infinity: every bar is real.
   */
  deltaFrom = -Infinity;
  /**
   * Live feeds: spans [from, to, from, to, ...] (unix s, oldest first, the last `to` may be
   * Infinity) where trades are complete. When set, a bar's delta is real if the bar overlaps
   * one (bars between saved islands of trades are history candles). Takes over from `deltaFrom`.
   */
  deltaSpans: number[] | null = null;

  constructor(capacity = 1024) {
    this.time = new Float64Array(capacity);
    this.open = new Float64Array(capacity);
    this.high = new Float64Array(capacity);
    this.low = new Float64Array(capacity);
    this.close = new Float64Array(capacity);
    this.volume = new Float64Array(capacity);
    this.buyVolume = new Float64Array(capacity);
  }

  get lastTime(): number {
    return this.length ? this.time[this.length - 1] : -Infinity;
  }

  push(t: number, o: number, h: number, l: number, c: number, v: number, bv: number): void {
    if (this.length === this.time.length) this.grow();
    const i = this.length++;
    this.time[i] = t;
    this.open[i] = o;
    this.high[i] = h;
    this.low[i] = l;
    this.close[i] = c;
    this.volume[i] = v;
    this.buyVolume[i] = bv;
  }

  /**
   * Adds one trade to the bar starting at `barTime`: updates the last bar if
   * it is the same bar, otherwise appends a new one. Returns true if appended.
   */
  applyTrade(barTime: number, price: number, size: number, side: number): boolean {
    const n = this.length;
    if (n > 0 && this.time[n - 1] === barTime) {
      const i = n - 1;
      if (price > this.high[i]) this.high[i] = price;
      if (price < this.low[i]) this.low[i] = price;
      this.close[i] = price;
      this.volume[i] += size;
      this.buyVolume[i] += side > 0 ? size : side === 0 ? size / 2 : 0;
      return false;
    }
    this.push(barTime, price, price, price, price, size, side > 0 ? size : side === 0 ? size / 2 : 0);
    return true;
  }

  /** Removes the oldest `k` bars (keeps memory and indicator work bounded for very long built series). */
  dropFront(k: number): void {
    k = Math.min(k, this.length);
    if (k <= 0) return;
    for (const a of [this.time, this.open, this.high, this.low, this.close, this.volume, this.buyVolume]) a.copyWithin(0, k, this.length);
    this.length -= k;
  }

  /** True when bar i's delta comes from real trades (some of the bar is at or after `deltaFrom`). */
  deltaKnown(i: number): boolean {
    const end = i + 1 < this.length ? this.time[i + 1] : Infinity;
    const sp = this.deltaSpans;
    if (sp) {
      const start = this.time[i];
      // Spans are few: a linear check.
      for (let k = 0; k + 1 < sp.length; k += 2) if (sp[k] < end && sp[k + 1] >= start) return true;
      return false;
    }
    if (this.deltaFrom === -Infinity) return true;
    return end > this.deltaFrom;
  }

    /** Index of the last bar with time <= t (binary search), or -1. */
  indexAtOrBefore(t: number): number {
    let lo = 0;
    let hi = this.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.time[mid] <= t) {
        ans = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return ans;
  }

  private grow(): void {
    const cap = this.time.length * 2;
    const re = (a: Float64Array) => {
      const b = new Float64Array(cap);
      b.set(a);
      return b;
    };
    this.time = re(this.time);
    this.open = re(this.open);
    this.high = re(this.high);
    this.low = re(this.low);
    this.close = re(this.close);
    this.volume = re(this.volume);
    this.buyVolume = re(this.buyVolume);
  }
}
