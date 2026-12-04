/**
 * Ports of community Pine Script indicators (listed under Moving averages,
 * Trend and Momentum in the Indicators dialog). Each follows its original
 * script line by line, including Pine's na / nz() behaviour, so values match
 * TradingView. Alert conditions are not ported (there is no alert system yet).
 *
 * Licenses of the originals (kept with each port below):
 * - AlphaTrend, Optimized Trend Tracker: © KivancOzbilgic, MPL 2.0
 * - Nadaraya-Watson Rational Quadratic Kernel: © jdehorty, MPL 2.0
 * - Madrid Moving Average Ribbon: © Madrid, MPL 2.0
 * - Range Filter (port of "Range Filter - B&S Signals", after DonovanWall's Range Filter): MPL 2.0
 * - ALMA Ribbon (port of "ALMA Bands"): MPL 2.0
 * - Ultimate RSI: © LuxAlgo, CC BY-NC-SA 4.0 (non-commercial)
 * - VVI (port of "Volumatic Variable Index Dynamic Average"): © BigBeluga, CC BY-NC-SA 4.0 (non-commercial)
 */
import * as ta from "../ta";
import type { ComputeContext, IndicatorDef, Label, Line } from "../types";
import { alpha, bool, num, sourceOf, srcInput, str } from "../util";

const MA = "Moving averages";
const TREND = "Trend";
const MOMENTUM = "Momentum / oscillators";
const FG = "#D1D4DC"; // chart.fg_color on the dark theme
const CLEAR = "rgba(0, 0, 0, 0)";
// Pine's built-in colors
const PINE = { green: "#4CAF50", red: "#FF5252", silver: "#B2B5BE", maroon: "#880E4F", white: "#FFFFFF" };

// ------------------------------------------------------------------ helpers

type Bools = Uint8Array;
const gt = (a: number, b: number) => a > b; // false when either is NaN, like Pine
const at = (s: ArrayLike<number>, i: number) => (i >= 0 ? s[i] : NaN);

/** ta.crossover(a, b) per bar. */
function crossover(a: ArrayLike<number>, b: ArrayLike<number>): Bools {
  const out = new Uint8Array(a.length);
  for (let i = 1; i < a.length; i++) out[i] = a[i] > b[i] && a[i - 1] <= b[i - 1] ? 1 : 0;
  return out;
}

function crossunder(a: ArrayLike<number>, b: ArrayLike<number>): Bools {
  const out = new Uint8Array(a.length);
  for (let i = 1; i < a.length; i++) out[i] = a[i] < b[i] && a[i - 1] >= b[i - 1] ? 1 : 0;
  return out;
}

/** ta.barssince(cond): bars since cond was last true (NaN if never). */
function barssince(cond: ArrayLike<number>): Float64Array {
  const out = ta.na(cond.length);
  let last = -1;
  for (let i = 0; i < cond.length; i++) {
    if (cond[i]) last = i;
    if (last >= 0) out[i] = i - last;
  }
  return out;
}

/** cond[k] as its own series. */
function shiftBools(cond: Bools, k: number): Bools {
  const out = new Uint8Array(cond.length);
  for (let i = k; i < cond.length; i++) out[i] = cond[i - k];
  return out;
}

/** ta.tr (handle_na = false): na on the first bar. */
function trNa(ctx: ComputeContext): Float64Array {
  const tr = ta.trueRange(ctx.source("high"), ctx.source("low"), ctx.source("close"));
  if (tr.length) tr[0] = NaN;
  return tr;
}

/** ta.mfi(src, len), Pine v5 definition (uses chart volume). */
function mfi(src: Float64Array, vol: Float64Array, len: number): Float64Array {
  const n = src.length;
  const up = new Float64Array(n);
  const dn = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const ch = i > 0 ? src[i] - src[i - 1] : NaN;
    up[i] = vol[i] * (ch <= 0 ? 0 : src[i]);
    dn[i] = vol[i] * (ch >= 0 ? 0 : src[i]);
  }
  const u = ta.sum(up, len);
  const d = ta.sum(dn, len);
  const out = ta.na(n);
  for (let i = 0; i < n; i++) out[i] = 100 - 100 / (1 + u[i] / d[i]);
  return out;
}

/** Pine format.volume: 1234 -> "1.234K". */
function fmtVolume(v: number): string {
  if (v !== v) return "NaN";
  const a = Math.abs(v);
  const [d, suf] = a >= 1e9 ? [1e9, "B"] : a >= 1e6 ? [1e6, "M"] : a >= 1e3 ? [1e3, "K"] : [1, ""];
  return `${Number((v / d).toFixed(3))}${suf}`;
}

const fmtPercent = (v: number) => (v === v && isFinite(v) ? `${v.toFixed(2)}%` : "0%");

/** Ultimate RSI's ma(): EMA / SMA / RMA / TMA (SMA of SMA). */
function ursiMa(x: Float64Array, len: number, type: string): Float64Array {
  switch (type) {
    case "EMA":
      return ta.ema(x, len);
    case "SMA":
      return ta.sma(x, len);
    case "TMA":
      return ta.sma(ta.sma(x, len), len);
    default:
      return ta.rma(x, len);
  }
}

// ------------------------------------------------------------------ the ports

export const COMMUNITY: IndicatorDef[] = [
  // AlphaTrend — © KivancOzbilgic, MPL 2.0
  {
    id: "alphatrend",
    name: "AlphaTrend",
    short: "AT",
    category: TREND,
    placement: "overlay",
    format: "price",
    inputs: [
      { id: "coeff", label: "Multiplier", type: "float", default: 1, step: 0.1 },
      { id: "period", label: "Common Period", type: "int", default: 14, min: 1, max: 5000 },
      srcInput(),
      { id: "signals", label: "Show Signals?", type: "bool", default: true },
      { id: "novolume", label: "Change calculation (no volume data)?", type: "bool", default: false },
    ],
    plots: [
      { id: "at", label: "AlphaTrend", color: "#0022FC", width: 3 },
      { id: "at2", label: "AlphaTrend [2]", color: "#FC0400", width: 3 },
    ],
    fills: [{ a: "at", b: "at2", color: "#00E60F" }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const ap = num(inp, "period");
      const coeff = num(inp, "coeff");
      const src = sourceOf(ctx, inp);
      const high = ctx.source("high");
      const low = ctx.source("low");
      const atr = ta.sma(trNa(ctx), ap);
      const momentum = bool(inp, "novolume") ? ta.rsi(src, ap) : mfi(ctx.source("hlc3"), ctx.bars.volume.subarray(0, n) as Float64Array, ap);
      const trend = ta.na(n);
      for (let i = 0; i < n; i++) {
        const upT = low[i] - atr[i] * coeff;
        const downT = high[i] + atr[i] * coeff;
        const prev = i > 0 && trend[i - 1] === trend[i - 1] ? trend[i - 1] : 0; // nz(AlphaTrend[1])
        trend[i] = momentum[i] >= 50 ? (upT < prev ? prev : upT) : downT > prev ? prev : downT;
      }
      const at2 = ta.shift(trend, 2);
      const fill: (string | null)[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const green = gt(trend[i], at2[i]) ? true : trend[i] < at2[i] ? false : gt(at(trend, i - 1), at(trend, i - 3));
        fill[i] = green ? "#00E60F" : "#80000B";
      }
      const labels: Label[] = [];
      if (bool(inp, "signals")) {
        const buy = crossover(trend, at2);
        const sell = crossunder(trend, at2);
        const K1 = barssince(buy);
        const K2 = barssince(sell);
        const O1 = barssince(shiftBools(buy, 1));
        const O2 = barssince(shiftBools(sell, 1));
        for (let i = 0; i < n; i++) {
          if (buy[i] && O1[i] > K2[i]) labels.push({ i, price: at2[i] * 0.9999, text: "BUY", color: "#0022FC", position: "below", fontSize: 10 });
          if (sell[i] && O2[i] > K1[i]) labels.push({ i, price: at2[i] * 1.0001, text: "SELL", color: "#800000", position: "above", fontSize: 10 });
        }
      }
      return { plots: { at: trend, at2 }, fillColors: { 0: fill }, labels };
    },
  },

  // ALMA Bands — MPL 2.0
  {
    id: "alma-bands",
    name: "ALMA Ribbon",
    short: "ALMA Ribbon",
    category: MA,
    placement: "overlay",
    format: "price",
    inputs: [
      { id: "len1", label: "ALMA 1 Length", type: "int", default: 20, min: 1, max: 5000, group: "ALMA 1 Settings", tooltip: "Period for the first ALMA line" },
      { id: "off1", label: "ALMA 1 Offset", type: "float", default: 0.85, min: 0, max: 1, step: 0.01, group: "ALMA 1 Settings", tooltip: "Phase/offset for ALMA 1 (0 = SMA-like, 1 = EMA-like)" },
      { id: "sig1", label: "ALMA 1 Sigma", type: "float", default: 6, min: 0.1, step: 0.1, group: "ALMA 1 Settings", tooltip: "Smoothness factor for ALMA 1" },
      { id: "len2", label: "ALMA 2 Length", type: "int", default: 20, min: 1, max: 5000, group: "ALMA 2 Settings", tooltip: "Period for the second ALMA line" },
      { id: "off2", label: "ALMA 2 Offset", type: "float", default: 0.77, min: 0, max: 1, step: 0.01, group: "ALMA 2 Settings", tooltip: "Phase/offset for ALMA 2 (0 = SMA-like, 1 = EMA-like)" },
      { id: "sig2", label: "ALMA 2 Sigma", type: "float", default: 6, min: 0.1, step: 0.1, group: "ALMA 2 Settings", tooltip: "Smoothness factor for ALMA 2" },
      { id: "show1", label: "Show ALMA 1", type: "bool", default: true, group: "Display Settings" },
      { id: "show2", label: "Show ALMA 2", type: "bool", default: true, group: "Display Settings" },
      { id: "showFill", label: "Show Fill Between ALMAs", type: "bool", default: true, group: "Display Settings" },
      { id: "fillTransp", label: "Fill Transparency", type: "int", default: 80, min: 0, max: 100, group: "Display Settings" },
      { ...srcInput(), label: "ALMA Source", group: "Source Settings", tooltip: "Price source for ALMA calculations" },
    ],
    plots: [
      { id: "a1", label: "ALMA 1", color: "#00FFFF", width: 2 },
      { id: "a2", label: "ALMA 2", color: "#00FFFF", width: 2 },
    ],
    fills: [{ a: "a1", b: "a2", color: alpha("#00FFFF", 0.2) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const a1 = ta.alma(src, num(inp, "len1"), num(inp, "off1"), num(inp, "sig1"));
      const a2 = ta.alma(src, num(inp, "len2"), num(inp, "off2"), num(inp, "sig2"));
      const op = 1 - num(inp, "fillTransp") / 100;
      const fill = Array.from(a1, (v, i) => (bool(inp, "showFill") ? alpha(v > a2[i] ? "#00FFFF" : "#FF0000", op) : null));
      // Pine: plot(show ? alma : na) — the fill still uses both plots, so it disappears with either line.
      const p1 = bool(inp, "show1") ? a1 : ta.na(ctx.n);
      const p2 = bool(inp, "show2") ? a2 : ta.na(ctx.n);
      return { plots: { a1: p1, a2: p2 }, fillColors: { 0: fill } };
    },
  },

  // Nadaraya-Watson: Rational Quadratic Kernel (Non-Repainting) — © jdehorty, MPL 2.0
  {
    id: "nw-rq-kernel",
    name: "Nadaraya-Watson: Rational Quadratic Kernel",
    short: "NW RQK",
    category: MA,
    placement: "overlay",
    format: "price",
    inputs: [
      { ...srcInput(), label: "Source" },
      {
        id: "h",
        label: "Lookback Window",
        type: "float",
        default: 8,
        min: 3,
        step: 1,
        tooltip: "The number of bars used for the estimation. This is a sliding value that represents the most recent historical bars. Recommended range: 3-50",
      },
      {
        id: "r",
        label: "Relative Weighting",
        type: "float",
        default: 8,
        step: 0.25,
        tooltip:
          "Relative weighting of time frames. As this value approaches zero, the longer time frames will exert more influence on the estimation. As this value approaches infinity, the behavior of the Rational Quadratic Kernel will become identical to the Gaussian kernel. Recommended range: 0.25-25",
      },
      {
        id: "x0",
        label: "Start Regression at Bar",
        type: "int",
        default: 25,
        min: 0,
        max: 500,
        tooltip: "Bar index on which to start regression. The first bars of a chart are often highly volatile, and omission of these initial bars often leads to a better overall fit. Recommended range: 5-25",
      },
      { id: "smooth", label: "Smooth Colors", type: "bool", default: false, group: "Colors", tooltip: "Uses a crossover based mechanism to determine colors. This often results in less color transitions overall." },
      { id: "lag", label: "Lag", type: "int", default: 2, min: 0, max: 100, group: "Colors", tooltip: "Lag for crossover detection. Lower values result in earlier crossovers. Recommended range: 1-2" },
      { id: "bull", label: "Bullish Color", type: "color", default: "#3AFF17", group: "Colors" },
      { id: "bear", label: "Bearish Color", type: "color", default: "#FD1707", group: "Colors" },
    ],
    plots: [{ id: "yhat", label: "Rational Quadratic Kernel Estimate", color: "#3AFF17", width: 2 }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const src = sourceOf(ctx, inp);
      const r = num(inp, "r");
      const x0 = num(inp, "x0");
      // size = array.size(array.from(src)) = 1, so the loop runs i = 0 .. 1 + x_0.
      const last = 1 + x0;
      const kernel = (h: number) => {
        const w = new Float64Array(last + 1);
        for (let k = 0; k <= last; k++) w[k] = Math.pow(1 + (k * k) / (h * h * 2 * r), -r);
        const out = ta.na(n);
        for (let i = last; i < n; i++) {
          let cur = 0;
          let cum = 0;
          for (let k = 0; k <= last; k++) {
            cur += src[i - k] * w[k];
            cum += w[k];
          }
          out[i] = cur / cum; // NaN if any src in the window is na, as in Pine
        }
        return out;
      };
      const y1 = kernel(num(inp, "h"));
      const y2 = kernel(num(inp, "h") - num(inp, "lag"));
      const bull = str(inp, "bull");
      const bear = str(inp, "bear");
      const smooth = bool(inp, "smooth");
      const colors = Array.from(y1, (v, i) => ((smooth ? y2[i] > v : at(y1, i - 1) < v) ? bull : bear));
      return { plots: { yhat: y1 }, colors: { yhat: colors } };
    },
  },

  // Madrid Moving Average Ribbon — © Madrid, MPL 2.0
  (() => {
    const LENS = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90];
    const id = (l: number) => `ma${String(l).padStart(2, "0")}`;
    const def: IndicatorDef = {
      id: "madrid-ribbon",
      name: "Madrid Moving Average Ribbon",
      short: "Madrid Ribbon",
      category: MA,
      placement: "overlay",
      // 18 lines weave through price: under the candles so they stay readable.
      order: "below",
      format: "price",
      inputs: [{ id: "exp", label: "Expnential MA", type: "bool", default: true }, { id: "lenScale", label: "Length scale %", type: "int", default: 100, min: 10, max: 1000, step: 5, tooltip: "All the built-in lengths times this percentage. 100 = the standard lengths." }],
      enh: { lengths: ["lenScale"], scale: { input: "lenScale", shortest: 5 } },
      plots: LENS.map((l) => ({ id: id(l), label: `MMA${String(l).padStart(2, "0")}`, color: "#808080", width: l === 5 || l === 90 ? 3 : 1 })),
      compute: (ctx, inp) => {
        const src = ctx.source("close");
        const k = num(inp, "lenScale") / 100;
        const ma = (l0: number) => {
          const l = Math.max(1, Math.round(l0 * k));
          return bool(inp, "exp") ? ta.ema(src, l) : ta.sma(src, l);
        };
        const ref = ma(100);
        const plots: Record<string, Float64Array> = {};
        const colors: Record<string, (string | null)[]> = {};
        for (const l of LENS) {
          const m = ma(l);
          plots[id(l)] = m;
          colors[id(l)] = Array.from(m, (v, i) => {
            const d = i > 0 ? v - m[i - 1] : NaN; // change(_ma)
            const r = ref[i];
            if (d >= 0 && v > r) return "#00FF00"; // LIME
            if (d < 0 && v > r) return "#800000"; // MAROON
            if (d <= 0 && v < r) return "#FF0000"; // RUBI
            if (d >= 0 && v < r) return "#008000"; // GREEN
            return "#808080"; // GRAY
          });
        }
        return { plots, colors };
      },
    };
    return def;
  })(),

  // Optimized Trend Tracker — © KivancOzbilgic (created by Anıl Özekşi), MPL 2.0
  {
    id: "ott",
    name: "Optimized Trend Tracker",
    short: "OTT",
    category: TREND,
    placement: "overlay",
    format: "price",
    inputs: [
      { ...srcInput(), label: "Source" },
      { id: "length", label: "OTT Period", type: "int", default: 2, min: 1, max: 5000 },
      { id: "percent", label: "OTT Percent", type: "float", default: 1.4, step: 0.1, min: 0 },
      { id: "showsupport", label: "Show Support Line?", type: "bool", default: true },
      { id: "signalsk", label: "Show Support Line Crossing Signals?", type: "bool", default: true },
      { id: "signalsc", label: "Show Price/OTT Crossing Signals?", type: "bool", default: false },
      { id: "highlight", label: "Show OTT Color Changes?", type: "bool", default: false },
      { id: "signalsr", label: "Show OTT Color Change Signals?", type: "bool", default: false },
      { id: "highlighting", label: "Highlighter On/Off ?", type: "bool", default: true },
      { id: "mav", label: "Moving Average Type", type: "select", default: "VAR", options: ["SMA", "EMA", "WMA", "TMA", "VAR", "WWMA", "ZLEMA", "TSF"] },
    ],
    plots: [
      { id: "support", label: "Support Line", color: "#0585E1", width: 2 },
      { id: "ott", label: "OTT", color: "#B800D9", width: 2 },
      { id: "mplot", label: "ohlc4", color: "#787B86", display: "none" },
    ],
    fills: [{ a: "mplot", b: "ott", color: alpha(PINE.green, 0.2) }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const src = sourceOf(ctx, inp);
      const len = num(inp, "length");
      const percent = num(inp, "percent");
      const mav = str(inp, "mav");
      let MAvg: Float64Array;
      if (mav === "VAR") {
        // Var_Func: CMO(9)-adaptive EMA, starting from nz() = 0.
        const valpha = 2 / (len + 1);
        const vud1 = new Float64Array(n);
        const vdd1 = new Float64Array(n);
        for (let i = 1; i < n; i++) {
          vud1[i] = src[i] > src[i - 1] ? src[i] - src[i - 1] : 0;
          vdd1[i] = src[i] < src[i - 1] ? src[i - 1] - src[i] : 0;
        }
        const vUD = ta.sum(vud1, 9);
        const vDD = ta.sum(vdd1, 9);
        MAvg = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          let cmo = (vUD[i] - vDD[i]) / (vUD[i] + vDD[i]);
          if (cmo !== cmo) cmo = 0; // nz()
          const a = valpha * Math.abs(cmo);
          const head = a * src[i];
          MAvg[i] = (head === head ? head : 0) + (1 - a) * (i > 0 ? MAvg[i - 1] : 0);
        }
      } else if (mav === "WWMA") {
        MAvg = new Float64Array(n);
        for (let i = 0; i < n; i++) MAvg[i] = (1 / len) * src[i] + (1 - 1 / len) * (i > 0 ? MAvg[i - 1] : 0);
      } else if (mav === "ZLEMA") {
        const lag = len / 2 === Math.round(len / 2) ? len / 2 : (len - 1) / 2;
        const data = ta.na(n);
        for (let i = lag; i < n; i++) data[i] = src[i] + (src[i] - src[i - lag]);
        MAvg = ta.ema(data, len);
      } else if (mav === "TSF") {
        const lrc = ta.linreg(src, len, 0);
        const lrc1 = ta.linreg(src, len, 1);
        MAvg = ta.na(n);
        for (let i = 0; i < n; i++) MAvg[i] = lrc[i] + (lrc[i] - lrc1[i]);
      } else if (mav === "TMA") {
        MAvg = ta.sma(ta.sma(src, Math.ceil(len / 2)), Math.floor(len / 2) + 1);
      } else if (mav === "EMA") MAvg = ta.ema(src, len);
      else if (mav === "WMA") MAvg = ta.wma(src, len);
      else MAvg = ta.sma(src, len);

      const OTT = ta.na(n);
      let longPrevFinal = NaN;
      let shortPrevFinal = NaN;
      let dirPrev = NaN;
      for (let i = 0; i < n; i++) {
        const m = MAvg[i];
        const fark = m * percent * 0.01;
        let longStop = m - fark;
        const longStopPrev = longPrevFinal === longPrevFinal ? longPrevFinal : longStop; // nz(longStop[1], longStop)
        longStop = m > longStopPrev ? Math.max(longStop, longStopPrev) : longStop;
        let shortStop = m + fark;
        const shortStopPrev = shortPrevFinal === shortPrevFinal ? shortPrevFinal : shortStop;
        shortStop = m < shortStopPrev ? Math.min(shortStop, shortStopPrev) : shortStop;
        let dir = dirPrev === dirPrev ? dirPrev : 1; // dir := nz(dir[1], dir)
        dir = dir === -1 && m > shortStopPrev ? 1 : dir === 1 && m < longStopPrev ? -1 : dir;
        const MT = dir === 1 ? longStop : shortStop;
        OTT[i] = m > MT ? (MT * (200 + percent)) / 200 : (MT * (200 - percent)) / 200;
        longPrevFinal = longStop;
        shortPrevFinal = shortStop;
        dirPrev = dir;
      }
      const ott2 = ta.shift(OTT, 2);
      const ott3 = ta.shift(OTT, 3);
      const ottPlot = Float64Array.from(ott2, (v) => (v === v ? v : 0)); // nz(OTT[2])
      const highlight = bool(inp, "highlight");
      const ottColors = Array.from(ott2, (v, i) => (highlight ? (v > ott3[i] ? PINE.green : PINE.red) : "#B800D9"));
      const hl = bool(inp, "highlighting");
      const fill = Array.from(MAvg, (m, i) => (!hl ? null : m > OTT[i] ? alpha(PINE.green, 0.2) : m < OTT[i] ? alpha(PINE.red, 0.2) : null));

      const labels: Label[] = [];
      const signals = (buy: Bools, sell: Bools) => {
        for (let i = 0; i < n; i++) {
          if (buy[i]) labels.push({ i, price: OTT[i] * 0.995, text: "Buy", color: PINE.green, position: "below", fontSize: 10 });
          if (sell[i]) labels.push({ i, price: OTT[i] * 1.005, text: "Sell", color: PINE.red, position: "above", fontSize: 10 });
        }
      };
      if (bool(inp, "signalsk")) signals(crossover(MAvg, ott2), crossunder(MAvg, ott2));
      if (bool(inp, "signalsc")) signals(crossover(src, ott2), crossunder(src, ott2));
      if (bool(inp, "signalsr")) signals(crossover(ott2, ott3), crossunder(ott2, ott3));

      return {
        plots: { support: bool(inp, "showsupport") ? MAvg : ta.na(n), ott: ottPlot, mplot: ctx.source("ohlc4") },
        colors: { ott: ottColors },
        fillColors: { 0: fill },
        labels,
      };
    },
  },

  // Ultimate RSI [LuxAlgo] — © LuxAlgo, CC BY-NC-SA 4.0
  {
    id: "ultimate-rsi",
    name: "Ultimate RSI",
    short: "Ultimate RSI",
    category: MOMENTUM,
    placement: "pane",
    format: 2,
    inputs: [
      { id: "length", label: "Length", type: "int", default: 14, min: 2, max: 5000 },
      { id: "type1", label: "Method", type: "select", default: "RMA", options: ["EMA", "SMA", "RMA", "TMA"] },
      { ...srcInput(), label: "Source" },
      { id: "arsiCss", label: "Color", type: "color", default: PINE.silver },
      { id: "auto", label: "Auto", type: "bool", default: true },
      { id: "smooth", label: "Length", type: "int", default: 14, min: 1, max: 5000, group: "Signal Line" },
      { id: "type2", label: "Method", type: "select", default: "EMA", options: ["EMA", "SMA", "RMA", "TMA"], group: "Signal Line" },
      { id: "signalCss", label: "Color", type: "color", default: "#ff5d00", group: "Signal Line" },
      { id: "ob", label: "Overbought", type: "float", default: 80, step: 1, group: "OB/OS Style" },
      { id: "obCss", label: "Overbought color", type: "color", default: "#089981", group: "OB/OS Style" },
      { id: "obArea", label: "Overbought area (80% transparent)", type: "color", default: "#089981", group: "OB/OS Style" },
      { id: "os", label: "Oversold", type: "float", default: 20, step: 1, group: "OB/OS Style" },
      { id: "osCss", label: "Oversold color", type: "color", default: "#f23645", group: "OB/OS Style" },
      { id: "osArea", label: "Oversold area (80% transparent)", type: "color", default: "#f23645", group: "OB/OS Style" },
    ],
    plots: [
      { id: "arsi", label: "Ultimate RSI", color: FG },
      { id: "signal", label: "Signal Line", color: "#ff5d00" },
      { id: "up", label: "Overbought", color: CLEAR, display: "none" },
      { id: "avg", label: "Midline", color: CLEAR, display: "none" },
      { id: "dn", label: "Oversold", color: CLEAR, display: "none" },
    ],
    hlines: [
      { id: "obl", label: "Overbought", value: 80, color: "#787B86", dashed: true },
      { id: "mid", label: "Midline", value: 50, color: "#787B86", dashed: true },
      { id: "osl", label: "Oversold", value: 20, color: "#787B86", dashed: true },
    ],
    fills: [
      { a: "arsi", b: "up", color: alpha("#089981", 0.2) },
      { a: "dn", b: "arsi", color: alpha("#f23645", 0.2) },
      { a: "arsi", b: "avg", color: alpha("#089981", 0.2), gradient: true },
      { a: "avg", b: "arsi", color: alpha("#f23645", 0.2), gradient: true },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const len = num(inp, "length");
      const src = sourceOf(ctx, inp);
      const upper = ta.highest(src, len);
      const lower = ta.lowest(src, len);
      const diff = ta.na(n);
      for (let i = 1; i < n; i++) {
        const r = upper[i] - lower[i];
        diff[i] = upper[i] > upper[i - 1] ? r : lower[i] < lower[i - 1] ? -r : src[i] - src[i - 1];
      }
      const absDiff = Float64Array.from(diff, Math.abs);
      const num1 = ursiMa(diff, len, str(inp, "type1"));
      const den = ursiMa(absDiff, len, str(inp, "type1"));
      const arsi = ta.na(n);
      for (let i = 0; i < n; i++) arsi[i] = (num1[i] / den[i]) * 50 + 50;
      const signal = ursiMa(arsi, num(inp, "smooth"), str(inp, "type2"));
      const ob = num(inp, "ob");
      const os = num(inp, "os");
      const obArea = alpha(str(inp, "obArea"), 0.2);
      const osArea = alpha(str(inp, "osArea"), 0.2);
      const base = bool(inp, "auto") ? FG : str(inp, "arsiCss");
      const colors = Array.from(arsi, (v) => (v > ob ? str(inp, "obCss") : v < os ? str(inp, "osCss") : base));
      const sigColors = new Array(n).fill(str(inp, "signalCss"));
      return {
        plots: { arsi, signal, up: new Float64Array(n).fill(ob), avg: new Float64Array(n).fill(50), dn: new Float64Array(n).fill(os) },
        colors: { arsi: colors, signal: sigColors },
        fillColors: { 0: Array.from(arsi, (v) => (v > ob ? obArea : null)), 1: Array.from(arsi, (v) => (v < os ? osArea : null)) },
        fillGradients: {
          2: { top: ob, bottom: 50, topColor: obArea, bottomColor: CLEAR },
          3: { top: 50, bottom: os, topColor: CLEAR, bottomColor: osArea },
        },
        hlineValues: { obl: ob, mid: 50, osl: os },
      };
    },
  },

  // Range Filter - B&S Signals (after DonovanWall's Range Filter) — MPL 2.0
  {
    id: "range-filter-bs",
    name: "Range Filter",
    short: "Range Filter",
    category: TREND,
    placement: "overlay",
    format: "price",
    inputs: [
      { ...srcInput(), label: "Swing Source" },
      { id: "period", label: "Swing Period", type: "int", default: 20, min: 1, max: 5000 },
      { id: "mult", label: "Swing Multiplier", type: "float", default: 3.5, min: 0.0000001, step: 0.1 },
      { id: "barcolor", label: "Bar Colors On/Off", type: "bool", default: false },
    ],
    plots: [
      { id: "filt", label: "Filter", color: alpha("#05ff9b", 0.33), width: 3 },
      { id: "hband", label: "High Band", color: CLEAR, display: "none" },
      { id: "lband", label: "Low Band", color: CLEAR, display: "none" },
    ],
    fills: [
      { a: "hband", b: "filt", color: alpha("#00b36b", 0.08) },
      { a: "lband", b: "filt", color: alpha("#b8005d", 0.08) },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const x = sourceOf(ctx, inp);
      const per = num(inp, "period");
      const absCh = ta.na(n);
      for (let i = 1; i < n; i++) absCh[i] = Math.abs(x[i] - x[i - 1]);
      const r = ta.scale(ta.ema(ta.ema(absCh, per), per * 2 - 1), num(inp, "mult"));
      const filt = ta.na(n);
      const hband = ta.na(n);
      const lband = ta.na(n);
      let rf0 = n ? x[0] : NaN; // var rfilt = array.new_float(2, x)
      for (let i = 0; i < n; i++) {
        const prev = rf0;
        if (x[i] - r[i] > prev) rf0 = x[i] - r[i];
        if (x[i] + r[i] < prev) rf0 = x[i] + r[i];
        filt[i] = rf0;
        hband[i] = rf0 + r[i];
        lband[i] = rf0 - r[i];
      }
      const colors: (string | null)[] = new Array(n);
      const barColors: (string | null)[] | undefined = bool(inp, "barcolor") ? new Array(n).fill(null) : undefined;
      const labels: Label[] = [];
      let fdir = 0;
      let condPrev = NaN;
      for (let i = 0; i < n; i++) {
        fdir = filt[i] > at(filt, i - 1) ? 1 : filt[i] < at(filt, i - 1) ? -1 : fdir;
        const upward = fdir === 1;
        const downward = fdir === -1;
        const x1 = at(x, i - 1);
        const longCond = (x[i] > filt[i] && x[i] > x1 && upward) || (x[i] > filt[i] && x[i] < x1 && upward);
        const shortCond = (x[i] < filt[i] && x[i] < x1 && downward) || (x[i] < filt[i] && x[i] > x1 && downward);
        const cond = longCond ? 1 : shortCond ? -1 : condPrev;
        if (longCond && condPrev === -1) labels.push({ i, price: ctx.bars.low[i], text: "BUY", color: PINE.green, position: "below", fontSize: 12 });
        if (shortCond && condPrev === 1) labels.push({ i, price: ctx.bars.high[i], text: "SELL", color: PINE.red, position: "above", fontSize: 12 });
        condPrev = cond;
        colors[i] = alpha(upward ? "#05ff9b" : downward ? "#ff0583" : "#cccccc", 0.33);
        if (barColors) {
          barColors[i] =
            upward && x[i] > filt[i] ? (x[i] > x1 ? "#05ff9b" : "#00b36b") : downward && x[i] < filt[i] ? (x[i] < x1 ? "#ff0583" : "#b8005d") : "#cccccc";
        }
      }
      return { plots: { filt, hband, lband }, colors: { filt: colors }, barColors, labels };
    },
  },

  // Volumatic Variable Index Dynamic Average [BigBeluga] — © BigBeluga, CC BY-NC-SA 4.0
  {
    id: "volumatic-vidya",
    name: "VVI",
    short: "VVI",
    category: TREND,
    placement: "overlay",
    format: "price",
    inputs: [
      { id: "length", label: "VIDYA Length", type: "int", default: 10, min: 1, max: 5000 },
      { id: "momentum", label: "VIDYA Momentum", type: "int", default: 20, min: 1, max: 5000 },
      { id: "distance", label: "Distance factor for upper/lower bands", type: "float", default: 2, step: 0.1 },
      { ...srcInput(), label: "Source" },
      { id: "up", label: "+", type: "color", default: "#17dfad", group: "Color" },
      { id: "down", label: "-", type: "color", default: "#dd326b", group: "Color" },
      { id: "shadow", label: "Shadow", type: "bool", default: true, group: "Color" },
    ],
    plots: [
      { id: "vidya", label: "VIDYA", color: "#17dfad", width: 2 },
      { id: "hl2", label: "hl2", color: CLEAR, display: "none" },
    ],
    fills: [{ a: "vidya", b: "hl2", color: alpha("#17dfad", 0.2), gradient: true }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const src = sourceOf(ctx, inp);
      const { open, close, high, low } = ctx.bars;
      const volume = ctx.bars.volume;
      const upColor = str(inp, "up");
      const downColor = str(inp, "down");
      const atr = ta.atr(ctx.source("high"), ctx.source("low"), ctx.source("close"), 200);

      // vidya_calc: CMO-adaptive average (from nz() = 0), then SMA 15.
      const mlen = num(inp, "momentum");
      const pos = ta.na(n);
      const neg = ta.na(n);
      for (let i = 0; i < n; i++) {
        const m = i > 0 ? src[i] - src[i - 1] : NaN;
        pos[i] = m >= 0 ? m : 0;
        neg[i] = m >= 0 ? 0 : -m; // -na = na on the first bar
      }
      const sp = ta.sum(pos, mlen);
      const sn = ta.sum(neg, mlen);
      const a = 2 / (num(inp, "length") + 1);
      const raw = ta.na(n);
      for (let i = 0; i < n; i++) {
        const cmo = Math.abs((100 * (sp[i] - sn[i])) / (sp[i] + sn[i]));
        const prev = i > 0 && raw[i - 1] === raw[i - 1] ? raw[i - 1] : 0;
        raw[i] = ((a * cmo) / 100) * src[i] + (1 - (a * cmo) / 100) * prev;
      }
      const vidya = ta.sma(raw, 15);
      const dist = num(inp, "distance");
      const upper = ta.na(n);
      const lower = ta.na(n);
      for (let i = 0; i < n; i++) {
        upper[i] = vidya[i] + atr[i] * dist;
        lower[i] = vidya[i] - atr[i] * dist;
      }
      const crossUpBand = crossover(src, upper);
      const crossDnBand = crossunder(src, lower);

      const trendUp = new Uint8Array(n);
      const smoothed = ta.na(n);
      let up = false;
      for (let i = 0; i < n; i++) {
        if (crossUpBand[i]) up = true;
        if (crossDnBand[i]) up = false;
        trendUp[i] = up ? 1 : 0;
        smoothed[i] = up ? lower[i] : upper[i];
        if (i > 0 && trendUp[i] !== trendUp[i - 1]) smoothed[i] = NaN; // ta.change(is_trend_up) -> na (line break)
      }

      // Liquidity lines from pivots (3/3): lows beyond the trend line in an uptrend, highs in a downtrend.
      const R = 3;
      const ph = new Uint8Array(n);
      const pl = new Uint8Array(n);
      for (const p of ta.pivots(ctx.source("high"), R, R, true)) ph[p.i + R] = 1;
      for (const p of ta.pivots(ctx.source("close"), R, R, false)) pl[p.i + R] = 1;
      interface LLine {
        x1: number;
        y: number;
        x2: number;
        color: string;
      }
      const allLines: LLine[] = [];
      const labels: Label[] = [];
      // array.new<line>(500) starts with 500 na entries; they never cross, so only the count matters.
      const lowsArr: (LLine | null)[] = new Array(500).fill(null);
      const highsArr: (LLine | null)[] = new Array(500).fill(null);
      let volumeValue = NaN;
      const sumVol = ta.sum(volume.subarray(0, n) as Float64Array, R * 2);
      const extend = (arr: (LLine | null)[], i: number, isCross: boolean) => {
        const size = arr.length;
        for (let k = 0; k < size; k++) {
          if (k >= arr.length) continue;
          const ln = arr[k];
          if (!ln) continue;
          const lvl = ln.y;
          const cross = isCross ? smoothed[i] < lvl && at(smoothed, i - 1) >= lvl : smoothed[i] > lvl && at(smoothed, i - 1) <= lvl;
          if (cross && i - ln.x1 < 50) {
            ln.x2 = i;
            arr.splice(k, 1);
            labels.push({ i: i - 1, price: at(smoothed, i - 1), text: fmtVolume(volumeValue), color: "rgba(0, 0, 0, 0.01)", textColor: FG, position: isCross ? "above" : "below", align: "left" });
            labels.push({ i: i - 1, price: at(smoothed, i - 1), text: "◉", color: "rgba(0, 0, 0, 0.01)", textColor: isCross ? downColor : upColor, position: "center", fontSize: 14 });
          }
        }
      };
      for (let i = 0; i < n; i++) {
        const j = i - R;
        if (pl[i] && j >= 0 && low[j] > smoothed[i]) {
          const ln = { x1: j, y: low[j], x2: j + 5, color: alpha(upColor, 0.5) };
          allLines.push(ln);
          lowsArr.push(ln);
          volumeValue = sumVol[i] / (R * 2);
        }
        if (ph[i] && j >= 0 && high[j] < smoothed[i]) {
          const ln = { x1: j, y: high[j], x2: j + 5, color: alpha(downColor, 0.5) };
          allLines.push(ln);
          highsArr.push(ln);
          volumeValue = -sumVol[i] / (R * 2);
        }
        if (n - 1 - i < 5000) {
          extend(highsArr, i, true);
          extend(lowsArr, i, false);
        }
      }

      // Up / down volume during the current trend.
      let upVol = NaN;
      let dnVol = NaN;
      let prevCu = 0;
      let prevCd = 0;
      const vidyaColors: (string | null)[] = new Array(n);
      const shadowColors: (string | null)[] = new Array(n);
      for (let i = 0; i < n; i++) {
        const prevUp = i > 0 ? trendUp[i - 1] : 0;
        const cu = !prevUp && trendUp[i] ? 1 : 0;
        const cd = !trendUp[i] && prevUp ? 1 : 0;
        const changed = i > 0 && (cu !== prevCu || cd !== prevCd);
        if (changed) {
          upVol = 0;
          dnVol = 0;
        } else {
          upVol += close[i] > open[i] ? volume[i] : 0;
          dnVol += close[i] < open[i] ? volume[i] : 0;
        }
        if (cu && i + 1 < n) labels.push({ i: i + 1, price: smoothed[i + 1], text: "▲", color: alpha(upColor, 0.5), textColor: FG, position: "below" });
        if (cd && i + 1 < n) labels.push({ i: i + 1, price: smoothed[i + 1], text: "▼", color: alpha(downColor, 0.5), textColor: FG, position: "above" });
        prevCu = cu;
        prevCd = cd;
        const c = trendUp[i] ? upColor : downColor;
        vidyaColors[i] = c;
        shadowColors[i] = bool(inp, "shadow") ? alpha(c, 0.2) : null;
      }
      if (n) {
        const i = n - 1;
        const c = trendUp[i] ? upColor : downColor;
        const avg = (upVol + dnVol) / 2;
        const text = `Buy: ${fmtVolume(upVol)}\n Sell: ${fmtVolume(dnVol)}\nDelta Volume: ${fmtPercent(((upVol - dnVol) / avg) * 100)}`;
        labels.push({ i, price: smoothed[i], text, color: alpha(c, 0.1), textColor: FG, position: trendUp[i] ? "below" : "above", align: "left" });
        labels.push({ i, price: smoothed[i], text: "✪", color: "rgba(0, 0, 0, 0.01)", textColor: c, position: "center", fontSize: 18 });
      }
      // max_lines_count / max_labels_count = 500: the oldest drawings are dropped.
      const lines: Line[] = allLines.slice(-500).map((l) => ({ i1: l.x1, p1: l.y, i2: l.x2, p2: l.y, color: l.color }));
      return {
        plots: { vidya: smoothed, hl2: ctx.source("hl2") },
        colors: { vidya: vidyaColors },
        fillGradients: { 0: { top: smoothed, bottom: ctx.source("hl2"), topColor: shadowColors, bottomColor: CLEAR } },
        lines,
        labels: labels.slice(-500),
      };
    },
  },
];
