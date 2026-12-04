import { bucketStart } from "../../time";
import * as ta from "../ta";
import type { IndicatorDef } from "../types";
import { C, alpha, bool, lenInput, num, sourceOf, srcInput, str } from "../util";

export const VOLATILITY: IndicatorDef[] = [
  {
    id: "atr",
    name: "Average True Range (ATR)",
    short: "ATR",
    category: "Volatility / bands",
    placement: "pane",
    format: "price",
    inputs: [lenInput(14), { id: "smoothing", label: "Smoothing", type: "select", default: "SMMA (RMA)", options: ta.MA_TYPES.filter((t) => t !== "VWMA") }],
    plots: [{ id: "atr", label: "ATR", color: C.red }],
    compute: (ctx, inp) => {
      const tr = ta.trueRange(ctx.source("high"), ctx.source("low"), ctx.source("close"));
      return { plots: { atr: ta.ma(str(inp, "smoothing"), tr, num(inp, "length")) } };
    },
  },
  {
    id: "bb",
    name: "Bollinger Bands (BB)",
    short: "BB",
    category: "Volatility / bands",
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20), { id: "maType", label: "Basis MA type", type: "select", default: "SMA", options: ta.MA_TYPES }, srcInput(), { id: "mult", label: "StdDev", type: "float", default: 2, step: 0.1, min: 0.001 }],
    plots: [
      { id: "basis", label: "Basis", color: C.orange },
      { id: "upper", label: "Upper", color: C.blue },
      { id: "lower", label: "Lower", color: C.blue },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.06) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const len = num(inp, "length");
      const basis = ta.ma(str(inp, "maType"), src, len, ctx.source("volume"));
      const dev = ta.scale(ta.stdev(src, len), num(inp, "mult"));
      return { plots: { basis, upper: ta.add(basis, dev), lower: ta.sub(basis, dev) } };
    },
  },
  {
    id: "kc",
    name: "Keltner Channels (KC)",
    short: "KC",
    category: "Volatility / bands",
    placement: "overlay",
    format: "price",
    inputs: [
      lenInput(20),
      { id: "mult", label: "Multiplier", type: "float", default: 2, step: 0.1, min: 0.01 },
      srcInput(),
      { id: "useEma", label: "Use exponential MA", type: "bool", default: true },
      { id: "bandsStyle", label: "Bands style", type: "select", default: "Average True Range", options: ["Average True Range", "True Range", "Range"] },
      lenInput(10, "ATR length", "atrLength"),
    ],
    plots: [
      { id: "upper", label: "Upper", color: C.blue },
      { id: "basis", label: "Basis", color: C.blue },
      { id: "lower", label: "Lower", color: C.blue },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.05) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const len = num(inp, "length");
      const basis = bool(inp, "useEma") ? ta.ema(src, len) : ta.sma(src, len);
      const h = ctx.source("high");
      const l = ctx.source("low");
      const c = ctx.source("close");
      const style = str(inp, "bandsStyle");
      let range: Float64Array;
      if (style === "True Range") range = ta.trueRange(h, l, c);
      else if (style === "Range") range = bool(inp, "useEma") ? ta.ema(ta.sub(h, l), len) : ta.sma(ta.sub(h, l), len);
      else range = ta.atr(h, l, c, num(inp, "atrLength"));
      const off = ta.scale(range, num(inp, "mult"));
      return { plots: { basis, upper: ta.add(basis, off), lower: ta.sub(basis, off) } };
    },
  },
  {
    id: "dc",
    name: "Donchian Channels (DC)",
    short: "DC",
    category: "Volatility / bands",
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20)],
    plots: [
      { id: "upper", label: "Upper", color: C.blue },
      { id: "basis", label: "Basis", color: C.orange },
      { id: "lower", label: "Lower", color: C.blue },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.05) }],
    compute: (ctx, inp) => {
      const len = num(inp, "length");
      const upper = ta.highest(ctx.source("high"), len);
      const lower = ta.lowest(ctx.source("low"), len);
      const basis = ta.scale(ta.add(upper, lower), 0.5);
      return { plots: { upper, basis, lower } };
    },
  },
];

// ------------------------------------------------------------------ batch 3

const V = "Volatility / bands";

const logReturns = (c: Float64Array) => Float64Array.from(c, (v, i) => (i > 0 ? Math.log(v / c[i - 1]) : NaN));

function bollinger(src: Float64Array, len: number, mult: number) {
  const basis = ta.sma(src, len);
  const d = ta.scale(ta.stdev(src, len), mult);
  return { basis, upper: ta.add(basis, d), lower: ta.sub(basis, d) };
}

/** Standard error of a least-squares fit over `len` bars. */
function stdError(src: Float64Array, len: number): Float64Array {
  const n = src.length;
  const out = ta.na(n);
  const line = ta.linreg(src, len, 0);
  const slope = ta.sub(line, ta.linreg(src, len, 1));
  for (let i = len - 1; i < n; i++) {
    if (line[i] !== line[i]) continue;
    let s = 0;
    for (let k = 0; k < len; k++) {
      const fit = line[i] - slope[i] * k;
      s += (src[i - k] - fit) ** 2;
    }
    out[i] = Math.sqrt(s / Math.max(1, len - 2));
  }
  return out;
}

const level = (id: string, label: string, value: number, dashed = true) => ({ id, label, value, color: C.gray, dashed });

VOLATILITY.push(
  {
    id: "bb-percent-b",
    name: "Bollinger Bands %B",
    short: "%B",
    category: V,
    placement: "pane",
    format: 3,
    inputs: [lenInput(20), srcInput(), { id: "mult", label: "StdDev", type: "float", default: 2, step: 0.1 }],
    plots: [{ id: "b", label: "%B", color: C.teal }],
    hlines: [level("u", "Upper", 1), level("m", "Middle", 0.5), level("l", "Lower", 0)],
    fills: [{ a: "u", b: "l", color: alpha(C.teal, 0.06) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const bb = bollinger(src, num(inp, "length"), num(inp, "mult"));
      return { plots: { b: Float64Array.from(src, (v, i) => (v - bb.lower[i]) / (bb.upper[i] - bb.lower[i])) } };
    },
  },
  {
    id: "bbw",
    name: "Bollinger BandWidth (BBW)",
    short: "BBW",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(20), srcInput(), { id: "mult", label: "StdDev", type: "float", default: 2, step: 0.1 }, lenInput(125, "Expansion / contraction lookback", "lookback")],
    plots: [
      { id: "bbw", label: "BBW", color: C.blue },
      { id: "hi", label: "Highest expansion", color: C.red },
      { id: "lo", label: "Lowest contraction", color: C.teal },
    ],
    compute: (ctx, inp) => {
      const bb = bollinger(sourceOf(ctx, inp), num(inp, "length"), num(inp, "mult"));
      const bbw = Float64Array.from(bb.basis, (b, i) => ((bb.upper[i] - bb.lower[i]) / b) * 100);
      return { plots: { bbw, hi: ta.highest(bbw, num(inp, "lookback")), lo: ta.lowest(bbw, num(inp, "lookback")) } };
    },
  },
  {
    id: "bollinger-bars",
    name: "Bollinger Bars",
    short: "BB Bars",
    category: V,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20), srcInput(), { id: "mult", label: "StdDev", type: "float", default: 2, step: 0.1 }],
    plots: [
      { id: "upper", label: "Upper", color: alpha(C.blue, 0.6) },
      { id: "lower", label: "Lower", color: alpha(C.blue, 0.6) },
    ],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const bb = bollinger(sourceOf(ctx, inp), num(inp, "length"), num(inp, "mult"));
      const barColors = Array.from(c, (v, i) => (v > bb.upper[i] ? "#00E676" : v < bb.lower[i] ? "#FF1744" : null));
      return { plots: { upper: bb.upper, lower: bb.lower }, barColors };
    },
  },
  {
    id: "envelope",
    name: "Envelope",
    short: "Env",
    category: V,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20), { id: "percent", label: "Percent", type: "float", default: 10, step: 0.1 }, srcInput(), { id: "exp", label: "Exponential", type: "bool", default: false }],
    plots: [
      { id: "basis", label: "Basis", color: C.orange },
      { id: "upper", label: "Upper", color: C.blue },
      { id: "lower", label: "Lower", color: C.blue },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.05) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const basis = bool(inp, "exp") ? ta.ema(src, num(inp, "length")) : ta.sma(src, num(inp, "length"));
      const k = num(inp, "percent") / 100;
      return { plots: { basis, upper: ta.scale(basis, 1 + k), lower: ta.scale(basis, 1 - k) } };
    },
  },
  {
    id: "price-channel",
    name: "Price Channel",
    short: "PC",
    category: V,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20), lenInput(0, "Offset", "offset")],
    plots: [
      { id: "upper", label: "Upper", color: C.red },
      { id: "center", label: "Center", color: C.blue, hidden: true },
      { id: "lower", label: "Lower", color: C.teal },
    ],
    compute: (ctx, inp) => {
      const len = num(inp, "length");
      const upper = ta.highest(ctx.source("high"), len);
      const lower = ta.lowest(ctx.source("low"), len);
      const off = num(inp, "offset");
      return { plots: { upper, lower, center: ta.scale(ta.add(upper, lower), 0.5) }, offsets: { upper: off, lower: off, center: off } };
    },
  },
  {
    id: "hv",
    name: "Historical Volatility",
    short: "HV",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10)],
    plots: [{ id: "hv", label: "HV", color: C.blue }],
    compute: (ctx, inp) => {
      // TradingView's convention: per-bar returns annualized with 365 (7 on weekly+ charts).
      const per = ctx.tf.seconds <= 86400 ? 1 : 7;
      return { plots: { hv: ta.scale(ta.stdev(logReturns(ctx.source("close")), num(inp, "length")), 100 * Math.sqrt(365 / per)) } };
    },
  },
  {
    id: "stdev",
    name: "Standard Deviation",
    short: "StdDev",
    category: V,
    placement: "pane",
    format: "price",
    inputs: [lenInput(20), srcInput()],
    plots: [{ id: "sd", label: "StdDev", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { sd: ta.stdev(sourceOf(ctx, inp), num(inp, "length")) } }),
  },
  {
    id: "std-error",
    name: "Standard Error",
    short: "StdErr",
    category: V,
    placement: "pane",
    format: "price",
    inputs: [lenInput(21), srcInput()],
    plots: [{ id: "se", label: "Standard error", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { se: stdError(sourceOf(ctx, inp), num(inp, "length")) } }),
  },
  {
    id: "std-error-bands",
    name: "Standard Error Bands",
    short: "SEB",
    category: V,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(21), srcInput(), { id: "mult", label: "Multiplier", type: "float", default: 2, step: 0.1 }, lenInput(3, "Smoothing", "smooth")],
    plots: [
      { id: "upper", label: "Upper", color: C.blue },
      { id: "mid", label: "Middle", color: C.orange },
      { id: "lower", label: "Lower", color: C.blue },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.05) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const len = num(inp, "length");
      const sm = num(inp, "smooth");
      const mid = ta.linreg(src, len, 0);
      const se = ta.scale(stdError(src, len), num(inp, "mult"));
      return { plots: { mid: ta.sma(mid, sm), upper: ta.sma(ta.add(mid, se), sm), lower: ta.sma(ta.sub(mid, se), sm) } };
    },
  },
  {
    id: "chaikin-volatility",
    name: "Chaikin Volatility",
    short: "ChaikinVol",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "EMA length", "length"), lenInput(10, "ROC length", "roc")],
    plots: [{ id: "cv", label: "Chaikin volatility", color: C.blue }],
    hlines: [{ id: "z", label: "Zero", value: 0, color: alpha(C.gray, 0.5) }],
    compute: (ctx, inp) => ({ plots: { cv: ta.roc(ta.ema(ta.sub(ctx.source("high"), ctx.source("low")), num(inp, "length")), num(inp, "roc")) } }),
  },
  {
    id: "rvol-index",
    name: "Relative Volatility Index",
    short: "RVI",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "StdDev length", "sd"), lenInput(14, "Smoothing length", "length"), srcInput()],
    plots: [{ id: "rvi", label: "RVI", color: C.purple }],
    hlines: [level("u", "Upper", 80), level("m", "Middle", 50), level("l", "Lower", 20)],
    fills: [{ a: "u", b: "l", color: alpha(C.purple, 0.06) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const sd = ta.stdev(src, num(inp, "sd"));
      const ch = ta.change(src);
      const len = num(inp, "length");
      const up = ta.ema(Float64Array.from(sd, (v, i) => (ch[i] <= 0 ? 0 : v)), len);
      const dn = ta.ema(Float64Array.from(sd, (v, i) => (ch[i] > 0 ? 0 : v)), len);
      return { plots: { rvi: Float64Array.from(up, (u, i) => (u + dn[i] > 0 ? (100 * u) / (u + dn[i]) : NaN)) } };
    },
  },
  {
    id: "ulcer",
    name: "Ulcer Index",
    short: "UI",
    category: V,
    placement: "pane",
    format: 3,
    inputs: [lenInput(14), srcInput()],
    plots: [{ id: "ui", label: "Ulcer index", color: C.blue }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const len = num(inp, "length");
      const hh = ta.highest(src, len);
      const dd2 = Float64Array.from(src, (v, i) => (100 * (v - hh[i])) / hh[i]).map((d) => d * d);
      return { plots: { ui: Float64Array.from(ta.sma(dd2, len), Math.sqrt) } };
    },
  },
  {
    id: "mass-index",
    name: "Mass Index",
    short: "MI",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "EMA length", "ema"), lenInput(25, "Sum length", "length")],
    plots: [{ id: "mi", label: "Mass index", color: C.blue }],
    hlines: [level("bulge", "Reversal bulge", 27), level("trigger", "Trigger", 26.5)],
    compute: (ctx, inp) => {
      const e1 = ta.ema(ta.sub(ctx.source("high"), ctx.source("low")), num(inp, "ema"));
      const e2 = ta.ema(e1, num(inp, "ema"));
      return { plots: { mi: ta.sum(Float64Array.from(e1, (v, i) => v / e2[i]), num(inp, "length")) } };
    },
  },
  {
    id: "adr",
    name: "Average Daily Range (ADR)",
    short: "ADR",
    category: V,
    placement: "overlay",
    format: "price",
    autoscale: false,
    inputs: [lenInput(14, "Sessions to average", "length")],
    plots: [
      { id: "hi", label: "ADR high (low + ADR)", color: C.teal, style: "step" },
      { id: "lo", label: "ADR low (high - ADR)", color: C.red, style: "step" },
      { id: "adr", label: "ADR", color: C.gray, hidden: true },
    ],
    // Session ranges come from 1-minute bars, so ADR is the same on every timeframe.
    requests: (_inp, chart) => [{ symbol: chart.symbol, tf: "1m" }],
    compute: (ctx, inp) => {
      const { n, bars } = ctx;
      const len = num(inp, "length");
      const hi = ta.na(n);
      const lo = ta.na(n);
      const adr = ta.na(n);
      const breaks = new Uint8Array(n);
      const m1 = ctx.series(ctx.spec.symbol, "1m");
      if (!m1 || !n) return { plots: { hi, lo, adr } };
      // Completed Globex session ranges, by session start.
      const starts: number[] = [];
      const ranges: number[] = [];
      let cur = NaN;
      let h = -Infinity;
      let l = Infinity;
      for (let j = 0; j < m1.length; j++) {
        const st = bucketStart(m1.time[j], 86400);
        if (st !== cur) {
          if (cur === cur) {
            starts.push(cur);
            ranges.push(h - l);
          }
          cur = st;
          h = -Infinity;
          l = Infinity;
        }
        h = Math.max(h, m1.high[j]);
        l = Math.min(l, m1.low[j]);
      }
      const s = ctx.sessions();
      let k = 0;
      let sh = -Infinity;
      let sl = Infinity;
      for (let i = 0; i < n; i++) {
        if (i === 0 || s.sessionId[i] !== s.sessionId[i - 1]) {
          sh = -Infinity;
          sl = Infinity;
          breaks[i] = 1;
        }
        sh = Math.max(sh, bars.high[i]);
        sl = Math.min(sl, bars.low[i]);
        while (k < starts.length && starts[k] < s.sessionStart[i]) k++;
        if (k < len) continue;
        let sum = 0;
        for (let q = k - len; q < k; q++) sum += ranges[q];
        const a = sum / len;
        adr[i] = a;
        hi[i] = sl + a;
        lo[i] = sh - a;
      }
      return { plots: { hi, lo, adr }, breaks };
    },
  },
  {
    id: "vol-cc",
    name: "Volatility Close-to-Close",
    short: "Vol C-C",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10), lenInput(252, "Periods per year", "annual")],
    plots: [{ id: "v", label: "Volatility %", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { v: ta.scale(ta.stdev(logReturns(ctx.source("close")), num(inp, "length")), 100 * Math.sqrt(num(inp, "annual"))) } }),
  },
  {
    id: "vol-zt",
    name: "Volatility Zero Trend Close-to-Close",
    short: "Vol ZT",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10), lenInput(252, "Periods per year", "annual")],
    plots: [{ id: "v", label: "Volatility %", color: C.blue }],
    compute: (ctx, inp) => {
      const r2 = logReturns(ctx.source("close")).map((x) => x * x);
      return { plots: { v: Float64Array.from(ta.sma(r2, num(inp, "length")), (m) => 100 * Math.sqrt(m * num(inp, "annual"))) } };
    },
  },
  {
    id: "vol-ohlc",
    name: "Volatility O-H-L-C",
    short: "Vol OHLC",
    category: V,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10), lenInput(252, "Periods per year", "annual")],
    plots: [{ id: "v", label: "Volatility % (Garman-Klass)", color: C.blue }],
    compute: (ctx, inp) => {
      const { open: o, high: h, low: l, close: c } = ctx.bars;
      const k = 2 * Math.log(2) - 1;
      const gk = Float64Array.from({ length: ctx.n }, (_, i) => 0.5 * Math.log(h[i] / l[i]) ** 2 - k * Math.log(c[i] / o[i]) ** 2);
      return { plots: { v: Float64Array.from(ta.sma(gk, num(inp, "length")), (m) => 100 * Math.sqrt(Math.max(0, m) * num(inp, "annual"))) } };
    },
  },
  {
    id: "squeeze-dots",
    name: "TTM-style Squeeze dots (BB vs KC)",
    short: "Squeeze",
    category: V,
    placement: "overlay",
    strip: true,
    autoscale: false,
    format: 0,
    inputs: [lenInput(20), { id: "bb", label: "BB multiplier", type: "float", default: 2, step: 0.1 }, { id: "kc", label: "KC multiplier", type: "float", default: 1.5, step: 0.1 }],
    plots: [{ id: "dots", label: "Squeeze (red = on, green = off)", color: C.gray, style: "circles", width: 2 }],
    compute: (ctx, inp) => {
      const len = num(inp, "length");
      const c = ctx.source("close");
      const bb = bollinger(c, len, num(inp, "bb"));
      const ma = ta.ema(c, len);
      const rng = ta.scale(ta.atr(ctx.source("high"), ctx.source("low"), c, len), num(inp, "kc"));
      const dots = ta.na(ctx.n);
      const colors = new Array<string | null>(ctx.n).fill(null);
      for (let i = 0; i < ctx.n; i++) {
        if (bb.lower[i] !== bb.lower[i] || rng[i] !== rng[i]) continue;
        const on = bb.lower[i] > ma[i] - rng[i] && bb.upper[i] < ma[i] + rng[i];
        dots[i] = on ? 1 : 0;
        colors[i] = on ? "#F23645" : "#089981";
      }
      return { plots: { dots }, colors: { dots: colors } };
    },
  },
);
