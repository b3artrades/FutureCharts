/**
 * Bar types that aren't plain time buckets.
 *
 * Trade-built (fed one trade at a time): renko, mean renko, unirenko, range,
 * tick, volume and delta bars. The last bar is always the one still forming,
 * like NinjaTrader / Sierra; a finished bar never changes again.
 *
 * Derived from time bars (recomputed from a base series): Heikin Ashi,
 * linear regression candles, LinReg Heikin Ashi and line break.
 */
import { BarSeries } from "./barSeries";
import { EXCHANGE_TZ, tzOffset } from "../time";

export interface TradeBuilder {
  readonly series: BarSeries;
  /** Adds one trade (`buy` = the buyer-initiated part of `size`). */
  trade(t: number, price: number, size: number, buy: number): void;
  /** Tick bars need real trades; the rest can also be fed synthetic ticks from 1-minute bars. */
  readonly needsRealTrades?: boolean;
}

function startBar(s: BarSeries, t: number, open: number, price: number, size: number, buy: number): void {
  s.push(t, open, Math.max(open, price), Math.min(open, price), price, size, buy);
}

function addToLast(s: BarSeries, price: number, size: number, buy: number): void {
  const i = s.length - 1;
  if (price > s.high[i]) s.high[i] = price;
  if (price < s.low[i]) s.low[i] = price;
  s.close[i] = price;
  s.volume[i] += size;
  s.buyVolume[i] += buy;
}

// --------------------------------------------------------------- count-based

/** A new bar every `n` trades. */
export class TickBars implements TradeBuilder {
  readonly series = new BarSeries(1 << 12);
  readonly needsRealTrades = true;
  private count = 0;
  constructor(private readonly n: number) {}
  trade(t: number, price: number, size: number, buy: number): void {
    if (!this.series.length || this.count >= this.n) {
      startBar(this.series, t, price, price, size, buy);
      this.count = 1;
    } else {
      addToLast(this.series, price, size, buy);
      this.count++;
    }
  }
}

/** A new bar every `n` contracts; a trade that overfills a bar is split into the next one. */
export class VolumeBars implements TradeBuilder {
  readonly series = new BarSeries(1 << 12);
  constructor(private readonly n: number) {}
  trade(t: number, price: number, size: number, buy: number): void {
    const s = this.series;
    let left = size;
    const buyFrac = size > 0 ? buy / size : 0;
    while (left > 1e-9) {
      if (!s.length || s.volume[s.length - 1] >= this.n - 1e-9) startBar(s, t, price, price, 0, 0);
      const take = Math.min(left, this.n - s.volume[s.length - 1]);
      addToLast(s, price, take, take * buyFrac);
      left -= take;
    }
  }
}

/** A new bar once the bar's delta (buy minus sell volume) reaches +n or -n. */
export class DeltaBars implements TradeBuilder {
  readonly series = new BarSeries(1 << 12);
  constructor(private readonly n: number) {}
  trade(t: number, price: number, size: number, buy: number): void {
    const s = this.series;
    const i = s.length - 1;
    const full = i >= 0 && Math.abs(2 * s.buyVolume[i] - s.volume[i]) >= this.n;
    if (i < 0 || full) startBar(s, t, price, price, size, buy);
    else addToLast(s, price, size, buy);
  }
}

// --------------------------------------------------------------- price-based

/** Range bars: every bar spans exactly `range` from low to high; gaps are filled with empty bars. */
export class RangeBars implements TradeBuilder {
  readonly series = new BarSeries(1 << 12);
  constructor(
    private readonly range: number,
    private readonly tick: number,
  ) {}
  trade(t: number, price: number, size: number, buy: number): void {
    const s = this.series;
    if (!s.length) {
      startBar(s, t, price, price, size, buy);
      return;
    }
    const eps = this.tick / 4;
    for (;;) {
      const i = s.length - 1;
      if (price > s.low[i] + this.range + eps) {
        const c = s.low[i] + this.range;
        s.high[i] = c;
        s.close[i] = c;
        const o = c + this.tick;
        s.push(t, o, o, o, o, 0, 0);
      } else if (price < s.high[i] - this.range - eps) {
        const c = s.high[i] - this.range;
        s.low[i] = c;
        s.close[i] = c;
        const o = c - this.tick;
        s.push(t, o, o, o, o, 0, 0);
      } else break;
    }
    addToLast(s, price, size, buy);
  }
}

export interface RenkoOptions {
  /** Brick size in price. */
  box: number;
  wicks: boolean;
  /** Mean renko: each brick is drawn opening at the midpoint of the previous brick. */
  mean?: boolean;
}

/**
 * Classic renko: a brick in the trend direction every `box`, a reversal needs
 * two boxes. The forming brick's close follows price.
 */
export class RenkoBars implements TradeBuilder {
  readonly series = new BarSeries(1 << 12);
  private lastOpen = NaN; // true open / close of the last finished brick
  private lastClose = NaN;
  private dir = 0;
  private hi = -Infinity; // price extremes while the current brick forms
  private lo = Infinity;
  constructor(private readonly o: RenkoOptions) {}

  private formingOpen(): number {
    return this.o.mean && this.dir !== 0 ? (this.lastOpen + this.lastClose) / 2 : this.lastClose;
  }

  trade(t: number, price: number, size: number, buy: number): void {
    const s = this.series;
    const B = this.o.box;
    if (!s.length) {
      this.lastClose = this.lastOpen = Math.round(price / B) * B;
      startBar(s, t, this.lastClose, price, 0, 0);
      this.hi = this.lo = price;
    }
    const eps = B * 1e-9;
    for (;;) {
      const up = this.dir >= 0 ? this.lastClose + B : this.lastOpen + B;
      const dn = this.dir <= 0 ? this.lastClose - B : this.lastOpen - B;
      let close: number;
      let open: number;
      if (price >= up - eps) {
        open = this.dir >= 0 ? this.lastClose : this.lastOpen;
        close = up;
      } else if (price <= dn + eps) {
        open = this.dir <= 0 ? this.lastClose : this.lastOpen;
        close = dn;
      } else break;
      // Finish the forming brick.
      const i = s.length - 1;
      const shownOpen = this.o.mean && this.dir !== 0 ? (this.lastOpen + this.lastClose) / 2 : open;
      s.open[i] = shownOpen;
      s.close[i] = close;
      const top = Math.max(shownOpen, close);
      const bot = Math.min(shownOpen, close);
      // A wick shows how far price pulled back against the brick before it completed.
      s.high[i] = this.o.wicks && close < open ? Math.max(top, this.hi) : top;
      s.low[i] = this.o.wicks && close > open ? Math.min(bot, this.lo) : bot;
      this.dir = close > open ? 1 : -1;
      this.lastOpen = open;
      this.lastClose = close;
      const fo = this.formingOpen();
      s.push(t, fo, fo, fo, fo, 0, 0);
      this.hi = this.lo = close;
    }
    this.hi = Math.max(this.hi, price);
    this.lo = Math.min(this.lo, price);
    const i = s.length - 1;
    s.close[i] = price;
    s.high[i] = Math.max(s.open[i], this.o.wicks ? this.hi : price);
    s.low[i] = Math.min(s.open[i], this.o.wicks ? this.lo : price);
    s.volume[i] += size;
    s.buyVolume[i] += buy;
  }
}

export interface UniRenkoOptions {
  trend: number; // price distance to continue
  reversal: number; // price distance to reverse
  offset: number; // new bar opens this far back from the prior close
  wicks: boolean;
}

/** Uni-Renko: separate continuation and reversal sizes, and an open offset that gives each bar a visible body. */
export class UniRenkoBars implements TradeBuilder {
  readonly series = new BarSeries(1 << 12);
  private ref = NaN; // close of the last finished bar
  private dir = 0;
  private hi = -Infinity;
  private lo = Infinity;
  constructor(private readonly o: UniRenkoOptions) {}
  trade(t: number, price: number, size: number, buy: number): void {
    const s = this.series;
    if (!s.length) {
      this.ref = price;
      startBar(s, t, price, price, 0, 0);
      this.hi = this.lo = price;
    }
    const eps = 1e-9;
    for (;;) {
      const up = this.ref + (this.dir >= 0 ? this.o.trend : this.o.reversal);
      const dn = this.ref - (this.dir <= 0 ? this.o.trend : this.o.reversal);
      let close: number;
      if (price >= up - eps) close = up;
      else if (price <= dn + eps) close = dn;
      else break;
      const d = close > this.ref ? 1 : -1;
      const i = s.length - 1;
      const open = this.ref - d * this.o.offset;
      s.open[i] = open;
      s.close[i] = close;
      s.high[i] = Math.max(open, close, this.o.wicks && d < 0 ? this.hi : -Infinity);
      s.low[i] = Math.min(open, close, this.o.wicks && d > 0 ? this.lo : Infinity);
      this.dir = d;
      this.ref = close;
      s.push(t, close, close, close, close, 0, 0);
      this.hi = this.lo = close;
    }
    this.hi = Math.max(this.hi, price);
    this.lo = Math.min(this.lo, price);
    const i = s.length - 1;
    s.close[i] = price;
    s.high[i] = Math.max(s.open[i], price, this.o.wicks ? this.hi : -Infinity);
    s.low[i] = Math.min(s.open[i], price, this.o.wicks ? this.lo : Infinity);
    s.volume[i] += size;
    s.buyVolume[i] += buy;
  }
}

// -------------------------------------------------------- derived from bars

export interface DerivedBuilder {
  readonly series: BarSeries;
  /** Brings the output up to date with the base series (the base's last bar may still be forming). */
  update(): void;
}

function linregAt(src: Float64Array, i: number, len: number): number {
  if (i < len - 1) return src[i];
  // Least squares over src[i-len+1..i], evaluated at the last point.
  const n = len;
  const sx = ((n - 1) * n) / 2;
  const sxx = ((n - 1) * n * (2 * n - 1)) / 6;
  let sy = 0;
  let sxy = 0;
  for (let k = 0; k < n; k++) {
    const v = src[i - n + 1 + k];
    sy += v;
    sxy += k * v;
  }
  const den = n * sxx - sx * sx;
  const slope = den === 0 ? 0 : (n * sxy - sx * sy) / den;
  return (sy - slope * sx) / n + slope * (n - 1);
}

export type CandleTransform = "ha" | "linreg" | "linreg-ha" | "r2-adaptive";

/** Pearson correlation of src[i-len+1..i] with the bar index, squared (Pine: math.pow(ta.correlation(close, bar_index, len), 2)); 0 when undefined. */
function r2At(src: Float64Array, i: number, len: number): number {
  if (i < len - 1) return 0;
  let sy = 0;
  let syy = 0;
  let sxy = 0;
  for (let k = 0; k < len; k++) {
    const y = src[i - len + 1 + k];
    sy += y;
    syy += y * y;
    sxy += k * y;
  }
  const n = len;
  const sx = ((n - 1) * n) / 2;
  const sxx = ((n - 1) * n * (2 * n - 1)) / 6;
  const cov = sxy / n - (sx / n) * (sy / n);
  const vx = sxx / n - (sx / n) ** 2;
  const vy = syy / n - (sy / n) ** 2;
  if (!(vx > 0) || !(vy > 1e-18)) return 0;
  const r = cov / Math.sqrt(vx * vy);
  return r === r ? Math.min(1, r * r) : 0;
}

/**
 * Heikin Ashi, linear regression candles, Heikin Ashi of linear regression candles,
 * and R-Squared Adaptive candles (Trend Architect): each of open / high / low / close is
 * blended between the real price and its linear regression, from 20% in choppy markets
 * (R² of close vs time ≤ 0.3) to 80% in clean trends (R² ≥ 0.8).
 */
export class TransformedBars implements DerivedBuilder {
  readonly series = new BarSeries(1 << 12);
  // Intermediate linreg OHLC (for linreg-ha).
  private lo = new Float64Array(0);
  private lh = new Float64Array(0);
  private ll = new Float64Array(0);
  private lc = new Float64Array(0);

  constructor(
    private readonly base: BarSeries,
    private readonly kind: CandleTransform,
    private readonly len = 11,
  ) {
    this.update();
  }

  update(): void {
    const b = this.base;
    const s = this.series;
    const n = b.length;
    // Recompute the last two bars (the previous one may have just closed) and append new ones.
    const from = Math.max(0, Math.min(s.length, n) - 2);
    s.length = from;
    if (this.lo.length < n) {
      const grow = (a: Float64Array) => {
        const x = new Float64Array(Math.max(n * 2, 1024));
        x.set(a);
        return x;
      };
      this.lo = grow(this.lo);
      this.lh = grow(this.lh);
      this.ll = grow(this.ll);
      this.lc = grow(this.lc);
    }
    for (let i = from; i < n; i++) {
      let o = b.open[i];
      let h = b.high[i];
      let l = b.low[i];
      let c = b.close[i];
      if (this.kind === "r2-adaptive") {
        const lo = linregAt(b.open, i, this.len);
        const lh = linregAt(b.high, i, this.len);
        const lL = linregAt(b.low, i, this.len);
        const lc = linregAt(b.close, i, this.len);
        const r2n = Math.max(0, Math.min(1, (r2At(b.close, i, this.len) - 0.3) / (0.8 - 0.3)));
        const w = 0.2 + r2n * (0.8 - 0.2);
        o = o * (1 - w) + lo * w;
        h = h * (1 - w) + lh * w;
        l = l * (1 - w) + lL * w;
        c = c * (1 - w) + lc * w;
        h = Math.max(h, o, c);
        l = Math.min(l, o, c);
        s.push(b.time[i], o, h, l, c, b.volume[i], b.buyVolume[i]);
        continue;
      }
      if (this.kind !== "ha") {
        o = linregAt(b.open, i, this.len);
        h = linregAt(b.high, i, this.len);
        l = linregAt(b.low, i, this.len);
        c = linregAt(b.close, i, this.len);
        h = Math.max(h, o, c);
        l = Math.min(l, o, c);
        this.lo[i] = o;
        this.lh[i] = h;
        this.ll[i] = l;
        this.lc[i] = c;
      }
      if (this.kind !== "linreg") {
        const hc = (o + h + l + c) / 4;
        const ho = i === 0 ? (o + c) / 2 : (s.open[i - 1] + s.close[i - 1]) / 2;
        o = ho;
        c = hc;
        h = Math.max(h, ho, hc);
        l = Math.min(l, ho, hc);
      }
      s.push(b.time[i], o, h, l, c, b.volume[i], b.buyVolume[i]);
    }
  }
}

/**
 * Line break (N lines) from a time series' closes. A new line in the trend
 * direction on a new closing high / low; a reversal needs a close beyond the
 * extreme of the last N lines. Lines from the still-forming base bar are
 * provisional and may disappear when it closes.
 */
export class LineBreakBars implements DerivedBuilder {
  readonly series = new BarSeries(1 << 12);
  private done = 0; // base bars processed into confirmed lines
  private confirmed = 0; // confirmed lines in `series`
  private pendVol = 0;
  private pendBuy = 0;
  constructor(
    private readonly base: BarSeries,
    private readonly lines: number,
  ) {
    this.update();
  }

  private apply(i: number): void {
    const b = this.base;
    const s = this.series;
    const c = b.close[i];
    this.pendVol += b.volume[i];
    this.pendBuy += b.buyVolume[i];
    const n = s.length;
    let open = NaN;
    if (n === 0) {
      if (c !== b.open[i]) open = b.open[i];
    } else {
      const lastO = s.open[n - 1];
      const lastC = s.close[n - 1];
      const up = lastC > lastO;
      let hi = -Infinity;
      let lo = Infinity;
      for (let k = Math.max(0, n - this.lines); k < n; k++) {
        hi = Math.max(hi, s.open[k], s.close[k]);
        lo = Math.min(lo, s.open[k], s.close[k]);
      }
      if (up && c > lastC) open = lastC;
      else if (!up && c < lastC) open = lastC;
      else if (up && c < lo) open = lastO;
      else if (!up && c > hi) open = lastO;
    }
    if (open === open) {
      s.push(b.time[i], open, Math.max(open, c), Math.min(open, c), c, this.pendVol, this.pendBuy);
      this.pendVol = 0;
      this.pendBuy = 0;
    }
  }

  update(): void {
    const n = this.base.length;
    // Confirm every base bar except the last (still forming).
    this.series.length = this.confirmed;
    while (this.done < n - 1) {
      this.apply(this.done++);
      this.confirmed = this.series.length;
    }
    // Provisional: the forming bar, without touching the confirmed state.
    if (n > 0) {
      const v = this.pendVol;
      const bv = this.pendBuy;
      this.apply(n - 1);
      this.pendVol = v;
      this.pendBuy = bv;
    }
  }
}

/** Regular trading hours of CME equity index futures: 08:30-15:00 Chicago (09:30-16:00 New York). */
export const RTH_OPEN_SEC = 8.5 * 3600;
export const RTH_CLOSE_SEC = 15 * 3600;

/**
 * Bars of the regular session only (the chart's "RTH" session setting), built
 * from 1-minute bars (1-second bars for intervals that aren't whole minutes).
 * Bars line up with the 09:30 ET open, like TradingView's regular-hours charts;
 * the day's last bar may be shorter.
 */
export class SessionBars implements DerivedBuilder {
  readonly series = new BarSeries(1 << 12);
  /** Base index where the current (last) output bar started. */
  private lastStart = 0;
  private done = 0;

  constructor(
    private readonly base: BarSeries,
    private readonly tfSec: number,
  ) {
    this.update();
  }

  /** Start time of the output bar that base bar `t` belongs to, or NaN outside the session. */
  private bucket(t: number): number {
    const local = t + tzOffset(t, EXCHANGE_TZ);
    const sod = ((local % 86400) + 86400) % 86400;
    const dow = new Date(local * 1000).getUTCDay();
    if (dow === 0 || dow === 6 || sod < RTH_OPEN_SEC || sod >= RTH_CLOSE_SEC) return NaN;
    const into = sod - RTH_OPEN_SEC;
    return t - (into % this.tfSec);
  }

  update(): void {
    const b = this.base;
    const s = this.series;
    // The last output bar may still grow: rebuild it from where it started.
    let from = this.done;
    if (s.length && this.lastStart < this.done) {
      s.length -= 1;
      from = this.lastStart;
    }
    for (let i = from; i < b.length; i++) {
      const bt = this.bucket(b.time[i]);
      if (bt !== bt) continue;
      const n = s.length;
      if (n && s.time[n - 1] === bt) {
        const k = n - 1;
        if (b.high[i] > s.high[k]) s.high[k] = b.high[i];
        if (b.low[i] < s.low[k]) s.low[k] = b.low[i];
        s.close[k] = b.close[i];
        s.volume[k] += b.volume[i];
        s.buyVolume[k] += b.buyVolume[i];
      } else {
        s.push(bt, b.open[i], b.high[i], b.low[i], b.close[i], b.volume[i], b.buyVolume[i]);
        this.lastStart = i;
      }
    }
    this.done = b.length;
  }
}
