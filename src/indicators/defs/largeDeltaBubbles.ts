/**
 * NQ Large Delta Bubbles: a port of the NinjaTrader 8 indicator NQ_LargeDeltaBubbles (v1.9.6),
 * which follows the idea of the Tradovate indicator "Sethmo Large Delta Bubbles".
 *
 * Three bubble kinds, from the trade tape:
 *  - Delta buckets: each bar's prices are grouped into buckets of N ticks; a bucket whose net
 *    delta (buys - sells) passes the cutoff gets a bubble, sized by its delta.
 *  - Big orders: aggressor orders (prints combined into one order), the biggest share of them.
 *  - Sweeps (with delta buckets): one aggressive order walking several price levels within a
 *    few milliseconds, marked at the price where it started.
 * Optional rings: absorption (price made no progress past the bubble in the next bars) and,
 * with order book data, Level 2 reloads (more traded at a price than the book ever showed there).
 *
 * Per-bar data (buckets, sweeps, orders) is computed once a bar closes and kept. The cutoff and
 * the bubble sizes depend on the bars on screen, as in NinjaTrader's OnRender, so they are
 * worked out at draw time.
 *
 * Differences from the NinjaTrader version: trade sides come from the feed's aggressor flag (the
 * tick rule and bid/ask test are not needed); the order book comes from the chart's book data
 * (1-second snapshots), so "remember rings between reloads" is not needed; alerts are set in the
 * Alerts panel on the hidden plots below instead of sound files.
 */
import { brightPair, chartTheme } from "../../chart/theme";
import type { DrawEnv } from "../../chart/drawIndicators";
import { EMPTY_LEVEL, type DepthBook } from "../../data/depth";
import { COMBINE_OPTIONS, COMBINE_TIP, combineMode, ordersIn, type Footprint } from "../../orderflow/footprint";
import { scaledSize } from "../../data/tradeTape";
import type { ComputeContext, IndicatorDef, InputDef } from "../types";
import { memo } from "../incremental";
import { alpha, bool, num, str } from "../util";

const CAT = "Order flow";

const i = (id: string, label: string, def: number, min = 0, max = 1e9, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "int", default: def, min, max, ...extra });
const f = (id: string, label: string, def: number, min = 0, max = 1e9, step = 0.1, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "float", default: def, min, max, step, ...extra });
const b = (id: string, label: string, def: boolean, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "bool", default: def, ...extra });
const s = (id: string, label: string, def: string, options: string[], extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "select", default: def, options, ...extra });
const c = (id: string, label: string, def: string, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "color", default: def, ...extra });

const SRC_DELTA = "Delta buckets";
const SRC_ORDERS = "Big orders";
const MODE_FIXED = "Fixed number";
const MODE_AUTO = "Auto (top % of recent)";
const STRENGTHS = ["Low (biggest 0.05%)", "Medium (biggest 0.01%)", "Strong (biggest 0.005%)", "Custom (the % below)"];
const STRENGTH_PCT = [0.05, 0.01, 0.005];
const SIZE_VISIBLE = "Visible max";
const SIZE_WHALE = "Fixed whale";
const COLORS = ["Green / red", "App theme", "Custom"];

const onDelta = { id: "source", in: [SRC_DELTA] };
const onOrders = { id: "source", in: [SRC_ORDERS] };
const onSweeps = [onDelta, { id: "sweepOn", in: [true] }];
const onL2 = [onDelta, { id: "l2", in: [true] }];

// NinjaTrader's fixed colors.
const GREEN = "#2ECCAB";
const RED = "#FF5C59";
const ABS_BULL = "#87CEFA"; // sellers absorbed
const ABS_BEAR = "#9C59D9"; // buyers absorbed
const SWEEP_BUY = "#FFD91A";
const SWEEP_SELL = "#FF8C1A";

const HIST_BINS = 72;
const LEVEL_SNAP = [2, 3, 4, 6, 8, 10, 12, 16, 20, 24, 32, 40];
/** Book levels per side that count for reload rings (NinjaTrader recorded depth positions 0-9). */
const BOOK_LEVELS = 10;

interface Bucket {
  /** Bucket center price. */
  px: number;
  delta: number;
  /** Level 2: traded at a price / the most the book showed there (0 = no book info). */
  rq: number;
  traded: number;
  shown: number;
}
interface BarBuckets {
  buckets: Bucket[];
  total: number;
  /** The bar had order book snapshots. */
  book: boolean;
}
interface Sweep {
  /** Price where the run started. */
  price: number;
  vol: number;
  buy: boolean;
  levels: number;
}
interface BigOrder {
  t: number;
  price: number;
  vol: number;
  prints: number;
  min: number;
  max: number;
  buy: boolean;
}
interface BarOrders {
  /** Orders of at least "Keep orders of at least". */
  list: BigOrder[];
  /** Size histogram of every order (log2 bins, 4 per doubling). */
  hist: Int32Array;
}

/** "12.4K", like NinjaTrader's FmtSize. */
function fmtSize(v: number): string {
  v = Math.abs(v);
  if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (v >= 1e4) return (v / 1e3).toFixed(1) + "K";
  return v >= 10 || Number.isInteger(v) ? Math.round(v).toString() : v.toPrecision(2);
}

const histBin = (vol: number) => (vol < 1 ? 0 : Math.max(0, Math.min(HIST_BINS - 1, Math.floor(Math.log2(vol) * 4))));

/** Price levels per bucket on Auto: a sixth of the median bar range of the recent closed bars, snapped. */
function autoLevels(ctx: ComputeContext, fixed: number, lookback: number, tick: number): number {
  const last = ctx.n - 1;
  if (last < 30) return fixed;
  const cnt = Math.min(lookback, last - 1);
  if (cnt < 20) return fixed;
  const rng: number[] = [];
  for (let k = last - cnt; k < last; k++) rng.push((ctx.bars.high[k] - ctx.bars.low[k]) / tick);
  rng.sort((x, y) => x - y);
  const want = rng[rng.length >> 1] / 6;
  let best = LEVEL_SNAP[0];
  for (const v of LEVEL_SNAP) if (Math.abs(v - want) < Math.abs(best - want)) best = v;
  return best;
}

/** First snapshot at or after t. */
function snapAt(d: DepthBook, t: number): number {
  let lo = 0;
  let hi = d.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (d.time[m] < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** The most the book showed at each price (ticks) during bar k: [bid, ask], or null without snapshots. */
function bookMax(ctx: ComputeContext, d: DepthBook, k: number): Map<number, [number, number]> | null {
  const time = ctx.bars.time;
  const start = time[k];
  const end = Math.min(k + 1 < ctx.n ? time[k + 1] : Infinity, ctx.tf.nonTime ? Infinity : start + ctx.tf.seconds);
  const L = d.levels;
  const top = Math.min(L, BOOK_LEVELS);
  const out = new Map<number, [number, number]>();
  let any = false;
  // A snapshot is the book at the end of its second.
  for (let sn = snapAt(d, start); sn < d.length && d.time[sn] < end; sn++) {
    any = true;
    const base = d.base[sn];
    for (let q = 0; q < top; q++) {
      const ob = d.bidOff[sn * L + q];
      if (ob !== EMPTY_LEVEL) {
        const p = base - ob;
        const v = d.bidSz[sn * L + q];
        const e = out.get(p);
        if (!e) out.set(p, [v, 0]);
        else if (v > e[0]) e[0] = v;
      }
      const oa = d.askOff[sn * L + q];
      if (oa !== EMPTY_LEVEL) {
        const p = base + oa;
        const v = d.askSz[sn * L + q];
        const e = out.get(p);
        if (!e) out.set(p, [0, v]);
        else if (v > e[1]) e[1] = v;
      }
    }
  }
  return any ? out : null;
}

/** Bar k's buckets of `lvls` ticks, counted from the bar's lowest traded price. */
function bucketsOf(fp: Footprint, k: number, lvls: number, book: Map<number, [number, number]> | null, minTraded: number): BarBuckets {
  const lo = fp.lo[k];
  const off = fp.off[k];
  const cnt = fp.cnt[k];
  let j0 = 0;
  while (j0 < cnt && fp.buy[off + j0] + fp.sell[off + j0] <= 0) j0++;
  const sums = new Map<number, number>();
  // Level 2: per bucket, the strongest reload on the side that traded into it.
  const rAsk = new Map<number, [number, number, number]>();
  const rBid = new Map<number, [number, number, number]>();
  let total = 0;
  for (let j = j0; j < cnt; j++) {
    const buy = fp.buy[off + j];
    const sell = fp.sell[off + j];
    if (buy + sell <= 0) continue;
    const tick = lo + j;
    const bk = Math.floor((j - j0) / lvls);
    const dlt = buy - sell;
    total += dlt;
    sums.set(bk, (sums.get(bk) ?? 0) + dlt);
    const shown = book?.get(tick);
    if (shown) {
      if (buy >= minTraded && shown[1] > 0) {
        const q = buy / shown[1];
        const o = rAsk.get(bk);
        if (!o || q > o[0]) rAsk.set(bk, [q, buy, shown[1]]);
      }
      if (sell >= minTraded && shown[0] > 0) {
        const q = sell / shown[0];
        const o = rBid.get(bk);
        if (!o || q > o[0]) rBid.set(bk, [q, sell, shown[0]]);
      }
    }
  }
  const buckets: Bucket[] = [];
  for (const [bk, dlt] of sums) {
    const center = lo + j0 + bk * lvls + (lvls - 1) / 2;
    const r = dlt > 0 ? rAsk.get(bk) : dlt < 0 ? rBid.get(bk) : undefined;
    buckets.push({ px: center * fp.tickSize, delta: dlt, rq: r ? r[0] : 0, traded: r ? r[1] : 0, shown: r ? r[2] : 0 });
  }
  return { buckets, total, book: !!book };
}

/**
 * Bar k's sweeps: runs of prints on one side, each within `windowMs` of the one before (their own
 * time stamps), the price never going against the side (optional). A run is a sweep once it holds
 * `minVol` contracts over `minLevels` prices, and keeps growing while the run goes on.
 */
function sweepsOf(fp: Footprint, k: number, windowMs: number, progress: boolean, minVol: number, minLevels: number): Sweep[] {
  const tape = fp.tape;
  const scale = fp.trades.sizeScale;
  const out: Sweep[] = [];
  let active = false;
  let side = false;
  let lastMs = 0;
  let lastPx = 0;
  let startPx = 0;
  let vol = 0;
  const ticks = new Set<number>();
  let cur: Sweep | null = null;
  for (let q = fp.tFrom[k]; q < fp.tTo[k]; q++) {
    const sd = tape.side[q];
    // No aggressor (opening print): ends the run.
    if (!sd) {
      active = false;
      continue;
    }
    const buy = sd > 0;
    const ms = Math.floor(tape.time[q] * 1000 + 1e-3);
    const px = tape.priceTicks[q];
    let cont = active && buy === side && ms >= lastMs && ms - lastMs <= windowMs;
    if (cont && progress) cont = buy ? px >= lastPx : px <= lastPx;
    if (!cont) {
      active = true;
      side = buy;
      startPx = px;
      vol = 0;
      ticks.clear();
      cur = null;
    }
    lastMs = ms;
    lastPx = px;
    vol += scaledSize(tape.size[q], scale);
    ticks.add(px);
    if (vol < minVol || ticks.size < minLevels) continue;
    if (!cur) {
      cur = { price: startPx * fp.tickSize, vol, buy, levels: ticks.size };
      out.push(cur);
    }
    cur.vol = vol;
    cur.levels = ticks.size;
  }
  return out;
}

/** Percentile cutoff of a sorted list (NinjaTrader's floor(count × pct / 100)). */
const pctOf = (sorted: number[], pct: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length * pct) / 100))];

export const largeDeltaBubblesDef: IndicatorDef = {
  id: "nq-large-delta-bubbles",
  name: "NQ Large Delta Bubbles",
  short: "Delta Bubbles",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  // Colors and the label halo come from the theme.
  themed: true,
  inputs: [
    // Bubbles
    s("source", "Bubble source", SRC_DELTA, [SRC_DELTA, SRC_ORDERS], { group: "Bubbles", tooltip: "Delta buckets: net delta per price bucket in each bar.\nBig orders: one bubble per aggressive order (prints combined into one order). Extreme, Level 2 and sweeps do not apply." }),
    b("extreme", "Extreme buyers and sellers only", true, { group: "Bubbles", when: onDelta, tooltip: "Only buckets in the top share of the recent buckets (the percentile below), and only the biggest per side in each bar." }),
    i("extremePct", "Extreme: percentile (top 100 - x %)", 99, 80, 99, { group: "Bubbles", when: [onDelta, { id: "extreme", in: [true] }] }),
    i("extremeKeep", "Extreme: bubbles per side per bar", 1, 1, 5, { group: "Bubbles", when: [onDelta, { id: "extreme", in: [true] }] }),
    s("mode", "Threshold mode", MODE_FIXED, [MODE_FIXED, MODE_AUTO], { group: "Bubbles", when: onDelta, tooltip: "Fixed number: buckets with more net delta than the threshold.\nAuto: buckets in the top share of the recent buckets (the percentile below), never under the minimum delta.\nWith Extreme on, the extreme percentile is used instead." }),
    i("threshold", "Delta threshold", 250, 1, 100000, { group: "Bubbles", when: onDelta, tooltip: "Used by Fixed number, and by Auto / Extreme until 20 recent buckets exist." }),
    b("levelsAuto", "Auto price levels per bubble", true, { group: "Bubbles", when: onDelta, tooltip: "A bucket is a sixth of the median bar range of the recent bars (snapped to 2, 3, 4, 6, 8 ... 40 ticks)." }),
    i("levels", "Price levels per bubble (ticks)", 6, 1, 1000, { group: "Bubbles", when: onDelta }),
    i("minR", "Min bubble size (px radius)", 8, 2, 100, { group: "Bubbles" }),
    i("maxR", "Max bubble size (px radius)", 35, 5, 200, { group: "Bubbles" }),
    i("opacity", "Bubble opacity % (old look)", 35, 5, 100, { group: "Bubbles", when: { id: "look", in: [false] } }),
    b("text", "Show delta text", true, { group: "Bubbles" }),
    i("textSize", "Text size", 9, 6, 30, { group: "Bubbles" }),
    i("autoPct", "Auto: percentile (top 100 - x %)", 98, 50, 99, { group: "Bubbles", when: onDelta }),
    i("lookback", "Auto: look back (bars)", 200, 20, 5000, { group: "Bubbles", tooltip: "Bars the auto cutoffs, the auto price levels and the sweep cutoff are taken from." }),
    i("autoMin", "Auto: minimum delta", 20, 1, 100000, { group: "Bubbles", when: onDelta }),
    b("scaleVisible", "Scale bubble size to visible bars", true, { group: "Bubbles", when: onDelta, tooltip: "On: sized against the biggest bubble on screen. Off: against the biggest bubble so far." }),
    b("barDelta", "Show total bar delta under each bar", false, { group: "Bubbles", when: onDelta }),
    i("maxPerBar", "Max bubbles per bar (0 = no limit)", 2, 0, 50, { group: "Bubbles", when: onDelta, tooltip: "Used when Extreme is off." }),
    s("sizeRef", "Size reference", SIZE_VISIBLE, [SIZE_VISIBLE, SIZE_WHALE], { group: "Bubbles", when: onDelta, tooltip: "Visible max: sized against the biggest bubble on screen (sizes change as you scroll).\nFixed whale: sized against the delta below, so a size means the same thing everywhere." }),
    i("whale", "Fixed whale: delta for the biggest bubble", 500, 10, 1000000, { group: "Bubbles", when: [onDelta, { id: "sizeRef", in: [SIZE_WHALE] }], tooltip: "A bucket with this much net delta or more gets the biggest bubble; the cutoff gets the smallest. Set it near the biggest label you normally see (500 is a start for NQ on 1000-3000 tick bars). If it is not above the cutoff, the visible max is used." }),
    // Look
    b("look", "Big-trade look", true, { group: "Look", tooltip: "Rings with a fill that grows with size, sorted so the biggest sit behind, labels placed so they don't overlap. Off: plain filled circles." }),
    s("colors", "Colors", COLORS[0], COLORS, { group: "Look", tooltip: "Green / red: NinjaTrader's teal and red. App theme: bright versions of the theme's up and down colors. Custom: the two colors below." }),
    c("posColor", "Buying color (positive delta)", "#0055EE", { group: "Look", when: { id: "colors", in: ["Custom"] } }),
    c("negColor", "Selling color (negative delta)", "#EE0095", { group: "Look", when: { id: "colors", in: ["Custom"] } }),
    c("textColor", "Text color", "#FFFFFF", { group: "Look" }),
    i("lookOpacity", "Look: opacity %", 100, 20, 200, { group: "Look", when: { id: "look", in: [true] } }),
    b("shrink", "Shrink bubbles when zoomed out", true, { group: "Look", when: { id: "look", in: [true] } }),
    i("labelMinR", "Labels only on bubbles bigger than (px radius)", 10, 0, 100, { group: "Look", when: { id: "look", in: [true] } }),
    // Absorption
    b("absorb", "Mark absorbed bubbles", true, { group: "Absorption", tooltip: "A ring when price made at most the ticks below of progress past the bubble in the next bars.\nLight blue: sellers absorbed (bullish). Purple: buyers absorbed (bearish)." }),
    i("absorbBars", "Follow-through bars", 3, 1, 20, { group: "Absorption", when: { id: "absorb", in: [true] } }),
    i("absorbTicks", "Max progress (ticks)", 4, 0, 100, { group: "Absorption", when: { id: "absorb", in: [true] } }),
    // Sweeps
    b("sweepOn", "Sweep mode", false, { group: "Sweeps", when: onDelta, tooltip: "Marks one aggressive order that walks through several price levels within a few milliseconds. The bubble sits at the price where the sweep started. Context, not a signal." }),
    i("sweepMs", "Sweep window (ms)", 4, 0, 1000, { group: "Sweeps", when: onSweeps, tooltip: "A print joins the sweep when its own time stamp is within this many milliseconds of the previous print. 0 = the same millisecond." }),
    b("sweepProgress", "Require price progress", true, { group: "Sweeps", when: onSweeps, tooltip: "A buy sweep may only stay or move up, a sell sweep only stay or move down." }),
    f("sweepMinVol", "Sweep: minimum volume (contracts)", 50, 0.001, 100000, 1, { group: "Sweeps", when: onSweeps, tooltip: "A sweep bubble appears once the run holds this many contracts. Lower it for MNQ / MES (try 20)." }),
    i("sweepMinLevels", "Sweep: minimum price levels", 2, 1, 50, { group: "Sweeps", when: onSweeps, tooltip: "1 would also mark a big burst at a single price." }),
    b("sweepBiggest", "Sweep: only the biggest per side per bar", false, { group: "Sweeps", when: onSweeps, tooltip: "Draws just the largest buy sweep and the largest sell sweep of each bar." }),
    b("sweepAuto", "Sweep: auto cutoff (only the biggest by size)", false, { group: "Sweeps", when: onSweeps, tooltip: "A sweep is drawn only if it reaches the top share of the sweeps in the bars before its own bar (Auto: look back), never under the minimum volume. Earlier bars only, so it does not change when you scroll. Needs 20 earlier sweeps." }),
    i("sweepAutoPct", "Sweep: auto cutoff percentile", 90, 50, 99, { group: "Sweeps", when: [...onSweeps, { id: "sweepAuto", in: [true] }], tooltip: "90 = as big as the biggest 10% of the earlier sweeps." }),
    // Level 2
    b("l2", "Level 2 reload rings", false, { group: "Level 2", when: onDelta, tooltip: "Needs order book data. A ring when more traded at a price than the book ever showed there during the bar (top 10 levels): the side resting there kept reloading." }),
    f("l2X", "Level 2: traded at least X times the biggest size shown", 3, 1.5, 50, 0.1, { group: "Level 2", when: onL2 }),
    i("l2Min", "Level 2: min contracts traded at that price", 100, 1, 100000, { group: "Level 2", when: onL2 }),
    b("l2Confirmed", "Level 2: hide bubbles the book does not confirm", false, { group: "Level 2", when: onL2 }),
    b("ringFollows", "Ring follows who is resisting", true, { group: "Level 2", when: onL2, tooltip: "On: green ring when buyers resist (support), red when sellers resist (resistance). Off: the reload color." }),
    c("reloadColor", "Level 2 reload color", "#FFD700", { group: "Level 2", when: onL2 }),
    c("supportColor", "Buyers resisting (SUPPORT) color", "#32CD32", { group: "Level 2", when: onL2 }),
    c("resistColor", "Sellers resisting (RESISTANCE) color", "#FF0000", { group: "Level 2", when: onL2 }),
    // Zones
    b("zones", "Show zones", true, { group: "Zones", tooltip: "A band from each bubble to the right, until a close goes through it." }),
    i("zoneMax", "Zones: most recent N", 20, 1, 100, { group: "Zones", when: { id: "zones", in: [true] } }),
    i("zoneLookback", "Zones: bars to look back left of the screen", 100, 0, 1000, { group: "Zones", when: { id: "zones", in: [true] } }),
    i("zoneOpacity", "Zones: opacity %", 15, 3, 60, { group: "Zones", when: { id: "zones", in: [true] } }),
    // Big orders
    s("orderMode", "Which orders", MODE_AUTO, [MODE_FIXED, MODE_AUTO], { group: "Big orders", when: onOrders, tooltip: "Fixed number: orders of at least the minimum contracts.\nAuto: the biggest share of the recent orders (the strength below)." }),
    s("orderStrength", "Auto: strength", STRENGTHS[1], STRENGTHS, { group: "Big orders", when: onOrders }),
    f("orderTopPct", "Custom: biggest % of orders", 0.01, 0.001, 5, 0.001, { group: "Big orders", when: [onOrders, { id: "orderStrength", in: [STRENGTHS[3]] }] }),
    i("orderMaxPerBar", "Max bubbles per bar (0 = no limit)", 3, 0, 50, { group: "Big orders", when: onOrders }),
    i("orderMin", "Fixed: minimum contracts", 50, 1, 100000, { group: "Big orders", when: onOrders }),
    i("orderKeep", "Keep orders of at least (contracts)", 5, 1, 1000, { group: "Big orders", when: onOrders, tooltip: "Smaller orders only count toward the auto cutoff." }),
    s("combine", "Combine prints", "Auto", COMBINE_OPTIONS.filter((o) => !o.startsWith("Off")), { group: "Big orders", when: onOrders, tooltip: COMBINE_TIP.replace("\nOff: every print on its own.", "") }),
    i("orderGapMs", "Time window (ms)", 0, 0, 200, { group: "Big orders", when: [onOrders, { id: "combine", in: ["Within time window"] }] }),
    b("orderAtTime", "Place at the order's time inside the bar", true, { group: "Big orders", when: onOrders }),
    i("scan", "Scan last N bars", 20000, 500, 1000000, { group: "Performance", tooltip: "Only bars this far back get bubbles. Higher = further back, slower." }),
  ],
  // Never drawn: for alerts ("once per bar close" with a "greater than" value).
  plots: [
    { id: "buyMax", label: "Largest buy bucket delta", color: GREEN, display: "none" },
    { id: "sellMax", label: "Largest sell bucket delta", color: RED, display: "none" },
    { id: "absSell", label: "Sellers absorbed (largest delta)", color: ABS_BULL, display: "none" },
    { id: "absBuy", label: "Buyers absorbed (largest delta)", color: ABS_BEAR, display: "none" },
    { id: "sweepBuy", label: "Largest buy sweep", color: SWEEP_BUY, display: "none" },
    { id: "sweepSell", label: "Largest sell sweep", color: SWEEP_SELL, display: "none" },
  ],
  compute: (ctx, inp) => {
    const fp = ctx.footprint();
    if (!fp) throw new Error("Needs trade data (this feed has none)");
    const n = ctx.n;
    const end = Math.min(n, fp.length);
    const from0 = Math.max(fp.firstBar < 0 ? end : fp.firstBar, n - num(inp, "scan"));
    const tick = fp.tickSize;
    const orders = str(inp, "source") === SRC_ORDERS;
    const lookback = num(inp, "lookback");
    const lvls = bool(inp, "levelsAuto") ? autoLevels(ctx, num(inp, "levels"), lookback, tick) : Math.max(1, Math.round(num(inp, "levels")));
    const absorbBars = num(inp, "absorbBars");
    const need = num(inp, "absorbTicks") * tick;
    const { high, low, close } = ctx.bars;
    const nan = () => new Float64Array(n).fill(NaN);
    const plots = { buyMax: nan(), sellMax: nan(), absSell: nan(), absBuy: nan(), sweepBuy: nan(), sweepSell: nan() };

    // Per bar data, kept once a bar closes.
    const deltas: (BarBuckets | null)[] = new Array(n).fill(null);
    const sweeps: (Sweep[] | null)[] = new Array(n).fill(null);
    const ords: (BarOrders | null)[] = new Array(n).fill(null);
    let globalMax = 0;
    if (!orders) {
      const depth = bool(inp, "l2") ? ctx.depth() : null;
      const l2Min = num(inp, "l2Min");
      const dm = memo(ctx, "ldb-buckets", { lvls, l2: !!depth, l2Min });
      for (let k = from0; k < end; k++) {
        if (!fp.has(k)) continue;
        const bd = dm.bar(k, () => bucketsOf(fp, k, lvls, depth ? bookMax(ctx, depth, k) : null, l2Min));
        deltas[k] = bd;
        for (const x of bd.buckets) {
          const a = Math.abs(x.delta);
          if (a > globalMax) globalMax = a;
          if (x.delta > 0 && !(plots.buyMax[k] >= x.delta)) plots.buyMax[k] = x.delta;
          if (x.delta < 0 && !(plots.sellMax[k] >= -x.delta)) plots.sellMax[k] = -x.delta;
        }
      }
      if (bool(inp, "sweepOn")) {
        const w = num(inp, "sweepMs");
        const prog = bool(inp, "sweepProgress");
        const minVol = num(inp, "sweepMinVol");
        const minLv = num(inp, "sweepMinLevels");
        const sm = memo(ctx, "ldb-sweeps", { w, prog, minVol, minLv });
        // The auto cutoff also reads the look-back bars before the first bar shown.
        for (let k = Math.max(fp.firstBar, from0 - lookback); k < end; k++) {
          if (!fp.has(k)) continue;
          const list = sm.bar(k, () => sweepsOf(fp, k, w, prog, minVol, minLv));
          sweeps[k] = list;
          if (k < from0) continue;
          for (const x of list) {
            const key = x.buy ? "sweepBuy" : "sweepSell";
            if (!(plots[key][k] >= x.vol)) plots[key][k] = x.vol;
          }
        }
      }
      // Absorption alerts: on the bar that confirms it (the follow-through bars have closed).
      for (let k = from0; k + absorbBars <= n - 2; k++) {
        const bd = deltas[k];
        if (!bd) continue;
        let hiM = -Infinity;
        let loM = Infinity;
        for (let q = k; q <= k + absorbBars; q++) {
          if (high[q] > hiM) hiM = high[q];
          if (low[q] < loM) loM = low[q];
        }
        const half = (lvls / 2) * tick;
        const at = k + absorbBars;
        for (const x of bd.buckets) {
          const a = Math.abs(x.delta);
          if (x.delta > 0 && hiM - (x.px + half) < need && !(plots.absBuy[at] >= a)) plots.absBuy[at] = a;
          if (x.delta < 0 && x.px - half - loM < need && !(plots.absSell[at] >= a)) plots.absSell[at] = a;
        }
      }
    } else {
      const cm = combineMode(fp, str(inp, "combine"));
      const gap = cm.gapMs === -1 ? num(inp, "orderGapMs") : (cm.gapMs ?? 0);
      const keep = num(inp, "orderKeep");
      const om = memo(ctx, "ldb-orders", { mode: cm.mode, gap, keep });
      for (let k = Math.max(fp.firstBar, from0 - lookback); k < end; k++) {
        if (!fp.has(k)) continue;
        ords[k] = om.bar(k, () => {
          const list: BigOrder[] = [];
          const hist = new Int32Array(HIST_BINS);
          ordersIn(fp, k, cm.mode, gap, (o) => {
            hist[histBin(o.size)]++;
            if (o.size >= keep) list.push({ t: o.time, price: o.price, vol: o.size, prints: o.prints, min: o.min, max: o.max, buy: o.side > 0 });
          });
          return { list, hist };
        });
      }
    }

    // ------------------------------------------------------------ drawing (depends on the screen)
    const firstBar = from0;
    const tfSec = ctx.tf.nonTime ? 0 : ctx.tf.seconds;
    const th = chartTheme();
    const [bu, bd] = brightPair(th.up, th.down);
    const colorMode = str(inp, "colors");
    const posCol = colorMode === "Custom" ? str(inp, "posColor") : colorMode === "App theme" ? bu : GREEN;
    const negCol = colorMode === "Custom" ? str(inp, "negColor") : colorMode === "App theme" ? bd : RED;
    const textCol = str(inp, "textColor");
    const look = bool(inp, "look");
    const minR = num(inp, "minR");
    const maxR = num(inp, "maxR");
    const lookK = num(inp, "lookOpacity") / 100;
    const showText = bool(inp, "text");
    const textSize = num(inp, "textSize");
    const showZones = bool(inp, "zones");
    const zoneLookback = num(inp, "zoneLookback");
    const absorb = bool(inp, "absorb");
    const sweepCut = new Map<number, number>();

    const bubbleRadius = (sN: number, zoomK: number) => Math.max(2.5, (minR + (maxR - minR) * Math.max(0, Math.min(1, sN))) * zoomK);
    const zoomOf = (env: DrawEnv) => (look && bool(inp, "shrink") ? Math.min(1, Math.max(0.4, (env.ts.barSpacing + 4) / 18)) : 1);

    const drawBubble = (g: CanvasRenderingContext2D, x: number, y: number, rad: number, col: string, sN: number, hollow: boolean) => {
      const aFill = (0.25 + 0.5 * sN) * lookK;
      g.beginPath();
      g.arc(x, y, rad, 0, Math.PI * 2);
      if (!hollow) {
        g.fillStyle = alpha(col, Math.min(1, aFill));
        g.fill();
        g.strokeStyle = alpha(col, Math.min(1, aFill + 0.35 * lookK));
        g.lineWidth = 1;
      } else {
        g.fillStyle = alpha(col, Math.min(1, 0.07 * lookK));
        g.fill();
        g.strokeStyle = alpha(col, Math.min(1, aFill + 0.25 * lookK));
        g.lineWidth = 1.5 + 1.5 * sN;
      }
      g.stroke();
    };
    const ring = (g: CanvasRenderingContext2D, x: number, y: number, rad: number, col: string, width: number) => {
      g.beginPath();
      g.arc(x, y, rad, 0, Math.PI * 2);
      g.strokeStyle = col;
      g.lineWidth = width;
      g.stroke();
    };
    const text = (g: CanvasRenderingContext2D, t: string, x: number, y: number, col: string) => {
      g.fillStyle = col;
      g.fillText(t, x, y);
    };

    /** Labels: inside the bubble when they fit, else to its right with a halo; ones that would overlap are skipped. */
    type Lbl = { x: number; y: number; r: number; t: string; buy: boolean; hollow?: boolean };
    const flushLabels = (g: CanvasRenderingContext2D, lbls: Lbl[]) => {
      const placed: [number, number, number, number][] = [];
      const h = textSize + 4;
      const halo = alpha(th.background, 0.9);
      const minLabelR = num(inp, "labelMinR");
      let shown = 0;
      for (const l of lbls) {
        if (shown >= 300) break;
        if (l.r < minLabelR) continue;
        const w = g.measureText(l.t).width + 4;
        const inside = l.r >= 10 && w <= l.r * 2 - 2;
        const cx = inside ? l.x : l.x + l.r + 3 + w / 2;
        const rc: [number, number, number, number] = [cx - w / 2, l.y - h / 2, cx + w / 2, l.y + h / 2];
        if (placed.some((p) => rc[2] >= p[0] && rc[0] <= p[2] && rc[3] >= p[1] && rc[1] <= p[3])) continue;
        placed.push(rc);
        shown++;
        if (inside) {
          // A hollow bubble has almost no fill behind its text: the side color reads on any theme.
          text(g, l.t, cx, l.y, l.hollow ? (l.buy ? posCol : negCol) : textCol);
          continue;
        }
        g.strokeStyle = halo;
        g.lineWidth = 3;
        g.strokeText(l.t, cx, l.y);
        text(g, l.t, cx, l.y, l.buy ? posCol : negCol);
      }
    };

    type Zone = { bar: number; price: number; half: number; buy: boolean };
    /** Bands from each bubble to the right until a close goes through; the most recent `zoneMax`. */
    const drawZones = (env: DrawEnv, zl: Zone[], from: number) => {
      const g = env.ctx;
      const top = env.top;
      const bottom = env.top + env.height;
      const za = num(inp, "zoneOpacity") / 100;
      zl.sort((p, q) => q.bar - p.bar);
      let drawn = 0;
      for (const z of zl) {
        if (drawn >= num(inp, "zoneMax")) break;
        const zTop = z.price + z.half;
        const zBot = z.price - z.half;
        let endBar = -1;
        for (let j = z.bar + 1; j < n && j - z.bar <= 500; j++) {
          if (z.buy ? close[j] < zBot : close[j] > zTop) {
            endBar = j;
            break;
          }
        }
        if (endBar >= 0 && endBar < from) continue;
        drawn++;
        const yT = env.y(zTop);
        const yB = env.y(zBot);
        if (yB < top || yT > bottom) continue;
        const x0 = Math.max(0, env.ts.indexToX(z.bar));
        const x1 = Math.min(env.width, endBar >= 0 ? env.ts.indexToX(endBar) : env.width);
        if (x1 <= x0) continue;
        const col = z.buy ? posCol : negCol;
        const hgt = Math.max(1, yB - yT);
        g.fillStyle = alpha(col, za);
        g.fillRect(x0, yT, x1 - x0, hgt);
        g.strokeStyle = alpha(col, Math.min(1, za * 3));
        g.lineWidth = 1;
        g.strokeRect(x0, yT, x1 - x0, hgt);
      }
    };

    /** Absorption ring and tag around a bubble at (x, y). */
    const absRing = (g: CanvasRenderingContext2D, x: number, y: number, rad: number, sellAbs: boolean) => {
      const col = sellAbs ? ABS_BULL : ABS_BEAR;
      ring(g, x, y, rad + 4, col, 2.5);
      text(g, sellAbs ? "ABS-S" : "ABS-B", x, y - rad - textSize * 1.2, col);
    };
    const followThrough = (k: number) => {
      let hiM = -Infinity;
      let loM = Infinity;
      for (let q = k; q <= k + absorbBars; q++) {
        if (high[q] > hiM) hiM = high[q];
        if (low[q] < loM) loM = low[q];
      }
      return [hiM, loM];
    };

    /** Sweep auto cutoff for bar k: from the sweeps of the bars before it only. */
    const sweepCutoff = (k: number) => {
      const hit = sweepCut.get(k);
      if (hit !== undefined) return hit;
      const pool: number[] = [];
      for (let q = Math.max(0, k - lookback); q < k; q++) for (const x of sweeps[q] ?? []) pool.push(x.vol);
      let cut = Math.max(1, num(inp, "sweepMinVol"));
      if (pool.length >= 20) {
        pool.sort((p, q) => p - q);
        cut = Math.max(cut, pctOf(pool, num(inp, "sweepAutoPct")));
      }
      sweepCut.set(k, cut);
      return cut;
    };

    const drawDelta = (env: DrawEnv) => {
      const g = env.ctx;
      const from = Math.max(env.from, firstBar);
      const to = Math.min(env.to, n - 1);
      if (to < from) return;
      const top = env.top;
      const bottom = env.top + env.height;
      const recentFrom = Math.max(0, to - lookback);
      const visFrom = showZones ? Math.max(0, from - zoneLookback) : from;
      const extreme = bool(inp, "extreme");
      const auto = str(inp, "mode") === MODE_AUTO;
      const recent: number[] = [];
      let vis: { k: number; x: Bucket }[] = [];
      for (let k = Math.max(firstBar, Math.min(visFrom, recentFrom)); k <= to; k++) {
        const bdk = deltas[k];
        if (!bdk) continue;
        if (k >= recentFrom && (auto || extreme)) for (const x of bdk.buckets) recent.push(Math.abs(x.delta));
        if (k < visFrom) continue;
        for (const x of bdk.buckets) vis.push({ k, x });
      }
      let thr = num(inp, "threshold");
      if ((auto || extreme) && recent.length >= 20) {
        recent.sort((p, q) => p - q);
        thr = Math.max(num(inp, "autoMin"), pctOf(recent, num(inp, extreme ? "extremePct" : "autoPct")));
      }
      const perBar = extreme ? num(inp, "extremeKeep") : num(inp, "maxPerBar");
      if (extreme || perBar > 0) {
        const byBar = new Map<number, Bucket[]>();
        for (const v of vis) {
          if (Math.abs(v.x.delta) <= thr) continue;
          let l = byBar.get(v.k);
          if (!l) byBar.set(v.k, (l = []));
          l.push(v.x);
        }
        vis = [];
        for (const [k, l] of byBar) {
          l.sort((p, q) => Math.abs(q.delta) - Math.abs(p.delta));
          if (extreme) {
            let nb = 0;
            let ns = 0;
            for (const x of l) if (x.delta > 0 ? nb++ < perBar : ns++ < perBar) vis.push({ k, x });
          } else for (const x of l.slice(0, perBar)) vis.push({ k, x });
        }
      }
      const l2X = num(inp, "l2X");
      const l2 = bool(inp, "l2");
      if (l2 && bool(inp, "l2Confirmed")) vis = vis.filter((v) => !deltas[v.k]?.book || v.x.rq >= l2X);
      const whale = str(inp, "sizeRef") === SIZE_WHALE && num(inp, "whale") > thr;
      let md = 0;
      if (!whale) {
        if (bool(inp, "scaleVisible")) {
          for (const v of vis) if (v.k >= from) md = Math.max(md, Math.abs(v.x.delta));
        } else md = globalMax;
      }
      const minI = thr;
      const maxI = whale ? num(inp, "whale") : md + md / 2.15;

      if (showZones) {
        const half = (lvls / 2) * tick;
        drawZones(
          env,
          vis.filter((v) => Math.abs(v.x.delta) > thr).map((v) => ({ bar: v.k, price: v.x.px, half, buy: v.x.delta > 0 })),
          from,
        );
      }

      g.save();
      g.font = `bold ${textSize}px ${th.font}`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      const zoomK = zoomOf(env);
      const alphaOld = num(inp, "opacity") / 100;
      if (look) vis.sort((p, q) => Math.abs(q.x.delta) - Math.abs(p.x.delta));
      const lbls: Lbl[] = [];
      for (const v of vis) {
        const a = Math.abs(v.x.delta);
        if (a <= thr || v.k < from) continue;
        const y = env.y(v.x.px);
        if (y < top - 50 || y > bottom + 50) continue;
        const x = env.ts.indexToX(v.k);
        const norm = maxI > minI ? Math.max(0, Math.min(1, (a - minI) / (maxI - minI))) : 0;
        const sN = Math.sqrt(norm);
        const buy = v.x.delta > 0;
        const col = buy ? posCol : negCol;
        let rad: number;
        if (look) {
          rad = bubbleRadius(sN, zoomK);
          drawBubble(g, x, y, rad, col, sN, false);
        } else {
          rad = Math.min(maxR, maxI > minI ? norm * (maxR - minR) + minR : minR);
          g.beginPath();
          g.arc(x, y, rad, 0, Math.PI * 2);
          g.fillStyle = alpha(col, alphaOld);
          g.fill();
        }
        if (absorb && v.k + absorbBars <= n - 2) {
          const [hiM, loM] = followThrough(v.k);
          const half = (lvls / 2) * tick;
          if (buy ? hiM - (v.x.px + half) < need : v.x.px - half - loM < need) absRing(g, x, y, rad, !buy);
        }
        if (l2 && v.x.rq >= l2X) {
          // Buyers traded into offers that kept reloading: sellers resisting, and the reverse.
          const sideCol = buy ? str(inp, "resistColor") : str(inp, "supportColor");
          ring(g, x, y, rad + 8, bool(inp, "ringFollows") ? sideCol : str(inp, "reloadColor"), 2);
          const cap1 = `${buy ? "RESISTANCE" : "SUPPORT"} (${v.x.rq.toFixed(1)}x)`;
          const cap2 = `${fmtSize(v.x.traded)} ${buy ? "bought, offer only showed" : "sold, bid only showed"} ${fmtSize(v.x.shown)}`;
          text(g, cap1, x, y + rad + 6 + textSize * 0.7, sideCol);
          text(g, cap2, x, y + rad + 6 + textSize * 1.9, sideCol);
        }
        if (showText) {
          if (look) lbls.push({ x, y, r: rad, t: fmtSize(v.x.delta), buy });
          else text(g, Math.round(v.x.delta).toString(), x, y, textCol);
        }
      }
      if (look && showText) flushLabels(g, lbls);

      if (bool(inp, "sweepOn")) {
        let list: { k: number; x: Sweep }[] = [];
        const auto2 = bool(inp, "sweepAuto");
        for (let k = from; k <= to; k++) for (const x of sweeps[k] ?? []) if (!auto2 || x.vol >= sweepCutoff(k)) list.push({ k, x });
        if (bool(inp, "sweepBiggest")) {
          const best = new Map<string, { k: number; x: Sweep }>();
          for (const v of list) {
            const key = `${v.k}|${v.x.buy}`;
            const o = best.get(key);
            if (!o || v.x.vol > o.x.vol) best.set(key, v);
          }
          list = list.filter((v) => best.get(`${v.k}|${v.x.buy}`) === v);
        }
        const minVol = Math.max(1, num(inp, "sweepMinVol"));
        for (const v of list) {
          const y = env.y(v.x.price);
          if (y < top - 50 || y > bottom + 50) continue;
          const x = env.ts.indexToX(v.k);
          // The minimum volume = the smallest bubble, 16 × the minimum = the biggest (log scale).
          const rad = bubbleRadius(Math.max(0, Math.min(1, Math.log2(v.x.vol / minVol) / 4)), zoomK);
          const col = v.x.buy ? SWEEP_BUY : SWEEP_SELL;
          g.beginPath();
          g.arc(x, y, rad, 0, Math.PI * 2);
          g.fillStyle = alpha(col, 0.5);
          g.fill();
          ring(g, x, y, rad + 2, col, 2.5);
          if (showText) text(g, v.x.buy ? "SWP-B" : "SWP-S", x, y - rad - textSize * 1.2, col);
        }
      }

      if (bool(inp, "barDelta")) {
        for (let k = from; k <= to; k++) {
          const bdk = deltas[k];
          if (!bdk) continue;
          const y = env.y(low[k]) + textSize + 6;
          if (y < top || y > bottom) continue;
          const t = Math.round(bdk.total);
          text(g, t > 0 ? `+${t}` : `${t}`, env.ts.indexToX(k), y, t >= 0 ? posCol : negCol);
        }
      }
      g.restore();
    };

    const drawOrders = (env: DrawEnv) => {
      const g = env.ctx;
      const from = Math.max(env.from, firstBar);
      const to = Math.min(env.to, n - 1);
      if (to < from || to < 1) return;
      const top = env.top;
      const bottom = env.top + env.height;
      const recentFrom = Math.max(0, to - lookback);
      const visFrom = showZones ? Math.max(0, from - zoneLookback) : from;
      const auto = str(inp, "orderMode") === MODE_AUTO;
      const strength = STRENGTHS.indexOf(str(inp, "orderStrength"));
      const pct = strength >= 0 && strength < 3 ? STRENGTH_PCT[strength] : num(inp, "orderTopPct");
      const keep = num(inp, "orderKeep");
      const all: (BigOrder & { k: number })[] = [];
      const hist = new Float64Array(HIST_BINS);
      let total = 0;
      for (let k = Math.max(0, Math.min(visFrom, recentFrom)); k <= to; k++) {
        const o = ords[k];
        if (!o) continue;
        if (auto && k >= recentFrom)
          for (let q = 0; q < HIST_BINS; q++) {
            hist[q] += o.hist[q];
            total += o.hist[q];
          }
        if (k >= visFrom) for (const x of o.list) all.push({ ...x, k });
      }
      let thr = num(inp, "orderMin");
      let tieBudget = Infinity;
      if (auto && total >= 200) {
        // The top kTop orders: a coarse cut from the histogram, then the exact sizes above it.
        const kTop = Math.max(1, Math.round(total * (pct / 100)));
        let cum = 0;
        let bn = HIST_BINS - 1;
        for (; bn > 0; bn--) {
          cum += hist[bn];
          if (cum >= kTop) break;
        }
        const coarse = Math.pow(2, bn / 4) * 0.999;
        const rs: number[] = [];
        for (let k = recentFrom; k <= to; k++) for (const x of ords[k]?.list ?? []) if (x.vol >= coarse) rs.push(x.vol);
        if (rs.length >= kTop) {
          rs.sort((p, q) => p - q);
          const cut = rs[rs.length - kTop];
          thr = cut;
          tieBudget = kTop - rs.filter((v) => v > cut).length;
        } else thr = keep;
      }
      if (thr < keep) thr = keep;
      all.sort((p, q) => q.k - p.k);
      let vis: (BigOrder & { k: number })[] = [];
      for (const o of all) {
        if (o.vol < thr) continue;
        if (o.vol === thr && tieBudget !== Infinity) {
          if (tieBudget <= 0) continue;
          tieBudget--;
        }
        vis.push(o);
      }
      if (!vis.length) return;
      vis.sort((p, q) => q.vol - p.vol);
      const maxPer = num(inp, "orderMaxPerBar");
      if (maxPer > 0) {
        const cnt = new Map<number, number>();
        vis = vis.filter((o) => {
          const c0 = cnt.get(o.k) ?? 0;
          if (c0 >= maxPer) return false;
          cnt.set(o.k, c0 + 1);
          return true;
        });
      }
      if (vis.length > 4000) vis.length = 4000;
      let qMax = 0;
      for (const o of vis) if (o.k >= from && o.vol > qMax) qMax = o.vol;
      const spanV = Math.max(1e-9, Math.max(qMax, thr * 1.0001) - thr);
      if (showZones) drawZones(env, vis.map((o) => ({ bar: o.k, price: (o.min + o.max) / 2, half: (o.max - o.min) / 2 + tick / 2, buy: o.buy })), from);

      g.save();
      g.font = `bold ${textSize}px ${th.font}`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      const zoomK = zoomOf(env);
      const alphaOld = num(inp, "opacity") / 100;
      const slot = env.ts.barSpacing;
      const atTime = bool(inp, "orderAtTime");
      const lbls: Lbl[] = [];
      for (const o of vis) {
        if (o.k < from) continue;
        const y = env.y(o.price);
        if (y < top - 50 || y > bottom + 50) continue;
        let x = env.ts.indexToX(o.k);
        if (atTime) {
          const len = tfSec > 0 ? tfSec : o.k + 1 < n ? ctx.bars.time[o.k + 1] - ctx.bars.time[o.k] : 0;
          if (len > 0) x += (Math.max(0, Math.min(1, (o.t - ctx.bars.time[o.k]) / len)) - 0.5) * slot * 0.9;
        }
        const norm = Math.max(0, Math.min(1, (o.vol - thr) / spanV));
        const sN = Math.sqrt(norm);
        const col = o.buy ? posCol : negCol;
        let rad: number;
        if (look) {
          rad = bubbleRadius(sN, zoomK);
          // Hollow: an order that filled in several prints.
          drawBubble(g, x, y, rad, col, sN, o.prints >= 2);
        } else {
          rad = minR + (maxR - minR) * norm;
          g.beginPath();
          g.arc(x, y, rad, 0, Math.PI * 2);
          g.fillStyle = alpha(col, alphaOld);
          g.fill();
        }
        if (absorb && o.k + absorbBars <= n - 2) {
          const [hiM, loM] = followThrough(o.k);
          if (o.buy ? hiM - o.max < need : o.min - loM < need) absRing(g, x, y, rad, !o.buy);
        }
        if (showText) {
          if (look) lbls.push({ x, y, r: rad, t: fmtSize(o.vol), buy: o.buy, hollow: o.prints >= 2 });
          else text(g, fmtSize(o.vol), x, y, textCol);
        }
      }
      if (look && showText) flushLabels(g, lbls);
      g.restore();
    };

    return {
      plots,
      draw: { above: orders ? drawOrders : drawDelta },
      status: orders ? undefined : `${lvls} ticks`,
    };
  },
};
