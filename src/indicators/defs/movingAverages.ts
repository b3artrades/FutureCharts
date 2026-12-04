import * as ta from "../ta";
import type { IndicatorDef, Marker } from "../types";
import { C, alpha, lenInput, num, sourceOf, srcInput, str } from "../util";

const simple = (id: string, name: string, short: string, len: number, color: string, fn: (s: Float64Array, len: number) => Float64Array): IndicatorDef => ({
  id,
  name,
  short,
  category: "Moving averages",
  placement: "overlay",
  format: "price",
  inputs: [lenInput(len), srcInput()],
  plots: [{ id: "ma", label: short, color, width: 1 }],
  compute: (ctx, inp) => ({ plots: { ma: fn(sourceOf(ctx, inp), num(inp, "length")) } }),
});

export const MOVING_AVERAGES: IndicatorDef[] = [
  simple("sma", "Simple Moving Average (SMA)", "SMA", 9, C.blue, ta.sma),
  simple("ema", "Exponential Moving Average (EMA)", "EMA", 9, C.blue, ta.ema),
  simple("wma", "Weighted Moving Average (WMA)", "WMA", 9, C.blue, ta.wma),
  {
    id: "vwma",
    name: "Volume-Weighted Moving Average (VWMA)",
    short: "VWMA",
    category: "Moving averages",
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20), srcInput()],
    plots: [{ id: "ma", label: "VWMA", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: ta.vwma(sourceOf(ctx, inp), ctx.source("volume"), num(inp, "length")) } }),
  },
  {
    id: "alma",
    name: "Arnaud Legoux Moving Average (ALMA)",
    short: "ALMA",
    category: "Moving averages",
    placement: "overlay",
    format: "price",
    inputs: [lenInput(9), srcInput(), { id: "offset", label: "Offset", type: "float", default: 0.85, step: 0.01, min: 0, max: 1 }, { id: "sigma", label: "Sigma", type: "float", default: 6, step: 0.5, min: 0.1 }],
    plots: [{ id: "ma", label: "ALMA", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: ta.alma(sourceOf(ctx, inp), num(inp, "length"), num(inp, "offset"), num(inp, "sigma")) } }),
  },
];

// ------------------------------------------------------------------ batch 2

const CAT = "Moving averages";

/** Cross markers between two series: up where a crosses above b. */
function crossMarkers(a: Float64Array, b: Float64Array): Marker[] {
  const out: Marker[] = [];
  for (let i = 1; i < a.length; i++) {
    if (!(a[i] === a[i] && b[i] === b[i] && a[i - 1] === a[i - 1] && b[i - 1] === b[i - 1])) continue;
    if (a[i - 1] <= b[i - 1] && a[i] > b[i]) out.push({ i, shape: "cross", position: "price", price: (a[i] + b[i]) / 2, color: C.green, size: 5 });
    else if (a[i - 1] >= b[i - 1] && a[i] < b[i]) out.push({ i, shape: "cross", position: "price", price: (a[i] + b[i]) / 2, color: C.red, size: 5 });
  }
  return out;
}

function hamming(src: Float64Array, len: number): Float64Array {
  const w = Array.from({ length: len }, (_, k) => (len === 1 ? 1 : 0.54 - 0.46 * Math.cos((2 * Math.PI * k) / (len - 1))));
  const norm = w.reduce((a, b) => a + b, 0);
  const out = ta.na(src.length);
  for (let i = len - 1; i < src.length; i++) {
    let s = 0;
    for (let k = 0; k < len; k++) s += src[i - len + 1 + k] * w[k];
    out[i] = s / norm;
  }
  return out;
}

const ribbonColors = ["#FDD835", "#FF9800", "#F44336", "#9C27B0"];
const gmmaShort = [3, 5, 8, 10, 12, 15];
const gmmaLong = [30, 35, 40, 45, 50, 60];

MOVING_AVERAGES.push(
  simple("hma", "Hull Moving Average (HMA)", "HMA", 9, C.blue, ta.hma),
  simple("dema", "Double EMA (DEMA)", "DEMA", 9, C.blue, ta.dema),
  simple("tema", "Triple EMA (TEMA)", "TEMA", 9, C.blue, ta.tema),
  simple("smma", "Smoothed Moving Average (SMMA / RMA)", "SMMA", 7, C.blue, ta.rma),
  simple("mcginley", "McGinley Dynamic", "McGinley", 14, C.blue, ta.mcginley),
  simple("zlema", "Zero-Lag EMA (ZLEMA)", "ZLEMA", 21, C.blue, ta.zlema),
  {
    id: "lsma",
    name: "Least Squares Moving Average (LSMA)",
    short: "LSMA",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(25), lenInput(0, "Offset", "offset"), srcInput()],
    plots: [{ id: "ma", label: "LSMA", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: ta.linreg(sourceOf(ctx, inp), num(inp, "length"), num(inp, "offset")) } }),
  },
  {
    id: "kama",
    name: "Kaufman's Adaptive Moving Average (KAMA)",
    short: "KAMA",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(10), lenInput(2, "Fast length", "fast"), lenInput(30, "Slow length", "slow"), srcInput()],
    plots: [{ id: "ma", label: "KAMA", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: ta.kama(sourceOf(ctx, inp), num(inp, "length"), num(inp, "fast"), num(inp, "slow")) } }),
  },
  {
    id: "ma-adaptive",
    name: "Moving Average Adaptive",
    short: "AMA",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(10, "Period", "length"), lenInput(2, "Fast length", "fast"), lenInput(30, "Slow length", "slow"), srcInput()],
    plots: [{ id: "ma", label: "AMA", color: C.purple }],
    compute: (ctx, inp) => ({ plots: { ma: ta.kama(sourceOf(ctx, inp), num(inp, "length"), num(inp, "fast"), num(inp, "slow")) } }),
  },
  {
    id: "ma-hamming",
    name: "Moving Average Hamming",
    short: "HamMA",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(10), srcInput()],
    plots: [{ id: "ma", label: "Hamming MA", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: hamming(sourceOf(ctx, inp), num(inp, "length")) } }),
  },
  {
    id: "t3",
    name: "Tillson T3",
    short: "T3",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(5), { id: "v", label: "Volume factor", type: "float", default: 0.7, step: 0.05, min: 0, max: 1 }, srcInput()],
    plots: [{ id: "ma", label: "T3", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: ta.t3(sourceOf(ctx, inp), num(inp, "length"), num(inp, "v")) } }),
  },
  {
    id: "frama",
    name: "FRAMA (Fractal Adaptive MA)",
    short: "FRAMA",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(16, "Length (even)"), srcInput("hl2")],
    plots: [{ id: "ma", label: "FRAMA", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: ta.frama(sourceOf(ctx, inp), ctx.source("high"), ctx.source("low"), num(inp, "length")) } }),
  },
  {
    id: "vidya",
    name: "VIDYA (Variable Index Dynamic Average)",
    short: "VIDYA",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20), lenInput(9, "CMO length", "cmoLength"), srcInput()],
    plots: [{ id: "ma", label: "VIDYA", color: C.blue }],
    compute: (ctx, inp) => ({ plots: { ma: ta.vidya(sourceOf(ctx, inp), num(inp, "length"), num(inp, "cmoLength")) } }),
  },
  {
    id: "ma-ribbon",
    name: "Moving Average Ribbon",
    short: "MA Ribbon",
    category: CAT,
    placement: "overlay",
    order: "below",
    format: "price",
    inputs: [
      { id: "type", label: "MA type", type: "select", default: "EMA", options: ta.MA_TYPES_EXT },
      srcInput(),
      lenInput(20, "MA 1", "l1"),
      lenInput(50, "MA 2", "l2"),
      lenInput(100, "MA 3", "l3"),
      lenInput(200, "MA 4", "l4"),
    ],
    enh: { lengths: ["l1", "l2", "l3", "l4"], together: true },
    plots: [1, 2, 3, 4].map((k) => ({ id: `ma${k}`, label: `MA ${k}`, color: ribbonColors[k - 1] })),
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const t = str(inp, "type");
      const plots: Record<string, Float64Array> = {};
      for (const k of [1, 2, 3, 4]) plots[`ma${k}`] = ta.ma(t, src, num(inp, `l${k}`), ctx.source("volume"));
      return { plots };
    },
  },
  {
    id: "gmma",
    name: "Guppy Multiple Moving Average (GMMA)",
    short: "GMMA",
    category: CAT,
    placement: "overlay",
    order: "below",
    format: "price",
    inputs: [srcInput(), { id: "lenScale", label: "Length scale %", type: "int", default: 100, min: 10, max: 1000, step: 5, tooltip: "All the built-in lengths times this percentage. 100 = the standard lengths." }],
    enh: { lengths: ["lenScale"], scale: { input: "lenScale", shortest: 3 } },
    plots: [
      ...gmmaShort.map((l) => ({ id: `s${l}`, label: `EMA ${l}`, color: C.cyan })),
      ...gmmaLong.map((l) => ({ id: `l${l}`, label: `EMA ${l}`, color: C.red })),
    ],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const plots: Record<string, Float64Array> = {};
      const k = num(inp, "lenScale") / 100;
      const L = (l: number) => Math.max(1, Math.round(l * k));
      for (const l of gmmaShort) plots[`s${l}`] = ta.ema(src, L(l));
      for (const l of gmmaLong) plots[`l${l}`] = ta.ema(src, L(l));
      return { plots };
    },
  },
  {
    id: "ma-cross",
    name: "MA Cross",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(9, "Short", "short"), lenInput(21, "Long", "long"), { id: "type", label: "MA type", type: "select", default: "SMA", options: ta.MA_TYPES_EXT }, srcInput()],
    enh: { lengths: ["short", "long"], together: true },
    plots: [
      { id: "short", label: "Short", color: C.green },
      { id: "long", label: "Long", color: C.red },
    ],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const t = str(inp, "type");
      const s = ta.ma(t, src, num(inp, "short"), ctx.source("volume"));
      const l = ta.ma(t, src, num(inp, "long"), ctx.source("volume"));
      return { plots: { short: s, long: l }, markers: crossMarkers(s, l) };
    },
  },
  {
    id: "ma-ema-cross",
    name: "MA with EMA Cross",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(10, "MA length", "maLength"), lenInput(10, "EMA length", "emaLength"), srcInput()],
    plots: [
      { id: "ma", label: "MA", color: C.red },
      { id: "ema", label: "EMA", color: C.blue },
    ],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const m = ta.sma(src, num(inp, "maLength"));
      const e = ta.ema(src, num(inp, "emaLength"));
      return { plots: { ma: m, ema: e }, markers: crossMarkers(e, m) };
    },
  },
  {
    id: "ma-channel",
    name: "Moving Average Channel",
    short: "MA Channel",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20, "Upper length", "upperLength"), lenInput(20, "Lower length", "lowerLength"), lenInput(0, "Upper offset", "upperOffset"), lenInput(0, "Lower offset", "lowerOffset")],
    plots: [
      { id: "upper", label: "Upper", color: C.blue },
      { id: "lower", label: "Lower", color: C.orange },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.06) }],
    compute: (ctx, inp) => ({
      plots: { upper: ta.sma(ctx.source("high"), num(inp, "upperLength")), lower: ta.sma(ctx.source("low"), num(inp, "lowerLength")) },
      offsets: { upper: num(inp, "upperOffset"), lower: num(inp, "lowerOffset") },
    }),
  },
  {
    id: "median-atr",
    name: "Median (with ATR bands)",
    short: "Median",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(3, "Median length", "length"), srcInput("hl2"), lenInput(14, "ATR length", "atrLength"), { id: "mult", label: "ATR multiplier", type: "float", default: 2, step: 0.1 }],
    plots: [
      { id: "median", label: "Median", color: C.red, width: 2 },
      { id: "upper", label: "Upper", color: C.teal },
      { id: "lower", label: "Lower", color: C.teal },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.teal, 0.06) }],
    compute: (ctx, inp) => {
      const med = ta.median(sourceOf(ctx, inp), num(inp, "length"));
      const a = ta.scale(ta.atr(ctx.source("high"), ctx.source("low"), ctx.source("close"), num(inp, "atrLength")), num(inp, "mult"));
      return { plots: { median: med, upper: ta.add(med, a), lower: ta.sub(med, a) } };
    },
  },
  {
    id: "session-ma",
    name: "Session-anchored moving averages",
    short: "Session avg",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [{ id: "anchor", label: "Reset at", type: "select", default: "Globex session", options: ["Globex session", "RTH open"] }, srcInput()],
    plots: [{ id: "ma", label: "Session average", color: C.yellow, width: 2 }],
    compute: (ctx, inp) => {
      const s = ctx.sessions();
      const src = sourceOf(ctx, inp);
      const rth = str(inp, "anchor") === "RTH open";
      const out = ta.na(ctx.n);
      const breaks = new Uint8Array(ctx.n);
      let sum = 0;
      let count = 0;
      for (let i = 0; i < ctx.n; i++) {
        const newSession = i === 0 || s.sessionId[i] !== s.sessionId[i - 1];
        if (rth) {
          if (!s.rth[i]) continue;
          if (newSession || !s.rth[i - 1]) {
            sum = count = 0;
            breaks[i] = 1;
          }
        } else if (newSession) {
          sum = count = 0;
          breaks[i] = 1;
        }
        sum += src[i];
        count++;
        out[i] = sum / count;
      }
      return { plots: { ma: out }, breaks };
    },
  },
);
