/**
 * Statistics: regression, z-score, price averages and inter-symbol tools
 * (correlation, ratio, spread, compare).
 */
import { findSymbol } from "../../data/symbols";
import * as ta from "../ta";
import type { ComputeContext, IndicatorDef, InputDef, Inputs, Label, Line } from "../types";
import { C, alpha, bool, lenInput, num, sourceOf, srcInput, str } from "../util";

const CAT = "Statistics";

const symbolInput = (def = "ES"): InputDef => ({ id: "symbol", label: "Symbol", type: "symbol", default: def });
const otherRequest = (inp: Inputs, chart: { symbol: string; tf: { id: string } }) => [{ symbol: str(inp, "symbol"), tf: chart.tf.id }];

/** The other symbol's close mapped onto this chart's bars by time (NaN where it has no bar yet). */
function otherClose(ctx: ComputeContext, inp: Inputs): Float64Array | null {
  const other = ctx.series(str(inp, "symbol"), ctx.tf.id);
  if (!other || !other.length) return null;
  const out = ta.na(ctx.n);
  let j = 0;
  for (let i = 0; i < ctx.n; i++) {
    const t = ctx.bars.time[i];
    while (j + 1 < other.length && other.time[j + 1] <= t) j++;
    if (other.time[j] <= t) out[i] = other.close[j];
  }
  return out;
}

function logReturns(src: Float64Array): Float64Array {
  const out = ta.na(src.length);
  for (let i = 1; i < src.length; i++) if (src[i] > 0 && src[i - 1] > 0) out[i] = Math.log(src[i] / src[i - 1]);
  return out;
}

/** Least-squares fit over src[a..b]: value at bar a + x is intercept + slope * x. */
function fit(src: Float64Array, a: number, b: number) {
  const len = b - a + 1;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let k = 0; k < len; k++) {
    const y = src[a + k];
    sx += k;
    sy += y;
    sxx += k * k;
    sxy += k * y;
    syy += y * y;
  }
  const denom = len * sxx - sx * sx;
  const slope = denom === 0 ? 0 : (len * sxy - sx * sy) / denom;
  const intercept = (sy - slope * sx) / len;
  let ss = 0;
  for (let k = 0; k < len; k++) {
    const r = src[a + k] - (intercept + slope * k);
    ss += r * r;
  }
  const dev = len > 1 ? Math.sqrt(ss / (len - 1)) : 0;
  const vy = len * syy - sy * sy;
  const pearson = denom > 0 && vy > 0 ? (len * sxy - sx * sy) / Math.sqrt(denom * vy) : 0;
  return { slope, intercept, dev, pearson };
}

function priceAvg(id: string, name: string, short: string, srcName: string, color: string): IndicatorDef {
  return {
    id,
    name,
    short,
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [{ id: "length", label: "Smoothing (EMA, 1 = off)", type: "int", default: 1, min: 1, max: 500 }],
    plots: [{ id: "v", label: short, color }],
    compute: (ctx, inp) => {
      const src = ctx.source(srcName);
      const len = num(inp, "length");
      return { plots: { v: len > 1 ? ta.ema(src, len) : src } };
    },
  };
}

export const STATS: IndicatorDef[] = [
  {
    id: "linreg-channel",
    name: "Linear Regression Channel",
    short: "LinReg Ch",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      lenInput(100),
      srcInput(),
      { id: "upper", label: "Upper deviation", type: "float", default: 2, step: 0.1, min: 0 },
      { id: "lower", label: "Lower deviation", type: "float", default: 2, step: 0.1, min: 0 },
      { id: "extend", label: "Extend lines right", type: "bool", default: false },
      { id: "pearson", label: "Show Pearson's R", type: "bool", default: true },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const len = Math.min(num(inp, "length"), n);
      if (len < 2) return {};
      const src = sourceOf(ctx, inp);
      const a = n - len;
      const b = n - 1;
      const f = fit(src, a, b);
      const y1 = f.intercept;
      const y2 = f.intercept + f.slope * (len - 1);
      const ext = bool(inp, "extend");
      const up = f.dev * num(inp, "upper");
      const dn = f.dev * num(inp, "lower");
      const lines: Line[] = [
        { i1: a, p1: y1 + up, i2: b, p2: y2 + up, color: alpha(C.blue, 0.9), extendRight: ext },
        { i1: a, p1: y1, i2: b, p2: y2, color: alpha(C.red, 0.9), dashed: true, extendRight: ext },
        { i1: a, p1: y1 - dn, i2: b, p2: y2 - dn, color: alpha(C.blue, 0.9), extendRight: ext },
      ];
      const labels: Label[] = bool(inp, "pearson") ? [{ i: a, price: y1 - dn, text: `R ${f.pearson.toFixed(3)}`, color: alpha(C.gray, 0.8), position: "below" }] : [];
      return { lines, labels };
    },
  },
  {
    id: "linreg-curve",
    name: "Linear Regression Curve",
    short: "LinReg",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(50), srcInput(), { id: "offset", label: "Offset", type: "int", default: 0, min: 0, max: 500 }],
    plots: [{ id: "v", label: "Curve", color: C.orange, width: 2 }],
    compute: (ctx, inp) => ({ plots: { v: ta.linreg(sourceOf(ctx, inp), num(inp, "length"), num(inp, "offset")) } }),
  },
  {
    id: "linreg-slope",
    name: "Linear Regression Slope",
    short: "LR Slope",
    category: CAT,
    placement: "pane",
    format: "price",
    inputs: [lenInput(50), srcInput(), lenInput(9, "Signal length", "signal")],
    plots: [
      { id: "slope", label: "Slope", color: C.teal, style: "histogram" },
      { id: "signal", label: "Signal", color: C.orange },
    ],
    hlines: [{ id: "zero", label: "Zero", value: 0, color: C.gray, dashed: true }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const len = num(inp, "length");
      const slope = ta.sub(ta.linreg(src, len, 0), ta.linreg(src, len, 1));
      const colors = Array.from(slope, (v, i) => (v !== v ? null : v >= 0 ? (i > 0 && v < slope[i - 1] ? alpha(C.green, 0.5) : C.green) : i > 0 && v > slope[i - 1] ? alpha(C.red, 0.5) : C.red));
      return { plots: { slope, signal: ta.ema(slope, num(inp, "signal")) }, colors: { slope: colors } };
    },
  },
  {
    id: "zscore",
    name: "Rolling Z-Score",
    short: "Z-Score",
    category: CAT,
    placement: "pane",
    format: 2,
    inputs: [lenInput(20), srcInput()],
    plots: [{ id: "z", label: "Z", color: C.blue, width: 2 }],
    hlines: [
      { id: "p2", label: "+2", value: 2, color: C.red, dashed: true },
      { id: "p1", label: "+1", value: 1, color: alpha(C.gray, 0.6), dashed: true },
      { id: "zero", label: "0", value: 0, color: C.gray },
      { id: "m1", label: "-1", value: -1, color: alpha(C.gray, 0.6), dashed: true },
      { id: "m2", label: "-2", value: -2, color: C.green, dashed: true },
    ],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const len = num(inp, "length");
      const m = ta.sma(src, len);
      const s = ta.stdev(src, len);
      const z = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) z[i] = s[i] > 0 ? (src[i] - m[i]) / s[i] : s[i] === 0 ? 0 : NaN;
      return { plots: { z } };
    },
  },
  priceAvg("median-price", "Median Price (HL/2)", "Median Price", "hl2", C.orange),
  priceAvg("typical-price", "Typical Price (HLC/3)", "Typical Price", "hlc3", C.teal),
  priceAvg("average-price", "Average Price (OHLC/4)", "Avg Price", "ohlc4", C.purple),
  {
    id: "correlation",
    name: "Correlation Coefficient",
    short: "Correl",
    category: CAT,
    placement: "pane",
    format: 3,
    inputs: [symbolInput(), lenInput(20)],
    requests: otherRequest,
    plots: [{ id: "r", label: "Correlation", color: C.blue, style: "area" }],
    hlines: [
      { id: "p1", label: "+1", value: 1, color: alpha(C.gray, 0.6), dashed: true },
      { id: "zero", label: "0", value: 0, color: C.gray },
      { id: "m1", label: "-1", value: -1, color: alpha(C.gray, 0.6), dashed: true },
    ],
    compute: (ctx, inp) => {
      const other = otherClose(ctx, inp);
      if (!other) return {};
      return { plots: { r: ta.correlation(ctx.source("close"), other, num(inp, "length")) } };
    },
  },
  {
    id: "correlation-log",
    name: "Correlation - Log",
    short: "Correl Log",
    category: CAT,
    placement: "pane",
    format: 3,
    inputs: [symbolInput(), lenInput(20)],
    requests: otherRequest,
    plots: [{ id: "r", label: "Log-return correlation", color: C.purple, style: "area" }],
    hlines: [
      { id: "p1", label: "+1", value: 1, color: alpha(C.gray, 0.6), dashed: true },
      { id: "zero", label: "0", value: 0, color: C.gray },
      { id: "m1", label: "-1", value: -1, color: alpha(C.gray, 0.6), dashed: true },
    ],
    compute: (ctx, inp) => {
      const other = otherClose(ctx, inp);
      if (!other) return {};
      return { plots: { r: ta.correlation(logReturns(ctx.source("close")), logReturns(other), num(inp, "length")) } };
    },
  },
  {
    id: "ratio",
    name: "Ratio",
    short: "Ratio",
    category: CAT,
    placement: "pane",
    format: 4,
    inputs: [symbolInput(), lenInput(20, "MA length", "ma")],
    requests: otherRequest,
    plots: [
      { id: "ratio", label: "Ratio", color: C.blue, width: 2 },
      { id: "ma", label: "MA", color: C.orange },
    ],
    compute: (ctx, inp) => {
      const other = otherClose(ctx, inp);
      if (!other) return {};
      const close = ctx.source("close");
      const ratio = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) if (other[i] > 0) ratio[i] = close[i] / other[i];
      return { plots: { ratio, ma: ta.sma(ratio, num(inp, "ma")) } };
    },
  },
  {
    id: "spread",
    name: "Spread",
    short: "Spread",
    category: CAT,
    placement: "pane",
    format: "price",
    inputs: [
      symbolInput(),
      { id: "mult", label: "Other symbol multiplier", type: "float", default: 1, step: 0.1 },
      { id: "dollar", label: "In dollars (x point value)", type: "bool", default: false },
      lenInput(20, "MA length", "ma"),
    ],
    requests: otherRequest,
    plots: [
      { id: "spread", label: "Spread", color: C.teal, width: 2 },
      { id: "ma", label: "MA", color: C.orange },
    ],
    compute: (ctx, inp) => {
      const other = otherClose(ctx, inp);
      if (!other) return {};
      const close = ctx.source("close");
      const k = num(inp, "mult");
      const dollar = bool(inp, "dollar");
      const os = findSymbol(str(inp, "symbol"));
      const pvOther = dollar && os ? os.tickValue / os.tickSize : 1;
      const pv = dollar ? ctx.spec.tickValue / ctx.spec.tickSize : 1;
      const spread = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) if (other[i] === other[i]) spread[i] = close[i] * pv - k * other[i] * pvOther;
      return { plots: { spread, ma: ta.sma(spread, num(inp, "ma")) } };
    },
  },
  {
    id: "compare",
    name: "Compare / overlay symbol",
    short: "Compare",
    category: CAT,
    placement: "overlay",
    format: "price",
    visibleRange: true,
    inputs: [symbolInput(), { id: "mode", label: "Scale", type: "select", default: "Rebase", options: ["Rebase", "Raw"] }],
    requests: otherRequest,
    plots: [{ id: "v", label: "Symbol", color: C.yellow, width: 2 }],
    compute: (ctx, inp) => {
      const other = otherClose(ctx, inp);
      if (!other) return {};
      if (str(inp, "mode") === "Raw") return { plots: { v: other } };
      // Rebase to this chart's close at the first visible bar, like TradingView's Compare.
      let a = Math.max(0, Math.min(ctx.n - 1, ctx.visible.from));
      while (a < ctx.n - 1 && other[a] !== other[a]) a++;
      const k = other[a] > 0 ? ctx.bars.close[a] / other[a] : NaN;
      const v = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) v[i] = other[i] * k;
      return { plots: { v } };
    },
  },
];
