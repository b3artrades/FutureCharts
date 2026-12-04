/**
 * CVD Zones Heatmap Ultra: port of Josh's Pine v6 script (© B3AR_Trades).
 *
 * Each of the last `Columns` bars gets a column: the volume of the previous
 * `Profile Depth` bars at each price (buy + sell, optionally weighted toward
 * recent bars), in price rows sized from that column's price span. Columns are
 * drawn as a heatmap behind the candles, row grid sized to the visible columns,
 * with the same normalization, peak clipping, vertical spread, contrast,
 * intensity, column smoothing, candle clearance, themes, legend and hotspots.
 *
 * Volume placement: "Exact" uses the trade tape (every contract at the price it
 * traded, real buy / sell) where the footprint covers a bar, else 1-second
 * bars; the other Data Quality options use 1s / 5s / 15s bars like the Pine
 * version's lower-timeframe request, with the same close-location buy / sell
 * split. Bars with no lower-timeframe data fall back to the bar itself.
 */
import type { BarSeries } from "../../data/barSeries";
import { findTimeframe } from "../../data/symbols";
import { buildColumn, type BarArrays, type Column, type ColumnParams, type PackedEntries } from "../cvdColumns";
import ColumnWorker from "../cvdColumns.worker?worker&inline";
import { drawLegend, drawLevelGrid, levelColors, HEAT_THEMES } from "../heat";
import { drawHeatGL, noteHeatCost, type HeatGLData } from "../heatGL";
import * as ta from "../ta";
import { tc } from "../../chart/theme";
import type { ComputeContext, IndicatorDef, InputDef, Inputs, Output } from "../types";
import { alpha, bool, num, str } from "../util";

const THRESH_PCT = 5.0;
const HS_ATR_MULT = 1.5;
const HS_EXTEND = 20;
const HS_BUY = "#26A69A";
const HS_SELL = "#EF5350";
const EPS = 1e-9;
const INT_KNEE = 0.5;

const QUALITY = ["Exact (trades)", "High Quality", "Quality", "Performance"];

const s = (id: string, label: string, def: string, options: string[], group: string, tooltip: string): InputDef => ({ id, label, type: "select", default: def, options, group, tooltip });
const i = (id: string, label: string, def: number, min: number, max: number, group: string, tooltip: string, step?: number): InputDef => ({ id, label, type: "int", default: def, min, max, step, group, tooltip });
const f = (id: string, label: string, def: number, min: number, max: number, step: number, group: string, tooltip: string): InputDef => ({ id, label, type: "float", default: def, min, max, step, group, tooltip });
const b = (id: string, label: string, def: boolean, group: string, tooltip: string): InputDef => ({ id, label, type: "bool", default: def, group, tooltip });

const INPUTS: InputDef[] = [
  s("profileType", "Profile Depth", "Extended Profile", ["Shallow Profile", "Balanced Profile", "Deep Profile", "Extended Profile"], "Profile", "How many past bars each column's volume is built from. Shallow 100, Balanced 300, Deep 600, Extended 1000. Deeper shows longer-lasting levels but loads slower."),
  s("recencyMode", "Recency Weighting", "Light", ["Off", "Light", "Strong"], "Profile", "Makes recent volume count more than older volume. Off: all bars count the same. Light: the oldest bars count about half. Strong: the oldest bars count about an eighth."),
  s("priceSpan", "Price Span", "Full Profile", ["Full Profile", "Recent Range"], "Profile", "Which prices the heatmap covers. Full Profile: every price in the profile. Recent Range: only prices around recent trading, for sharper detail near price. Volume outside the range isn't shown."),
  i("focusBars", "Focus Bars", 100, 10, 1000, "Profile", "Recent Range only. How many recent bars set the price range shown."),
  i("rangePadPct", "Range Padding %", 40, 0, 500, "Profile", "Recent Range only. Extra room above and below the recent range, as a percent of that range. Higher shows more of the nearby levels.", 5),
  i("minSpanPct", "Minimum Span % of Full Range", 40, 0, 100, "Profile", "Recent Range only. The shown range is never smaller than this percent of the full profile's range, so quiet markets still show nearby levels. 0 turns it off.", 5),
  s("heatmapRes", "Heatmap Resolution", "Max", ["Low", "Standard", "High", "Max"], "Profile", "How many price rows and color shades are drawn. Higher looks smoother and more detailed, but takes longer to draw."),
  i("colsInput", "Columns", 900, 50, 5000, "Profile", "How many recent bars get a heatmap column, which sets how far back the heatmap reaches. More columns take longer to load.", 50),
  s("dataQuality", "Data Quality", "Exact (trades)", QUALITY, "Profile", "How precisely volume is placed inside each bar. Exact: every contract at the price it traded, with the real buy / sell side (needs trade data; other bars use 1-second bars). High Quality: 1-second bars. Quality: 5-second bars. Performance: 15-second bars, fastest."),
  i("contrastPct", "Contrast", 65, 0, 100, "Heatmap", "Hides weak volume so strong levels stand out. 0 shows everything; higher values hide more of the faint areas.", 5),
  i("intensityPct", "Intensity", 0, -100, 100, "Heatmap", "Adjusts how easily levels reach the brightest colors. Higher: more levels show in the brightest colors. Lower: only the very strongest levels do. The faint colors barely change.", 10),
  b("showLegend", "Show Color Legend", true, "Heatmap", "Shows the color scale in the bottom-left corner, from weakest to strongest volume."),
  i("hmAlpha", "Heatmap Transparency %", 15, 0, 100, "Heatmap", "How see-through the heatmap is. Faint areas fade out more than strong ones. Also affects the hotspot boxes.", 5),
  s("colorTheme", "Color Theme", "Thermal", HEAT_THEMES, "Heatmap", "The color scheme. Every theme runs from dark (light volume) to bright (heavy volume). Viridis is the easiest to read with color blindness."),
  b("hideCandle", "Clear Behind Candles", true, "Candle Clearance", "Leaves the heatmap blank behind candles so they stay easy to read. Doesn't change the volume calculation."),
  f("clearGap", "Clearance Gap (x ATR)", 0, 0, 2, 0.05, "Candle Clearance", "Extra blank space above and below each candle, measured in average bar sizes (ATR). 0 = just the candle."),
  s("normScope", "Normalization", "Smoothed Peak", ["Off", "Smoothed Peak"], "Rendering", "How brightness is scaled. Off: each column's strongest level is the brightest, so a new heavy level instantly dims everything else. Smoothed Peak: brightness adjusts gradually, so colors stay steadier."),
  i("peakLen", "Peak Smoothing (bars)", 25, 2, 400, "Rendering", "Smoothed Peak only. How many bars brightness takes to adjust. Higher = steadier colors. Lower = adapts faster."),
  f("peakClipPct", "Peak Clipping %", 99.5, 50, 100, 0.1, "Rendering", "Stops a few very heavy levels from dimming the rest of the heatmap. Brightness is scaled to this percent of each column's levels instead of its single heaviest one; anything above shows in the brightest color. Lower = more of the heatmap brightens. 100 turns it off."),
  f("spreadRows", "Vertical Spread", 0, 0, 10, 0.1, "Rendering", "Blends each level's volume with the levels just above and below it, so very thin hot lines show as wider zones. Higher = wider, softer zones. 0 turns it off. Doesn't change hotspots."),
  s("gridMode", "Price Grid", "Interpolated", ["Fixed", "Interpolated", "Nearest"], "Rendering", "How price rows line up from column to column. Fixed: rows sit at the same prices in every column, for straight, even bands. Interpolated: blends neighboring rows for the smoothest look. Nearest: sharper edges with a slight stair-step."),
  s("rowFloorMode", "Minimum Row Size", "ATR", ["Off", "ATR", "Ticks"], "Rendering", "Keeps price rows from getting too thin when the market goes quiet, so levels stay readable as solid bands. Off: no minimum. ATR: scales with the market's average bar size. Ticks: a fixed size you set."),
  f("rowAtrMult", "ATR Multiple", 0.2, 0.01, 5, 0.05, "Rendering", "ATR mode only. Minimum row height as a fraction of the average bar size. Higher = thicker bands."),
  i("rowAtrLen", "ATR Length", 50, 1, 500, "Rendering", "ATR mode only. How many bars are used to measure the average bar size. Higher = steadier row size."),
  i("minRowTicks", "Ticks", 10, 1, 10000, "Rendering", "Ticks mode only. Minimum row height in ticks (the smallest price step for the symbol)."),
  s("colSmooth", "Column Smoothing", "Strong", ["Off", "Light", "Strong"], "Rendering", "Blends each column with the ones before it to reduce flicker. Light: mild. Strong: smoother, but changes take a few bars to fully show."),
  b("showHotspot", "Show Hotspots", false, "Hotspots", "Marks the price levels with the most volume in the latest profile, with the buy/sell split for each."),
  i("topN", "Hotspot Count", 4, 1, 10, "Hotspots", "Maximum number of hotspots. Levels too close to a stronger one are skipped, so fewer may appear."),
  b("useCustomTf", "Use custom lower timeframe", false, "Advanced", "Use your own smaller timeframe to place volume inside each bar, instead of the one Data Quality picks."),
  { id: "lowerTf", label: "Timeframe", type: "timeframe", default: "1m", group: "Advanced", tooltip: "The smaller timeframe to use when the setting above is on. Must be lower than the chart's timeframe." },
];

/** Lower timeframe for the inputs, or null when bars are used as they are. */
function ltfFor(inp: Inputs, chartSec: number): string | null {
  const id = bool(inp, "useCustomTf") ? str(inp, "lowerTf") : str(inp, "dataQuality") === "Quality" ? "5s" : str(inp, "dataQuality") === "Performance" ? "15s" : "1s";
  const tf = findTimeframe(id);
  return tf && tf.seconds < chartSec ? tf.id : null;
}

/** Bar-level buy / sell split by where the close sits in the range (the Pine splitVol). */
function splitVol(h: number, l: number, c: number, v: number): [number, number] {
  const rng = h - l;
  const bF = rng > 0 ? (c - l) / rng : 0.5;
  const sF = rng > 0 ? (h - c) / rng : 0.5;
  return [v * bF, v * sF];
}

/**
 * Footprint cells per bar become at most this many entries (each at its group's volume-weighted
 * price). Columns bin a whole period's span into a few hundred rows, so more is wasted: on
 * BTC-USD ($0.01 ticks) a 1-minute bar holds thousands of cells, and copying every one for
 * ~1,900 bars ran out of memory ("Array buffer allocation failed").
 */
const MAX_FP_ENTRIES = 64;

/** Volume placement per bar from `from` on: exact trade prices (footprint) or lower-timeframe bars (typical price, splitVol). */
function buildEntries(ctx: ComputeContext, inp: Inputs, ltf: BarSeries | null, from: number): PackedEntries {
  const n = ctx.n;
  const bars = ctx.bars;
  const fp = str(inp, "dataQuality").startsWith("Exact") && !bool(inp, "useCustomTf") ? ctx.footprint() : null;
  const off = new Int32Array(Math.max(0, n - from) + 1);
  // First lower-timeframe bar at or after `from`.
  let j0 = 0;
  if (ltf) {
    let lo = 0;
    let hi = ltf.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (ltf.time[m] < bars.time[from]) lo = m + 1;
      else hi = m;
    }
    j0 = lo;
  }
  // Two passes: count, then fill arrays of the exact size (no growing lists, no copies).
  const groupOf = (cnt: number) => Math.max(1, Math.ceil(cnt / MAX_FP_ENTRIES));
  let total = 0;
  for (let k = from, j = j0; k < n; k++) {
    const end = k + 1 < n ? bars.time[k + 1] : Infinity;
    const start = j;
    if (ltf) while (j < ltf.length && ltf.time[j] < end) j++;
    if (fp && fp.has(k)) total += Math.ceil(fp.cnt[k] / groupOf(fp.cnt[k]));
    else total += j - start;
  }
  const P = new Float64Array(total);
  const B = new Float64Array(total);
  const S = new Float64Array(total);
  let e = 0;
  let j = j0;
  for (let k = from; k < n; k++) {
    off[k - from] = e;
    const end = k + 1 < n ? bars.time[k + 1] : Infinity;
    if (fp && fp.has(k)) {
      const cnt = fp.cnt[k];
      const o = fp.off[k];
      const g = groupOf(cnt);
      for (let r0 = 0; r0 < cnt; r0 += g) {
        let bv = 0;
        let sv = 0;
        let pw = 0;
        const r1 = Math.min(cnt, r0 + g);
        for (let r = r0; r < r1; r++) {
          const v = fp.buy[o + r] + fp.sell[o + r];
          bv += fp.buy[o + r];
          sv += fp.sell[o + r];
          pw += v * (fp.lo[k] + r);
        }
        const vol = bv + sv;
        if (vol <= 0) continue;
        P[e] = (pw / vol) * fp.tickSize;
        B[e] = bv;
        S[e] = sv;
        e++;
      }
      if (ltf) while (j < ltf.length && ltf.time[j] < end) j++;
      continue;
    }
    if (!ltf) continue;
    for (; j < ltf.length && ltf.time[j] < end; j++) {
      const [bv, sv] = splitVol(ltf.high[j], ltf.low[j], ltf.close[j], ltf.volume[j]);
      P[e] = (ltf.high[j] + ltf.low[j] + ltf.close[j]) / 3;
      B[e] = bv;
      S[e] = sv;
      e++;
    }
  }
  off[Math.max(0, n - from)] = e;
  // Empty groups were skipped: trim to what was filled (a copy, so the worker isn't sent the rest).
  const fit = (x: Float64Array) => (e === total ? x : x.slice(0, e));
  return { base: from, off, p: fit(P), b: fit(B), s: fit(S) };
}

// ---------------------------------------------------------------- background thread

let worker: Worker | null | undefined;
let jobSeq = 0;
const waiting = new Map<number, (r: WorkerResult) => void>();

interface WorkerResult {
  id: number;
  lo: Float64Array;
  step: Float64Array;
  n: Int32Array;
  peak: Float64Array;
  hi: Float64Array;
  low: Float64Array;
  ok: Uint8Array;
  off: Int32Array;
  values: Float32Array;
}

function getWorker(): Worker | null {
  if (worker !== undefined) return worker;
  try {
    worker = new ColumnWorker();
    worker.onmessage = (e: MessageEvent<WorkerResult>) => {
      waiting.get(e.data.id)?.(e.data);
      waiting.delete(e.data.id);
    };
    worker.onerror = () => {
      worker = null;
    };
  } catch {
    worker = null;
  }
  return worker;
}

/** Builds columns in the background thread (null when workers aren't available). */
function buildInWorker(idx: number[], P: ColumnParams, A: BarArrays, E: PackedEntries): Promise<(Column | null)[]> | null {
  const w = getWorker();
  if (!w) return null;
  const id = ++jobSeq;
  return new Promise((resolve) => {
    waiting.set(id, (r) => {
      resolve(idx.map((_, j) => (r.ok[j] ? { lo: r.lo[j], step: r.step[j], n: r.n[j], v: r.values.subarray(r.off[j], r.off[j + 1]), peak: r.peak[j], hi: r.hi[j], low: r.low[j] } : null)));
    });
    w.postMessage({ id, idx, P, A, E });
  });
}

/** Cached columns per series and settings: only the newest column is rebuilt on live updates. */
let columnCache = new WeakMap<BarSeries, { key: string; t0: number; cols: Map<number, Column> }>();

/** Test switches (window.__b3ar.cvdWorker): worker off builds every column on the main thread; clear() drops built columns. */
export const cvdWorkerConfig = {
  enabled: true,
  clear: () => {
    columnCache = new WeakMap();
  },
};

export const cvdHeatmapDef: IndicatorDef = {
  id: "cvd-zones-heatmap",
  name: "CVD Zones Heatmap Ultra",
  short: "Heatmap",
  category: "Order flow",
  placement: "overlay",
  autoscale: false,
  inputs: INPUTS,
  requests: (inp, chart) => {
    const ltf = chart.tf.nonTime ? null : ltfFor(inp, chart.tf.seconds);
    return ltf ? [{ symbol: chart.symbol, tf: ltf }] : [];
  },
  compute: (ctx, inp) => {
    const n = ctx.n;
    const out: Output = {};
    if (n < 2) return out;
    const { high: H, low: L, close: C, volume: V } = ctx.bars;
    const tick = ctx.spec.tickSize;
    const profileType = str(inp, "profileType");
    const period = profileType === "Shallow Profile" ? 100 : profileType === "Balanced Profile" ? 300 : profileType === "Deep Profile" ? 600 : 1000;
    const res = str(inp, "heatmapRes");
    const TOTAL_BINS = res === "Low" ? 100 : res === "Standard" ? 124 : res === "High" ? 160 : 240;
    const CAP = TOTAL_BINS + 1;
    const maxRows = res === "Low" ? 160 : res === "Standard" ? 240 : res === "High" ? 300 : 480;
    const LEVELS = res === "Low" ? 16 : res === "Standard" ? 24 : res === "High" ? 40 : 48;
    const COLS = Math.min(n, num(inp, "colsInput"));
    const gradMin = num(inp, "contrastPct") / 200;
    const intensityPct = num(inp, "intensityPct");
    const intensityGamma = Math.pow(2, -intensityPct / 100);
    const recency = str(inp, "recencyMode");
    const useDecay = recency !== "Off";
    const halfLife = recency === "Strong" ? period / 3 : period;
    const colSmooth = str(inp, "colSmooth");
    const smoothAlpha = colSmooth === "Light" ? 0.5 : colSmooth === "Strong" ? 1 / 3 : 1;
    const hmAlpha = num(inp, "hmAlpha");
    const hotAlpha = Math.min(90, hmAlpha + 50);
    const focusSpan = str(inp, "priceSpan") === "Recent Range";
    const gridMode = str(inp, "gridMode");
    const fixedGrid = gridMode === "Fixed";
    const interpRows = gridMode === "Interpolated";
    const smoothNorm = str(inp, "normScope") === "Smoothed Peak";
    const peakClipPct = num(inp, "peakClipPct");
    const spreadRows = num(inp, "spreadRows");
    const rowFloorMode = str(inp, "rowFloorMode");
    const sl = (a: Float64Array) => a.subarray(0, n);
    const rowAtr = ta.atr(sl(H), sl(L), sl(C), num(inp, "rowAtrLen"));
    const atr14 = ta.atr(sl(H), sl(L), sl(C), 14);
    const minRowAt = (k: number): number => {
      if (rowFloorMode === "Ticks") return num(inp, "minRowTicks") * tick;
      if (rowFloorMode !== "ATR") return 0;
      const raw = (rowAtr[k] === rowAtr[k] ? rowAtr[k] : 0) * num(inp, "rowAtrMult");
      if (!fixedGrid) return raw;
      return raw <= tick ? tick : tick * Math.pow(2, Math.round(Math.log(raw / tick) / Math.log(2)));
    };
    // Volume placement for every bar any column can reach.
    const firstCol = n - COLS;
    const ltfId = ctx.tf.nonTime ? null : ltfFor(inp, ctx.tf.seconds);
    const ltf = ltfId ? ctx.series(ctx.spec.symbol, ltfId) : null;
    const key = JSON.stringify([inp, ltfId, ltf?.length ? ltf.time[0] : 0]);
    let cache = columnCache.get(ctx.bars);
    if (!cache || cache.key !== key || cache.t0 !== ctx.bars.time[0]) {
      cache = { key, t0: ctx.bars.time[0], cols: new Map() };
      columnCache.set(ctx.bars, cache);
    }
    const P: ColumnParams = {
      period,
      totalBins: TOTAL_BINS,
      cap: CAP,
      focusSpan,
      focusBars: num(inp, "focusBars"),
      rangePadPct: num(inp, "rangePadPct"),
      minSpanPct: num(inp, "minSpanPct"),
      fixedGrid,
      decayRate: useDecay ? Math.exp(Math.log(0.5) / halfLife) : 1,
      spreadRows,
      peakClipPct,
      tick,
      threshPct: THRESH_PCT,
    };
    const minRow = new Float64Array(n);
    for (let k = 0; k < n; k++) minRow[k] = minRowAt(k);
    const A: BarArrays = { H: H.slice(0, n), L: L.slice(0, n), C: C.slice(0, n), V: V.slice(0, n), minRow };
    // Closed columns not built yet (the newest column is always rebuilt).
    const missing: number[] = [];
    for (let c = 0; c < COLS; c++) {
      const bi = firstCol + c;
      if (bi < n - 1 && !cache.cols.has(ctx.bars.time[bi])) missing.push(bi);
    }
    const entFrom = Math.max(0, (missing.length ? missing[0] : n - 1) - period + 1);
    const E = buildEntries(ctx, inp, ltf, entFrom);
    const c0 = cache;
    const store = (bi: number, col: Column | null) => {
      if (col) c0.cols.set(ctx.bars.time[bi], { lo: col.lo, step: col.step, n: col.n, v: col.v, peak: col.peak, hi: col.hi, low: col.low });
    };
    let lastDisp: Float64Array | null = null;
    let lastCol: Column | null = null;
    let lastBuy: Float64Array | null = null;
    let lastSell: Float64Array | null = null;
    const finishWith = (): Output => {
      const last = buildColumn(n - 1, P, A, E);
      if (last) {
        lastCol = last;
        lastDisp = last.disp;
        lastBuy = last.buy;
        lastSell = last.sell;
      }
      const cols: (Column | null)[] = new Array(COLS).fill(null);
      for (let c = 0; c < COLS; c++) {
        const bi = firstCol + c;
        cols[c] = bi === n - 1 ? lastCol : (c0.cols.get(ctx.bars.time[bi]) ?? null);
      }
      return finish(cols);
    };

    const finish = (cols: (Column | null)[]): Output => {
    // Brightness scale per column: smoothed peak (EMA of peak per unit of price, oldest first) or the column's own peak.
    const den = new Float64Array(COLS);
    const peakAlpha = 2 / (num(inp, "peakLen") + 1);
    let smDens = NaN;
    for (let c = 0; c < COLS; c++) {
      const col = cols[c];
      if (!col) continue;
      const dens = col.step > 0 ? col.peak / col.step : 0;
      smDens = smDens !== smDens ? dens : smDens + peakAlpha * (dens - smDens);
      den[c] = smoothNorm ? smDens * col.step : col.peak;
    }
    // Candle clearance: each column clears its own and the previous bar's range (+ gap).
    const hideCandle = bool(inp, "hideCandle");
    const cHi = new Float64Array(COLS).fill(NaN);
    const cLo = new Float64Array(COLS).fill(NaN);
    for (let c = 0; c < COLS; c++) {
      const col = cols[c];
      if (col) {
        cHi[c] = col.hi;
        cLo[c] = col.low;
      }
    }
    if (hideCandle) {
      for (let c = COLS - 1; c >= 1; c--) {
        if (cols[c] && cols[c - 1]) {
          cHi[c] = Math.max(cHi[c], cols[c - 1]!.hi);
          cLo[c] = Math.min(cLo[c], cols[c - 1]!.low);
        }
      }
      const gap = num(inp, "clearGap") * (atr14[n - 1] === atr14[n - 1] ? atr14[n - 1] : 0);
      if (gap > 0) {
        for (let c = 0; c < COLS; c++) {
          cHi[c] += gap;
          cLo[c] -= gap;
        }
      }
    }

    const levelOfVal = (v: number): number => {
      if (!(v > gradMin)) return -1;
      let a = gradMin < 1 ? (v - gradMin) / (1 - gradMin) : 0;
      if (intensityPct !== 0 && a > INT_KNEE) {
        const u = Math.min(1, (a - INT_KNEE) / (1 - INT_KNEE));
        a = INT_KNEE + (1 - INT_KNEE) * Math.pow(u, intensityGamma);
      }
      return Math.min(LEVELS - 1, Math.floor(a * LEVELS));
    };
    const colors = levelColors(str(inp, "colorTheme"), LEVELS, hmAlpha);
    // GPU copy of the columns, packed on first draw.
    let glData: HeatGLData | null = null;
    const packGL = (): HeatGLData => {
      if (glData) return glData;
      let base = 0;
      for (const col of cols) if (col) { base = col.lo; break; }
      const vals = new Float32Array(CAP * COLS);
      const meta0 = new Float32Array(COLS * 4);
      const meta1 = new Float32Array(COLS * 4);
      for (let c = 0; c < COLS; c++) {
        const col = cols[c];
        if (!col) continue;
        vals.set(col.v.subarray(0, Math.min(col.n, CAP)), c * CAP);
        meta0.set([col.lo - base, col.step, col.n, den[c]], c * 4);
        meta1.set([cHi[c] - base, cLo[c] - base, 1, 0], c * 4);
      }
      return (glData = { cols: COLS, cap: CAP, vals, meta0, meta1, base, colors, levels: LEVELS });
    };

    out.draw = {
      below: (env) => {
        // Visible columns only; the row grid is sized to them (Pine: "Draw visible area only").
        const cFirst = Math.max(0, env.from - firstCol);
        const cLast = Math.min(COLS - 1, env.to - firstCol);
        let gLo = NaN;
        let gHi = NaN;
        let minStep = NaN;
        let maxStep = NaN;
        let stepSum = 0;
        let valid = 0;
        let vFirst = -1;
        let vLast = -1;
        for (let c = cFirst; c <= cLast; c++) {
          const col = cols[c];
          if (!col) continue;
          const hi = col.lo + col.step * col.n;
          gLo = gLo !== gLo ? col.lo : Math.min(gLo, col.lo);
          gHi = gHi !== gHi ? hi : Math.max(gHi, hi);
          minStep = minStep !== minStep ? col.step : Math.min(minStep, col.step);
          maxStep = maxStep !== maxStep ? col.step : Math.max(maxStep, col.step);
          stepSum += col.step;
          valid++;
          if (vFirst < 0) vFirst = c;
          vLast = c;
        }
        if (!valid || !(gHi > gLo)) return;
        const avgStep = stepSum / valid;
        let span = gHi - gLo;
        let rowH: number;
        let rows: number;
        if (fixedGrid) {
          gLo = Math.floor(gLo / maxStep + EPS) * maxStep;
          span = gHi - gLo;
          rowH = minStep;
          while (span / rowH > maxRows) rowH *= 2;
          if (rowH > maxStep) {
            gLo = Math.floor(gLo / rowH + EPS) * rowH;
            span = gHi - gLo;
          }
          rows = Math.ceil(span / rowH - EPS);
        } else {
          rows = Math.min(maxRows, Math.max(10, Math.ceil(span / avgStep)));
          rowH = span / rows;
        }
        const width = vLast - vFirst + 1;
        const cA = Math.max(0, vFirst - (smoothAlpha < 1 ? 12 : 0));
        const glView = { c0: vFirst, width, cA, rows, gLo, rowH, mode: fixedGrid ? 0 : interpRows ? 1 : 2, alpha: smoothAlpha, gradMin, intensityPct, hideCandle };
        if (drawHeatGL(env, firstCol + vFirst, packGL(), glView)) return;
        const tCpu = performance.now();
        const level = new Int16Array(rows * width).fill(-1);
        for (let r = 0; r < rows; r++) {
          const rowBot = gLo + r * rowH;
          const pc = rowBot + 0.5 * rowH;
          let sm = 0;
          let reset = true;
          for (let c = cA; c <= vLast; c++) {
            const col = cols[c];
            if (!col) {
              reset = true;
              continue;
            }
            const { lo, step: st, n: nb, v: cv } = col;
            let raw = 0;
            if (fixedGrid) {
              if (rowH >= st) {
                const k = Math.round(rowH / st);
                const b0 = Math.round((rowBot - lo) / st);
                let acc = 0;
                let cnt = 0;
                for (let j = 0; j < k; j++) {
                  const bj = b0 + j;
                  if (bj >= 0 && bj < nb) {
                    acc += cv[bj];
                    cnt++;
                  }
                }
                raw = cnt > 0 ? acc / cnt : 0;
              } else {
                const bin = Math.floor((pc - lo) / st);
                raw = bin >= 0 && bin < nb ? cv[bin] : 0;
              }
            } else if (interpRows) {
              if (pc >= lo && pc < lo + st * nb) {
                const fr = (pc - lo) / st - 0.5;
                const i0 = Math.floor(fr);
                const ww = fr - i0;
                const a = i0 >= 0 && i0 < nb ? cv[i0] : 0;
                const z = i0 + 1 >= 0 && i0 + 1 < nb ? cv[i0 + 1] : 0;
                raw = a * (1 - ww) + z * ww;
              }
            } else {
              const bin = Math.floor((pc - lo) / st);
              raw = bin >= 0 && bin < nb ? cv[bin] : 0;
            }
            const d = den[c];
            const val = d > 0 ? Math.sqrt(Math.max(0, raw) / d) : 0;
            if (reset) {
              sm = val;
              reset = false;
            } else sm += smoothAlpha * (val - sm);
            if (c < vFirst) continue;
            const inCandle = hideCandle && rowBot < cHi[c] && rowBot + rowH > cLo[c];
            if (!inCandle) level[r * width + (c - vFirst)] = levelOfVal(sm);
          }
        }
        drawLevelGrid(env, { i0: firstCol + vFirst, cols: width, rows, lo: gLo, rowH, level }, colors);
        noteHeatCost("cpu", performance.now() - tCpu, width * rows);
      },
      above: (env) => {
        if (bool(inp, "showLegend")) {
          const floorFrac = gradMin * gradMin;
          drawLegend(env, colors, LEVELS, smoothNorm ? "% of smoothed peak" : "% of column peak", `${(floorFrac * 100).toFixed(1).replace(/\.0$/, "")}%`, "100%");
        }
        if (bool(inp, "showHotspot") && hotspots.length) drawHotspots(env, hotspots, n - 1 - period, n - 1 + HS_EXTEND, hotAlpha);
      },
    };

    // Hotspots: heaviest levels of the latest column (unspread volume), kept 1.5 ATR apart.
    const hotspots: { lo: number; hi: number; buy: number; sell: number }[] = [];
    const lc = lastCol as Column | null;
    const ld = lastDisp as Float64Array | null;
    if (bool(inp, "showHotspot") && lc && ld && lastBuy && lastSell) {
      const ranked = Array.from(ld.keys()).sort((a, z) => ld[z] - ld[a]);
      const minGap = HS_ATR_MULT * (atr14[n - 1] || 0);
      for (const ci of ranked) {
        if (hotspots.length >= num(inp, "topN")) break;
        if (ld[ci] <= 0) break;
        const ll = lc.lo + lc.step * ci;
        const up = ll + lc.step;
        if (hotspots.some((h) => Math.max(ll, h.lo) - Math.min(up, h.hi) < minGap)) continue;
        hotspots.push({ lo: ll, hi: up, buy: Math.max(0, (lastBuy as Float64Array)[ci]), sell: Math.max(0, (lastSell as Float64Array)[ci]) });
      }
    }
      return out;
    };
    // Many columns to build (first load, new settings): do it in the background thread.
    if (missing.length > 120 && cvdWorkerConfig.enabled) {
      const job = buildInWorker(missing, P, A, E);
      if (job)
        return job.then((built) => {
          built.forEach((col, j) => store(missing[j], col));
          return finishWith();
        });
    }
    for (const bi of missing) store(bi, buildColumn(bi, P, A, E));
    return finishWith();
  },
};

function drawHotspots(env: Parameters<NonNullable<NonNullable<Output["draw"]>["above"]>>[0], spots: { lo: number; hi: number; buy: number; sell: number }[], leftBar: number, rightBar: number, hotAlpha: number): void {
  const { ctx, ts } = env;
  const x0 = ts.indexToX(leftBar);
  const x1 = ts.indexToX(rightBar);
  const a = 1 - hotAlpha / 100;
  ctx.save();
  ctx.font = `11px ${env.font}`;
  for (const h of spots) {
    const tot = h.buy + h.sell;
    if (tot <= 0) continue;
    const yT = env.y(h.hi);
    const yB = env.y(h.lo);
    const yM = (yT + yB) / 2;
    const buyPct = Math.round((h.buy / tot) * 100);
    ctx.fillStyle = alpha(tc(HS_BUY), a);
    ctx.fillRect(x0, yT, (h.buy / tot) * (x1 - x0), yM - yT);
    ctx.fillStyle = alpha(tc(HS_SELL), a);
    ctx.fillRect(x0, yM, (h.sell / tot) * (x1 - x0), yB - yM);
    ctx.strokeStyle = "rgba(255,255,255,0.3)";
    ctx.lineWidth = 1;
    ctx.strokeRect(x0, yT, x1 - x0, yB - yT);
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = "rgba(255,255,255,0.45)";
    ctx.beginPath();
    ctx.moveTo(x0, yM);
    ctx.lineTo(x1, yM);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillText(`${buyPct}% B  /  ${100 - buyPct}% S`, Math.min(x1, env.width) - 4, yM);
  }
  ctx.restore();
}
