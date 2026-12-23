/**
 * Footprint data: buy and sell volume at every price (1-tick rows) for each
 * bar, built from the trade tape. One Footprint per bar series, shared by the
 * footprint chart type and every order-flow indicator on that series, so they
 * all use the same numbers and the same Auto row size.
 *
 * Storage is flat and append-only: each bar owns a run of 1-tick rows in
 * `buy` / `sell` starting at `off[i]` (lowest tick `lo[i]`, `cnt[i]` rows).
 * Trades arrive in time order, so only the last bar can still grow; when a
 * trade lands outside its range, that last run is re-laid out in place.
 * Bars before the tape starts have cnt = 0 (no footprint).
 */
import type { BarSeries } from "../data/barSeries";
import { scaledSize, type SymbolTrades, type TradeTape } from "../data/tradeTape";

const MAX_ROWS_PER_BAR = 20000;

export class Footprint {
  readonly tickSize: number;
  readonly tape: TradeTape;
  /** Bar time of bar 0 when built (a change means the series was rebuilt or trimmed). */
  readonly t0: number;
  /** Auto row size in ticks: 20% of the 14-bar ATR when the footprint was first built (fixed after that). */
  readonly autoTicks: number;
  /** First bar with trade data (-1 = none yet). */
  firstBar = -1;

  lo = new Int32Array(0);
  cnt = new Int32Array(0);
  off = new Int32Array(0);
  /** Tape index range [tFrom, tTo) of each bar's trades. */
  tFrom = new Int32Array(0);
  tTo = new Int32Array(0);
  /** Bar totals from the tape. */
  bvol = new Float64Array(0);
  svol = new Float64Array(0);
  /** Running delta extremes inside the bar. */
  dMax = new Float64Array(0);
  dMin = new Float64Array(0);

  buy = new Float32Array(1 << 16);
  sell = new Float32Array(1 << 16);
  used = 0;

  private next = 0;
  /** tape.shifted when the indices here were last valid. */
  private shift: number;
  private bar = -1;
  private runD = 0;

  constructor(
    readonly bars: BarSeries,
    readonly trades: SymbolTrades,
    /** Bar length in seconds for time-based series (0 = not time-based). */
    private readonly tfSec: number,
  ) {
    this.tape = trades.tape;
    this.shift = trades.tape.shifted;
    this.tickSize = trades.tape.tickSize;
    this.t0 = bars.length ? bars.time[0] : NaN;
    this.autoTicks = autoRowTicks(bars, trades.tape, tfSec, this.tickSize);
  }

  /** Number of bars covered (bars after this have no data yet). */
  get length(): number {
    return this.bar + 1;
  }

  has(i: number): boolean {
    return i >= 0 && i <= this.bar && this.cnt[i] > 0;
  }

  /** Row size in ticks for a "Row size" setting. */
  rowTicks(mode: string, fixed: number): number {
    return mode.startsWith("Auto") ? this.autoTicks : Math.max(1, Math.round(fixed));
  }

  /** Processes trades added to the tape since the last call. */
  sync(): void {
    const bars = this.bars;
    const nb = bars.length;
    const tape = this.tape;
    // Past trades were put in front of the tape: every trade seen so far moved up by that many.
    // (Without this the trades already counted were read again, all landing on the last bar.)
    const d = tape.shifted - this.shift;
    if (d) {
      this.shift = tape.shifted;
      this.next += d;
      for (let i = 0; i <= this.bar; i++) {
        if (this.tTo[i] > 0) {
          this.tFrom[i] += d;
          this.tTo[i] += d;
        }
      }
    }
    if (!nb || this.next >= tape.length) return;
    this.ensureBars(nb);
    const scale = this.trades.sizeScale;
    let b = this.bar;
    const lastBarEnd = this.tfSec > 0 ? bars.time[nb - 1] + this.tfSec : Infinity;
    let k = this.next;
    for (; k < tape.length; k++) {
      const t = tape.time[k];
      if (t >= lastBarEnd) break; // its bar isn't in the series yet
      let target = b;
      if (target < 0) {
        if (t < bars.time[0]) continue;
        target = upperBound(bars.time, nb, t) - 1;
      } else {
        while (target + 1 < nb && bars.time[target + 1] <= t) target++;
      }
      // Outside every bar (regular-hours charts skip the overnight session).
      if (this.tfSec > 0 && t >= bars.time[target] + this.tfSec) continue;
      const tick = tape.priceTicks[k];
      const size = scaledSize(tape.size[k], scale);
      const sd = tape.side[k];
      if (target !== b) {
        b = target;
        this.startBar(b, tick, k);
      } else if (tick < this.lo[b] || tick >= this.lo[b] + this.cnt[b]) {
        this.relayout(b, tick);
      }
      const j = this.off[b] + tick - this.lo[b];
      if (sd > 0) {
        this.buy[j] += size;
        this.bvol[b] += size;
        this.runD += size;
      } else if (sd < 0) {
        this.sell[j] += size;
        this.svol[b] += size;
        this.runD -= size;
      } else {
        // No aggressor (opening print): half each way, delta unchanged.
        this.buy[j] += size / 2;
        this.sell[j] += size / 2;
        this.bvol[b] += size / 2;
        this.svol[b] += size / 2;
      }
      if (this.runD > this.dMax[b]) this.dMax[b] = this.runD;
      if (this.runD < this.dMin[b]) this.dMin[b] = this.runD;
      this.tTo[b] = k + 1;
    }
    this.next = k;
    this.bar = b;
  }

  private startBar(b: number, tick: number, k: number): void {
    if (this.firstBar < 0) this.firstBar = b;
    this.ensureRows(this.used + 1);
    this.lo[b] = tick;
    this.cnt[b] = 1;
    this.off[b] = this.used;
    this.buy[this.used] = 0;
    this.sell[this.used] = 0;
    this.used += 1;
    this.tFrom[b] = k;
    this.tTo[b] = k;
    this.bvol[b] = this.svol[b] = 0;
    this.dMax[b] = this.dMin[b] = 0;
    this.runD = 0;
  }

  /** Widens the last bar's row run to include `tick` (the run sits at the end of the storage). */
  private relayout(b: number, tick: number): void {
    const lo = this.lo[b];
    const cnt = this.cnt[b];
    const off = this.off[b];
    const newLo = Math.min(lo, tick);
    const newHi = Math.max(lo + cnt - 1, tick);
    const newCnt = newHi - newLo + 1;
    if (newCnt > MAX_ROWS_PER_BAR) return;
    this.ensureRows(off + newCnt);
    const shift = lo - newLo;
    if (shift > 0) {
      this.buy.copyWithin(off + shift, off, off + cnt);
      this.sell.copyWithin(off + shift, off, off + cnt);
      this.buy.fill(0, off, off + shift);
      this.sell.fill(0, off, off + shift);
    }
    this.buy.fill(0, off + shift + cnt, off + newCnt);
    this.sell.fill(0, off + shift + cnt, off + newCnt);
    this.lo[b] = newLo;
    this.cnt[b] = newCnt;
    this.used = off + newCnt;
  }

  private ensureBars(n: number): void {
    if (this.lo.length >= n) return;
    const cap = Math.max(n + 256, Math.ceil(this.lo.length * 1.5));
    const grow = <T extends Int32Array | Float64Array>(a: T, make: (c: number) => T): T => {
      const out = make(cap);
      out.set(a);
      return out;
    };
    this.lo = grow(this.lo, (c) => new Int32Array(c));
    this.cnt = grow(this.cnt, (c) => new Int32Array(c));
    this.off = grow(this.off, (c) => new Int32Array(c));
    this.tFrom = grow(this.tFrom, (c) => new Int32Array(c));
    this.tTo = grow(this.tTo, (c) => new Int32Array(c));
    this.bvol = grow(this.bvol, (c) => new Float64Array(c));
    this.svol = grow(this.svol, (c) => new Float64Array(c));
    this.dMax = grow(this.dMax, (c) => new Float64Array(c));
    this.dMin = grow(this.dMin, (c) => new Float64Array(c));
  }

  private ensureRows(n: number): void {
    if (this.buy.length >= n) return;
    const cap = Math.max(n, this.buy.length * 2);
    const b = new Float32Array(cap);
    b.set(this.buy);
    const s = new Float32Array(cap);
    s.set(this.sell);
    this.buy = b;
    this.sell = s;
  }
}

/**
 * 14-bar ATR (Wilder) at the last bar, except that a bar after a market close
 * (more than 30 minutes since the previous bar) uses its own high - low: the
 * weekend or overnight gap is not volatility, and right after the open it
 * would otherwise blow up the Auto row size.
 */
/** Last auto row size per tape and bar length: rebuilt footprints keep it unless the range really changed. */
const lastAuto = new WeakMap<object, Map<number, number>>();

/**
 * Auto row size: a fifth of the 14-bar ATR, in ticks. The unfinished live bar is left out (its
 * range grows trade by trade), and a footprint rebuilt for the same chart keeps the previous
 * size unless the new one is more than ~1.7x off, so rows don't jump between two sizes.
 */
function autoRowTicks(bars: BarSeries, tape: object, tfSec: number, tickSize: number): number {
  const v = gaplessAtr(bars, 14, Math.max(1, bars.length - 1));
  const fresh = v > 0 ? Math.max(1, Math.round((0.2 * v) / tickSize)) : 4;
  let m = lastAuto.get(tape);
  if (!m) lastAuto.set(tape, (m = new Map()));
  const prev = m.get(tfSec);
  const keep = prev !== undefined && fresh / prev < 1.7 && prev / fresh < 1.7;
  const out = keep ? prev : fresh;
  m.set(tfSec, out);
  return out;
}

function gaplessAtr(bars: BarSeries, len: number, upTo = bars.length): number {
  const n = Math.min(upTo, bars.length);
  if (n < 2) return n ? bars.high[0] - bars.low[0] : 0;
  const from = Math.max(1, n - 50 * len);
  let atr = NaN;
  let k = 0;
  let sum = 0;
  for (let i = from; i < n; i++) {
    const h = bars.high[i];
    const l = bars.low[i];
    const pc = bars.close[i - 1];
    const tr = bars.time[i] - bars.time[i - 1] > 1800 ? h - l : Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    if (k < len) {
      sum += tr;
      k++;
      if (k === len) atr = sum / len;
    } else atr = (atr * (len - 1) + tr) / len;
  }
  return atr === atr ? atr : sum / Math.max(1, k);
}

function upperBound(a: Float64Array, n: number, t: number): number {
  let lo = 0;
  let hi = n;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (a[m] <= t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

const cache = new WeakMap<BarSeries, Footprint>();

/** The footprint for a bar series, built on first use and kept in sync with the tape. */
export function footprintFor(bars: BarSeries, trades: SymbolTrades, tfSec: number): Footprint {
  let fp = cache.get(bars);
  if (!fp || fp.tape !== trades.tape || (bars.length > 0 && fp.t0 !== bars.time[0])) {
    fp = new Footprint(bars, trades, tfSec);
    cache.set(bars, fp);
  }
  fp.sync();
  return fp;
}

// ---------------------------------------------------------------- merged rows

/** One bar's footprint merged onto a grid of `ticks`-tick rows (lowest row first). */
export class Rows {
  /** Grid index of row 0: its bottom price is k0 * ticks * tickSize. */
  k0 = 0;
  n = 0;
  ticks = 1;
  tickSize = 0.25;
  buy = new Float64Array(64);
  sell = new Float64Array(64);
  /** Bottom price of row j. */
  dn(j: number): number {
    return (this.k0 + j) * this.ticks * this.tickSize;
  }
  /** Top price of row j. */
  up(j: number): number {
    return (this.k0 + j + 1) * this.ticks * this.tickSize;
  }
  vol(j: number): number {
    return this.buy[j] + this.sell[j];
  }
}

/** Merges bar i's 1-tick rows onto the row grid (rows are aligned to multiples of the row size). False if no data. */
export function mergeRows(fp: Footprint, i: number, ticks: number, out: Rows): boolean {
  if (!fp.has(i)) return false;
  const lo = fp.lo[i];
  const cnt = fp.cnt[i];
  const off = fp.off[i];
  const k0 = Math.floor(lo / ticks);
  const k1 = Math.floor((lo + cnt - 1) / ticks);
  const n = k1 - k0 + 1;
  if (out.buy.length < n) {
    out.buy = new Float64Array(n * 2);
    out.sell = new Float64Array(n * 2);
  }
  out.buy.fill(0, 0, n);
  out.sell.fill(0, 0, n);
  for (let r = 0; r < cnt; r++) {
    const j = Math.floor((lo + r) / ticks) - k0;
    out.buy[j] += fp.buy[off + r];
    out.sell[j] += fp.sell[off + r];
  }
  out.k0 = k0;
  out.n = n;
  out.ticks = ticks;
  out.tickSize = fp.tickSize;
  return true;
}

/** Point of control and value area (row indexes) of merged rows. Value area grows from the POC toward the heavier neighbor. */
export function profileOf(r: Rows, vaPct = 70): { poc: number; va0: number; va1: number; total: number } {
  let poc = 0;
  let pocV = -1;
  let total = 0;
  for (let j = 0; j < r.n; j++) {
    const v = r.buy[j] + r.sell[j];
    total += v;
    if (v > pocV) {
      pocV = v;
      poc = j;
    }
  }
  let va0 = poc;
  let va1 = poc;
  let acc = pocV;
  const target = (total * vaPct) / 100;
  while (acc < target && (va0 > 0 || va1 < r.n - 1)) {
    const vUp = va1 < r.n - 1 ? r.buy[va1 + 1] + r.sell[va1 + 1] : -1;
    const vDn = va0 > 0 ? r.buy[va0 - 1] + r.sell[va0 - 1] : -1;
    if (vUp >= vDn) {
      va1++;
      acc += vUp;
    } else {
      va0--;
      acc += vDn;
    }
  }
  return { poc, va0, va1, total };
}

/**
 * Diagonal imbalances: a buy imbalance compares a row's buys with the sells one
 * row below; a sell imbalance compares a row's sells with the buys one row
 * above. `ratio` is a multiple (3 = 300%). The opposite side must have traded,
 * and the stronger side must be at least `minVol`.
 */
export function imbalances(r: Rows, ratio: number, minVol: number, bImb: Uint8Array, sImb: Uint8Array): void {
  for (let j = 0; j < r.n; j++) {
    const b = r.buy[j];
    const s = r.sell[j];
    const sb = j > 0 ? r.sell[j - 1] : 0;
    const ba = j < r.n - 1 ? r.buy[j + 1] : 0;
    bImb[j] = sb > 0 && b >= sb * ratio && b >= minVol ? 1 : 0;
    sImb[j] = ba > 0 && s >= ba * ratio && s >= minVol ? 1 : 0;
  }
}

// ---------------------------------------------------------------- aggressor orders

export interface Order {
  /** Tape index of the first print. */
  k: number;
  time: number;
  /** +1 buyer, -1 seller. */
  side: 1 | -1;
  size: number;
  /** Volume-weighted average price. */
  price: number;
  first: number;
  last: number;
  min: number;
  max: number;
  /** Price levels traded (ticks from min to max, inclusive). */
  levels: number;
  /** Prints combined into this order. */
  prints: number;
}

/** How prints are combined into aggressor orders. */
export const COMBINE_OPTIONS = ["Auto", "By aggressor order (MBO)", "Same timestamp", "Within time window", "Off: each print"];
export const COMBINE_TIP =
  "CME reports one aggressive order as several prints (one per price it traded at), so prints are combined to get the real order size.\n" +
  "Auto: by aggressor order when the data has order IDs (MBO), otherwise by timestamp.\n" +
  "By aggressor order: exact, needs order-level (MBO) data.\n" +
  "Same timestamp: prints on the same side at the same time (trades / MBP data).\n" +
  "Within time window: same side, within the ms below (coarser data).\n" +
  "Off: every print on its own.";

export type CombineMode = "order" | "time" | "none";

/** Resolves a "Combine prints" setting against what the tape provides. */
export function combineMode(fp: Footprint, setting: string): { mode: CombineMode; gapMs: number | null } {
  if (setting.startsWith("Off")) return { mode: "none", gapMs: null };
  if (setting.startsWith("By aggressor")) return fp.tape.hasOrders ? { mode: "order", gapMs: null } : { mode: "time", gapMs: 0 };
  if (setting === "Same timestamp") return { mode: "time", gapMs: 0 };
  if (setting.startsWith("Within")) return { mode: "time", gapMs: -1 };
  return fp.tape.hasOrders ? { mode: "order", gapMs: null } : { mode: "time", gapMs: 0 };
}

/**
 * Combines bar i's prints into aggressor orders.
 * - "order": prints with the same aggressor order number (exact, MBO data)
 * - "time":  consecutive prints on the same side within `gapMs` (0 = same timestamp)
 * - "none":  each print on its own
 */
export function ordersIn(fp: Footprint, i: number, mode: CombineMode, gapMs: number, cb: (o: Order) => void): void {
  if (!fp.has(i)) return;
  const tape = fp.tape;
  const scale = fp.trades.sizeScale;
  const gap = gapMs / 1000 + 1e-9;
  const end = fp.tTo[i];
  let k = fp.tFrom[i];
  while (k < end) {
    const side = tape.side[k] > 0 ? 1 : -1;
    const start = k;
    const ord = tape.order[k];
    let size = 0;
    let pv = 0;
    let mn = Infinity;
    let mx = -Infinity;
    let prevT = tape.time[k];
    do {
      const s = scaledSize(tape.size[k], scale);
      const p = tape.priceTicks[k];
      size += s;
      pv += s * p;
      if (p < mn) mn = p;
      if (p > mx) mx = p;
      prevT = tape.time[k];
      k++;
    } while (
      k < end &&
      mode !== "none" &&
      (mode === "order" ? ord !== 0 && tape.order[k] === ord : (tape.side[k] > 0 ? 1 : -1) === side && tape.time[k] - prevT <= gap)
    );
    const ts = fp.tickSize;
    cb({
      k: start,
      time: tape.time[start],
      side,
      size,
      price: (pv / size) * ts,
      first: tape.priceTicks[start] * ts,
      last: tape.priceTicks[k - 1] * ts,
      min: mn * ts,
      max: mx * ts,
      levels: mx - mn + 1,
      prints: k - start,
    });
  }
}

/** Short volume text: 950, 1.2K, 12K, 1.3M; fractional (crypto) sizes: 0.012, 2.35, 48.2. */
export function fmtVol(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (a >= 1e4) return `${Math.round(v / 1e3)}K`;
  if (a >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return fmtSmall(v);
}

/** Whole numbers as they are; fractions with about 3 significant digits. */
export function fmtSmall(v: number): string {
  const a = Math.abs(v);
  if (!Number.isFinite(a)) return `${Math.round(v)}`;
  if (a >= 100 || Math.abs(v - Math.round(v)) < 1e-6) return `${Math.round(v)}`;
  if (a >= 10) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  if (a >= 0.01) return v.toFixed(3);
  return a === 0 ? "0" : v.toPrecision(2);
}

export const fmtDelta = (d: number) => (d > 0 ? "+" : "") + fmtVol(d);
