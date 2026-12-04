import * as ta from "../ta";
import type { ComputeContext, IndicatorDef, Inputs, Label, Line } from "../types";
import { C, alpha, lenInput, num, sourceOf, srcInput, str } from "../util";

/** Ehlers Fisher Transform as in TradingView's built-in. */
export function fisher(hl2: Float64Array, len: number) {
  const n = hl2.length;
  const hh = ta.highest(hl2, len);
  const ll = ta.lowest(hl2, len);
  const fish = ta.na(n);
  const trigger = ta.na(n);
  let value = 0;
  let prevFish = 0;
  const clamp = (x: number) => (x > 0.99 ? 0.999 : x < -0.99 ? -0.999 : x);
  for (let i = 0; i < n; i++) {
    if (hh[i] !== hh[i]) continue;
    const range = hh[i] - ll[i];
    const raw = range === 0 ? 0 : (hl2[i] - ll[i]) / range - 0.5;
    value = clamp(0.66 * raw + 0.67 * value);
    const f = 0.5 * Math.log((1 + value) / (1 - value)) + 0.5 * prevFish;
    trigger[i] = prevFish;
    fish[i] = f;
    prevFish = f;
  }
  return { fish, trigger };
}

export const MOMENTUM: IndicatorDef[] = [
  {
    id: "rsi",
    name: "Relative Strength Index (RSI)",
    short: "RSI",
    category: "Momentum / oscillators",
    placement: "pane",
    format: 2,
    inputs: [
      lenInput(14),
      srcInput(),
      { id: "maType", label: "Smoothing MA", type: "select", default: "None", options: ["None", ...ta.MA_TYPES], group: "Smoothing" },
      lenInput(14, "MA length", "maLength"),
    ],
    plots: [
      { id: "rsi", label: "RSI", color: C.purple },
      { id: "ma", label: "RSI MA", color: C.yellow },
    ],
    hlines: [
      { id: "upper", label: "Overbought", value: 70, color: C.gray, dashed: true },
      { id: "mid", label: "Middle", value: 50, color: alpha(C.gray, 0.5), dashed: true },
      { id: "lower", label: "Oversold", value: 30, color: C.gray, dashed: true },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.purple, 0.08) }],
    compute: (ctx, inp) => {
      const r = ta.rsi(sourceOf(ctx, inp), num(inp, "length"));
      const t = str(inp, "maType");
      return { plots: { rsi: r, ma: t === "None" ? ta.na(ctx.n) : ta.ma(t, r, num(inp, "maLength")) } };
    },
  },
  {
    id: "macd",
    name: "MACD",
    category: "Momentum / oscillators",
    placement: "pane",
    format: 2,
    inputs: [
      lenInput(12, "Fast length", "fast"),
      lenInput(26, "Slow length", "slow"),
      srcInput(),
      lenInput(9, "Signal smoothing", "signal"),
      { id: "oscType", label: "Oscillator MA type", type: "select", default: "EMA", options: ["EMA", "SMA"] },
      { id: "sigType", label: "Signal MA type", type: "select", default: "EMA", options: ["EMA", "SMA"] },
    ],
    plots: [
      { id: "hist", label: "Histogram", color: C.teal, style: "columns" },
      { id: "macd", label: "MACD", color: C.blue },
      { id: "signal", label: "Signal", color: C.orange },
    ],
    hlines: [{ id: "zero", label: "Zero", value: 0, color: alpha(C.gray, 0.5) }],
    compute: (ctx, inp) => {
      const src = sourceOf(ctx, inp);
      const f = ta.ma(str(inp, "oscType"), src, num(inp, "fast"));
      const s = ta.ma(str(inp, "oscType"), src, num(inp, "slow"));
      const macd = ta.sub(f, s);
      const signal = ta.ma(str(inp, "sigType"), macd, num(inp, "signal"));
      const hist = ta.sub(macd, signal);
      const colors: (string | null)[] = new Array(ctx.n).fill(null);
      for (let i = 1; i < ctx.n; i++) {
        const v = hist[i];
        const rising = v > hist[i - 1];
        colors[i] = v >= 0 ? (rising ? "#26A69A" : "#B2DFDB") : rising ? "#FFCDD2" : "#FF5252";
      }
      return { plots: { hist, macd, signal }, colors: { hist: colors } };
    },
  },
  {
    id: "stoch",
    name: "Stochastic",
    short: "Stoch",
    category: "Momentum / oscillators",
    placement: "pane",
    format: 2,
    inputs: [lenInput(14, "%K length", "k"), lenInput(1, "%K smoothing", "smoothK"), lenInput(3, "%D smoothing", "d")],
    plots: [
      { id: "k", label: "%K", color: C.blue },
      { id: "d", label: "%D", color: C.orange },
    ],
    hlines: [
      { id: "upper", label: "Upper band", value: 80, color: C.gray, dashed: true },
      { id: "mid", label: "Middle", value: 50, color: alpha(C.gray, 0.5), dashed: true },
      { id: "lower", label: "Lower band", value: 20, color: C.gray, dashed: true },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.06) }],
    compute: (ctx, inp) => {
      const raw = ta.stoch(ctx.source("close"), ctx.source("high"), ctx.source("low"), num(inp, "k"));
      const k = ta.sma(raw, num(inp, "smoothK"));
      return { plots: { k, d: ta.sma(k, num(inp, "d")) } };
    },
  },
  {
    id: "stochrsi",
    name: "Stochastic RSI",
    short: "Stoch RSI",
    category: "Momentum / oscillators",
    placement: "pane",
    format: 2,
    inputs: [lenInput(3, "K", "k"), lenInput(3, "D", "d"), lenInput(14, "RSI length", "rsiLength"), lenInput(14, "Stochastic length", "stochLength"), srcInput()],
    plots: [
      { id: "k", label: "K", color: C.blue },
      { id: "d", label: "D", color: C.orange },
    ],
    hlines: [
      { id: "upper", label: "Upper band", value: 80, color: C.gray, dashed: true },
      { id: "lower", label: "Lower band", value: 20, color: C.gray, dashed: true },
    ],
    fills: [{ a: "upper", b: "lower", color: alpha(C.blue, 0.06) }],
    compute: (ctx, inp) => {
      const r = ta.rsi(sourceOf(ctx, inp), num(inp, "rsiLength"));
      const k = ta.sma(ta.stoch(r, r, r, num(inp, "stochLength")), num(inp, "k"));
      return { plots: { k, d: ta.sma(k, num(inp, "d")) } };
    },
  },
  {
    id: "fisher",
    name: "Fisher Transform",
    short: "Fisher",
    category: "Momentum / oscillators",
    placement: "pane",
    format: 2,
    inputs: [lenInput(9)],
    plots: [
      { id: "fish", label: "Fisher", color: C.blue },
      { id: "trigger", label: "Trigger", color: C.orange },
    ],
    hlines: [
      { id: "h15", label: "1.5", value: 1.5, color: alpha(C.gray, 0.6), dashed: true },
      { id: "h075", label: "0.75", value: 0.75, color: alpha(C.gray, 0.4), dashed: true },
      { id: "h0", label: "0", value: 0, color: alpha(C.gray, 0.6) },
      { id: "hm075", label: "-0.75", value: -0.75, color: alpha(C.gray, 0.4), dashed: true },
      { id: "hm15", label: "-1.5", value: -1.5, color: alpha(C.gray, 0.6), dashed: true },
    ],
    compute: (ctx, inp) => {
      const f = fisher(ctx.source("hl2"), num(inp, "length"));
      return { plots: { fish: f.fish, trigger: f.trigger } };
    },
  },
];

// ------------------------------------------------------------------ batch 2

const M = "Momentum / oscillators";

const zero = (id = "zero") => ({ id, label: "Zero", value: 0, color: alpha(C.gray, 0.5) });
const band = (id: string, label: string, value: number) => ({ id, label, value, color: C.gray, dashed: true });

/** Single-line oscillator from a function of the context. */
function osc(id: string, name: string, short: string, inputs: IndicatorDef["inputs"], fn: (ctx: ComputeContext, inp: Inputs) => Float64Array, opts: Partial<IndicatorDef> = {}): IndicatorDef {
  return {
    id,
    name,
    short,
    category: M,
    placement: "pane",
    format: 2,
    inputs,
    plots: [{ id: "v", label: short, color: C.blue }],
    compute: (ctx, inp) => ({ plots: { v: fn(ctx, inp) } }),
    ...opts,
  };
}

/** Histogram colors: strong/weak shades by sign and rising/falling. */
function histColors(h: Float64Array): (string | null)[] {
  return Array.from(h, (v, i) => {
    if (v !== v) return null;
    const rising = i > 0 && v > h[i - 1];
    return v >= 0 ? (rising ? "#26A69A" : "#B2DFDB") : rising ? "#FFCDD2" : "#FF5252";
  });
}

/** Bars of history RCI is computed over (older bars stay empty, as with TradingView's bar limit). */
const RCI_MAX_BARS = 20000;

/** Spearman rank correlation of price vs time (RCI), in -100..100. Tied prices share an average rank. */
function rci(src: Float64Array, len: number): Float64Array {
  const n = src.length;
  const out = ta.na(n);
  const sorted = new Float64Array(len);
  const denom = len * (len * len - 1);
  const upper = (v: number) => {
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (sorted[m] <= v) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  const lower = (v: number) => {
    let lo = 0;
    let hi = len;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (sorted[m] < v) lo = m + 1;
      else hi = m;
    }
    return lo;
  };
  for (let i = Math.max(len - 1, n - RCI_MAX_BARS); i < n; i++) {
    let ok = true;
    for (let k = 0; k < len; k++) {
      const v = src[i - len + 1 + k];
      if (v !== v) {
        ok = false;
        break;
      }
      sorted[k] = v;
    }
    if (!ok) continue;
    sorted.sort();
    let d2 = 0;
    for (let k = 0; k < len; k++) {
      const v = src[i - len + 1 + k];
      const lb = lower(v);
      const ub = upper(v);
      const priceRank = len - ub + (ub - lb + 1) / 2; // descending rank, ties averaged
      const timeRank = len - k; // newest bar = rank 1
      d2 += (timeRank - priceRank) ** 2;
    }
    out[i] = (1 - (6 * d2) / denom) * 100;
  }
  return out;
}

/** Smoothing with alpha = 2/len (DecisionPoint style). */
function dpSmooth(src: Float64Array, len: number): Float64Array {
  const a = 2 / len;
  const out = ta.na(src.length);
  let prev = NaN;
  for (let i = 0; i < src.length; i++) {
    if (src[i] !== src[i]) continue;
    prev = prev === prev ? prev + a * (src[i] - prev) : src[i];
    out[i] = prev;
  }
  return out;
}

MOMENTUM.push(
  osc("cci", "Commodity Channel Index (CCI)", "CCI", [lenInput(20), srcInput("hlc3")], (ctx, inp) => ta.cci(sourceOf(ctx, inp), num(inp, "length")), {
    hlines: [band("u", "Upper band", 100), zero(), band("l", "Lower band", -100)],
    fills: [{ a: "u", b: "l", color: alpha(C.blue, 0.06) }],
  }),
  osc(
    "willr",
    "Williams %R",
    "%R",
    [lenInput(14), srcInput()],
    (ctx, inp) => {
      const len = num(inp, "length");
      const hh = ta.highest(ctx.source("high"), len);
      const ll = ta.lowest(ctx.source("low"), len);
      const s = sourceOf(ctx, inp);
      return Float64Array.from(s, (v, i) => (hh[i] - ll[i] > 0 ? (100 * (v - hh[i])) / (hh[i] - ll[i]) : NaN));
    },
    { plots: [{ id: "v", label: "%R", color: C.purple }], hlines: [band("u", "Upper band", -20), band("m", "Middle", -50), band("l", "Lower band", -80)], fills: [{ a: "u", b: "l", color: alpha(C.purple, 0.06) }] },
  ),
  osc("momentum", "Momentum", "Mom", [lenInput(10), srcInput()], (ctx, inp) => ta.change(sourceOf(ctx, inp), num(inp, "length")), { hlines: [zero()] }),
  osc("roc", "Rate of Change (ROC)", "ROC", [lenInput(9), srcInput()], (ctx, inp) => ta.roc(sourceOf(ctx, inp), num(inp, "length")), { hlines: [zero()] }),
  {
    id: "ao",
    name: "Awesome Oscillator (AO)",
    short: "AO",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [],
    plots: [{ id: "ao", label: "AO", color: C.green, style: "columns" }],
    hlines: [zero()],
    compute: (ctx) => {
      const hl2 = ctx.source("hl2");
      const ao = ta.sub(ta.sma(hl2, 5), ta.sma(hl2, 34));
      return { plots: { ao }, colors: { ao: Array.from(ao, (v, i) => (i > 0 && v >= ao[i - 1] ? "#26A69A" : "#EF5350")) } };
    },
  },
  {
    id: "ac",
    name: "Accelerator Oscillator (AC)",
    short: "AC",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [],
    plots: [{ id: "ac", label: "AC", color: C.green, style: "columns" }],
    hlines: [zero()],
    compute: (ctx) => {
      const hl2 = ctx.source("hl2");
      const ao = ta.sub(ta.sma(hl2, 5), ta.sma(hl2, 34));
      const ac = ta.sub(ao, ta.sma(ao, 5));
      return { plots: { ac }, colors: { ac: Array.from(ac, (v, i) => (i > 0 && v >= ac[i - 1] ? "#26A69A" : "#EF5350")) } };
    },
  },
  osc(
    "uo",
    "Ultimate Oscillator (UO)",
    "UO",
    [lenInput(7, "Fast length", "fast"), lenInput(14, "Middle length", "mid"), lenInput(28, "Slow length", "slow")],
    (ctx, inp) => {
      const { n } = ctx;
      const h = ctx.source("high");
      const l = ctx.source("low");
      const c = ctx.source("close");
      const bp = ta.na(n);
      const tr = ta.na(n);
      for (let i = 1; i < n; i++) {
        const lo = Math.min(l[i], c[i - 1]);
        bp[i] = c[i] - lo;
        tr[i] = Math.max(h[i], c[i - 1]) - lo;
      }
      const avg = (len: number) => {
        const a = ta.sum(bp, len);
        const b = ta.sum(tr, len);
        return Float64Array.from(a, (v, i) => (b[i] > 0 ? v / b[i] : NaN));
      };
      const a7 = avg(num(inp, "fast"));
      const a14 = avg(num(inp, "mid"));
      const a28 = avg(num(inp, "slow"));
      return Float64Array.from(a7, (v, i) => (100 * (4 * v + 2 * a14[i] + a28[i])) / 7);
    },
    { plots: [{ id: "v", label: "UO", color: C.red }], hlines: [band("u", "Upper", 70), band("l", "Lower", 30)] },
  ),
  osc(
    "trix",
    "TRIX",
    "TRIX",
    [lenInput(18)],
    (ctx, inp) => {
      const len = num(inp, "length");
      const lc = Float64Array.from(ctx.source("close"), (v) => Math.log(v));
      return ta.scale(ta.change(ta.ema(ta.ema(ta.ema(lc, len), len), len)), 10000);
    },
    { plots: [{ id: "v", label: "TRIX", color: C.red }], hlines: [zero()], format: 3 },
  ),
  {
    id: "tsi",
    name: "True Strength Index (TSI)",
    short: "TSI",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [lenInput(25, "Long length", "long"), lenInput(13, "Short length", "short"), lenInput(13, "Signal length", "signal"), srcInput()],
    plots: [
      { id: "tsi", label: "TSI", color: C.blue },
      { id: "signal", label: "Signal", color: C.red },
    ],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const t = ta.scale(ta.tsi(sourceOf(ctx, inp), num(inp, "short"), num(inp, "long")), 100);
      return { plots: { tsi: t, signal: ta.ema(t, num(inp, "signal")) } };
    },
  },
  {
    id: "kst",
    name: "Know Sure Thing (KST)",
    short: "KST",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [
      lenInput(10, "ROC length 1", "r1"),
      lenInput(15, "ROC length 2", "r2"),
      lenInput(20, "ROC length 3", "r3"),
      lenInput(30, "ROC length 4", "r4"),
      lenInput(10, "SMA length 1", "s1"),
      lenInput(10, "SMA length 2", "s2"),
      lenInput(10, "SMA length 3", "s3"),
      lenInput(15, "SMA length 4", "s4"),
      lenInput(9, "Signal length", "sig"),
    ],
    plots: [
      { id: "kst", label: "KST", color: "#089981" },
      { id: "signal", label: "Signal", color: C.red },
    ],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const part = (k: number) => ta.scale(ta.sma(ta.roc(c, num(inp, `r${k}`)), num(inp, `s${k}`)), k);
      const kst = ta.add(ta.add(part(1), part(2)), ta.add(part(3), part(4)));
      return { plots: { kst, signal: ta.sma(kst, num(inp, "sig")) } };
    },
  },
  osc(
    "coppock",
    "Coppock Curve",
    "Coppock",
    [lenInput(10, "WMA length", "wma"), lenInput(14, "Long ROC length", "long"), lenInput(11, "Short ROC length", "short"), srcInput()],
    (ctx, inp) => {
      const s = sourceOf(ctx, inp);
      return ta.wma(ta.add(ta.roc(s, num(inp, "long")), ta.roc(s, num(inp, "short"))), num(inp, "wma"));
    },
    { hlines: [zero()] },
  ),
  {
    id: "ppo",
    name: "Percentage Price Oscillator (PPO)",
    short: "PPO",
    category: M,
    placement: "pane",
    format: 3,
    inputs: [lenInput(12, "Fast length", "fast"), lenInput(26, "Slow length", "slow"), lenInput(9, "Signal length", "signal"), srcInput()],
    plots: [
      { id: "hist", label: "Histogram", color: C.teal, style: "columns" },
      { id: "ppo", label: "PPO", color: C.blue },
      { id: "signal", label: "Signal", color: C.orange },
    ],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const s = sourceOf(ctx, inp);
      const f = ta.ema(s, num(inp, "fast"));
      const sl = ta.ema(s, num(inp, "slow"));
      const ppo = Float64Array.from(f, (v, i) => ((v - sl[i]) / sl[i]) * 100);
      const signal = ta.ema(ppo, num(inp, "signal"));
      const hist = ta.sub(ppo, signal);
      return { plots: { hist, ppo, signal }, colors: { hist: histColors(hist) } };
    },
  },
  osc(
    "price-osc",
    "Price Oscillator",
    "PO",
    [lenInput(10, "Short length", "short"), lenInput(21, "Long length", "long"), { id: "exp", label: "Exponential MA", type: "bool", default: false }, srcInput()],
    (ctx, inp) => {
      const s = sourceOf(ctx, inp);
      const f = (len: number) => (inp.exp ? ta.ema(s, len) : ta.sma(s, len));
      const a = f(num(inp, "short"));
      const b = f(num(inp, "long"));
      return Float64Array.from(a, (v, i) => ((v - b[i]) / b[i]) * 100);
    },
    { hlines: [zero()], format: 3 },
  ),
  osc(
    "dpo",
    "Detrended Price Oscillator (DPO)",
    "DPO",
    [lenInput(21), { id: "centered", label: "Centered", type: "bool", default: false }],
    (ctx, inp) => {
      const len = num(inp, "length");
      const c = ctx.source("close");
      const ma = ta.sma(c, len);
      const back = Math.floor(len / 2) + 1;
      if (inp.centered) return Float64Array.from(c, (_, i) => (i + back < c.length ? c[i] - ma[i + back] : NaN));
      return Float64Array.from(c, (v, i) => (i >= back ? v - ma[i - back] : NaN));
    },
    { hlines: [zero()] },
  ),
  osc("cmo", "Chande Momentum Oscillator (CMO)", "CMO", [lenInput(9), srcInput()], (ctx, inp) => ta.cmo(sourceOf(ctx, inp), num(inp, "length")), {
    hlines: [band("u", "Upper", 50), zero(), band("l", "Lower", -50)],
  }),
  osc(
    "crsi",
    "Connors RSI (CRSI)",
    "CRSI",
    [lenInput(3, "RSI length", "rsi"), lenInput(2, "Up/down length", "streak"), lenInput(100, "ROC length", "roc")],
    (ctx, inp) => {
      const c = ctx.source("close");
      const n = ctx.n;
      const streak = new Float64Array(n);
      for (let i = 1; i < n; i++) {
        if (c[i] > c[i - 1]) streak[i] = streak[i - 1] > 0 ? streak[i - 1] + 1 : 1;
        else if (c[i] < c[i - 1]) streak[i] = streak[i - 1] < 0 ? streak[i - 1] - 1 : -1;
        else streak[i] = 0;
      }
      const a = ta.rsi(c, num(inp, "rsi"));
      const b = ta.rsi(streak, num(inp, "streak"));
      const pr = ta.percentrank(ta.roc(c, 1), num(inp, "roc"));
      return Float64Array.from(a, (v, i) => (v + b[i] + pr[i]) / 3);
    },
    { hlines: [band("u", "Upper", 70), band("l", "Lower", 30)], fills: [{ a: "u", b: "l", color: alpha(C.blue, 0.06) }] },
  ),
  {
    id: "rvi",
    name: "Relative Vigor Index (RVI)",
    short: "RVGI",
    category: M,
    placement: "pane",
    format: 3,
    inputs: [lenInput(10)],
    plots: [
      { id: "rvi", label: "RVGI", color: "#089981" },
      { id: "signal", label: "Signal", color: C.red },
    ],
    compute: (ctx, inp) => {
      const len = num(inp, "length");
      const co = ta.swma(ta.sub(ctx.source("close"), ctx.source("open")));
      const hl = ta.swma(ta.sub(ctx.source("high"), ctx.source("low")));
      const a = ta.sum(co, len);
      const b = ta.sum(hl, len);
      const rvi = Float64Array.from(a, (v, i) => (b[i] !== 0 ? v / b[i] : NaN));
      return { plots: { rvi, signal: ta.swma(rvi) } };
    },
  },
  {
    id: "smi",
    name: "Stochastic Momentum Index (SMI)",
    short: "SMI",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "%K length", "k"), lenInput(3, "%D length", "d"), lenInput(3, "EMA length", "e")],
    plots: [
      { id: "smi", label: "SMI", color: C.blue },
      { id: "ema", label: "SMI EMA", color: C.orange },
    ],
    hlines: [band("u", "Overbought", 40), zero(), band("l", "Oversold", -40)],
    compute: (ctx, inp) => {
      const k = num(inp, "k");
      const d = num(inp, "d");
      const hh = ta.highest(ctx.source("high"), k);
      const ll = ta.lowest(ctx.source("low"), k);
      const c = ctx.source("close");
      const hlr = ta.sub(hh, ll);
      const rel = Float64Array.from(c, (v, i) => v - (hh[i] + ll[i]) / 2);
      const ee = (x: Float64Array) => ta.ema(ta.ema(x, d), d);
      const a = ee(rel);
      const b = ee(hlr);
      const smi = Float64Array.from(a, (v, i) => (b[i] !== 0 ? (200 * v) / b[i] : NaN));
      return { plots: { smi, ema: ta.ema(smi, num(inp, "e")) } };
    },
  },
  {
    id: "smii",
    name: "SMI Ergodic Indicator",
    short: "SMII",
    category: M,
    placement: "pane",
    format: 3,
    inputs: [lenInput(20, "Long length", "long"), lenInput(5, "Short length", "short"), lenInput(5, "Signal length", "signal")],
    plots: [
      { id: "smi", label: "SMI", color: C.blue },
      { id: "signal", label: "Signal", color: C.orange },
    ],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const erg = ta.tsi(ctx.source("close"), num(inp, "short"), num(inp, "long"));
      return { plots: { smi: erg, signal: ta.ema(erg, num(inp, "signal")) } };
    },
  },
  {
    id: "smio",
    name: "SMI Ergodic Oscillator",
    short: "SMIO",
    category: M,
    placement: "pane",
    format: 3,
    inputs: [lenInput(20, "Long length", "long"), lenInput(5, "Short length", "short"), lenInput(5, "Signal length", "signal")],
    plots: [{ id: "osc", label: "SMIO", color: C.red, style: "histogram", width: 2 }],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const erg = ta.tsi(ctx.source("close"), num(inp, "short"), num(inp, "long"));
      const o = ta.sub(erg, ta.ema(erg, num(inp, "signal")));
      return { plots: { osc: o }, colors: { osc: histColors(o) } };
    },
  },
  osc(
    "bop",
    "Balance of Power (BOP)",
    "BOP",
    [],
    (ctx) => {
      const { open: o, high: h, low: l, close: c } = ctx.bars;
      return Float64Array.from({ length: ctx.n }, (_, i) => (h[i] > l[i] ? (c[i] - o[i]) / (h[i] - l[i]) : 0));
    },
    { plots: [{ id: "v", label: "BOP", color: C.red, style: "columns" }], hlines: [zero()], format: 3 },
  ),
  {
    id: "bbp",
    name: "Bull Bear Power",
    short: "BBPower",
    category: M,
    placement: "pane",
    format: "price",
    inputs: [lenInput(13)],
    plots: [{ id: "v", label: "BBPower", color: C.teal, style: "columns" }],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const e = ta.ema(ctx.source("close"), num(inp, "length"));
      const h = ctx.source("high");
      const l = ctx.source("low");
      const v = Float64Array.from(e, (x, i) => h[i] - x + (l[i] - x));
      return { plots: { v }, colors: { v: histColors(v) } };
    },
  },
  {
    id: "special-k",
    name: "Pring's Special K",
    short: "Special K",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [lenInput(100, "Signal length", "signal")],
    plots: [
      { id: "k", label: "Special K", color: C.blue },
      { id: "signal", label: "Signal", color: C.orange },
    ],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const rocs = [10, 15, 20, 30, 40, 65, 75, 100, 195, 265, 390, 530];
      const smas = [10, 10, 10, 15, 50, 65, 75, 100, 130, 130, 130, 195];
      let k: ta.Series = new Float64Array(ctx.n);
      rocs.forEach((r, j) => (k = ta.add(k, ta.scale(ta.sma(ta.roc(c, r), smas[j]), (j % 4) + 1))));
      return { plots: { k, signal: ta.sma(k, num(inp, "signal")) } };
    },
  },
  {
    id: "pmo",
    name: "Price Momentum Oscillator (PMO)",
    short: "PMO",
    category: M,
    placement: "pane",
    format: 3,
    inputs: [lenInput(35, "First smoothing", "s1"), lenInput(20, "Second smoothing", "s2"), lenInput(10, "Signal length", "signal")],
    plots: [
      { id: "pmo", label: "PMO", color: C.blue },
      { id: "signal", label: "Signal", color: C.orange },
    ],
    hlines: [zero()],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const r = Float64Array.from(c, (v, i) => (i > 0 ? (v / c[i - 1] - 1) * 100 : NaN));
      const pmo = dpSmooth(ta.scale(dpSmooth(r, num(inp, "s1")), 10), num(inp, "s2"));
      return { plots: { pmo, signal: ta.ema(pmo, num(inp, "signal")) } };
    },
  },
  osc("rci", "Rank Correlation Index (RCI)", "RCI", [lenInput(9), srcInput()], (ctx, inp) => rci(sourceOf(ctx, inp), num(inp, "length")), {
    hlines: [band("u", "Upper band", 80), zero(), band("l", "Lower band", -80)],
  }),
  {
    id: "rci-ribbon",
    name: "RCI Ribbon",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "Short length", "a"), lenInput(30, "Middle length", "b"), lenInput(50, "Long length", "c"), srcInput()],
    plots: [
      { id: "a", label: "Short RCI", color: C.red },
      { id: "b", label: "Middle RCI", color: C.blue },
      { id: "c", label: "Long RCI", color: "#089981" },
    ],
    hlines: [band("u", "Upper band", 80), zero(), band("l", "Lower band", -80)],
    compute: (ctx, inp) => {
      const s = sourceOf(ctx, inp);
      return { plots: { a: rci(s, num(inp, "a")), b: rci(s, num(inp, "b")), c: rci(s, num(inp, "c")) } };
    },
  },
  {
    id: "woodies-cci",
    name: "Woodies CCI",
    category: M,
    placement: "pane",
    format: 1,
    inputs: [lenInput(14, "CCI length", "cci"), lenInput(6, "Turbo CCI length", "turbo")],
    plots: [
      { id: "hist", label: "CCI histogram", color: C.gray, style: "columns" },
      { id: "cci", label: "CCI", color: C.teal },
      { id: "turbo", label: "Turbo CCI", color: C.orange },
    ],
    hlines: [band("u2", "200", 200), band("u", "100", 100), zero(), band("l", "-100", -100), band("l2", "-200", -200)],
    compute: (ctx, inp) => {
      const tp = ctx.source("hlc3");
      const c = ta.cci(tp, num(inp, "cci"));
      // Woodies coloring: 6+ bars on one side of zero = trend color, otherwise gray.
      const colors = new Array<string | null>(ctx.n).fill(null);
      let run = 0;
      for (let i = 0; i < ctx.n; i++) {
        if (c[i] !== c[i]) continue;
        run = c[i] >= 0 ? (run > 0 ? run + 1 : 1) : run < 0 ? run - 1 : -1;
        colors[i] = run >= 6 ? alpha("#26A69A", 0.6) : run <= -6 ? alpha("#EF5350", 0.6) : alpha(C.gray, 0.5);
      }
      return { plots: { hist: Float64Array.from(c), cci: c, turbo: ta.cci(tp, num(inp, "turbo")) }, colors: { hist: colors } };
    },
  },
  {
    id: "rsi-divergence",
    name: "RSI Divergence",
    short: "RSI Div",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [lenInput(14, "RSI length", "length"), srcInput(), lenInput(5, "Pivot lookback right", "right"), lenInput(5, "Pivot lookback left", "left"), lenInput(60, "Max bars between pivots", "maxRange"), lenInput(5, "Min bars between pivots", "minRange")],
    plots: [{ id: "rsi", label: "RSI", color: C.purple }],
    hlines: [band("u", "Overbought", 70), band("m", "Middle", 50), band("l", "Oversold", 30)],
    fills: [{ a: "u", b: "l", color: alpha(C.purple, 0.06) }],
    compute: (ctx, inp) => {
      const r = ta.rsi(sourceOf(ctx, inp), num(inp, "length"));
      const L = num(inp, "left");
      const R = num(inp, "right");
      const maxR = num(inp, "maxRange");
      const minR = num(inp, "minRange");
      const lines: Line[] = [];
      const labels: Label[] = [];
      const check = (pv: ta.Pivot[], price: Float64Array, bull: boolean) => {
        for (let k = 1; k < pv.length; k++) {
          const a = pv[k - 1];
          const b = pv[k];
          const gap = b.i - a.i;
          if (gap < minR || gap > maxR) continue;
          const priceDiv = bull ? price[b.i] < price[a.i] : price[b.i] > price[a.i];
          const oscDiv = bull ? b.value > a.value : b.value < a.value;
          if (priceDiv && oscDiv) {
            const color = bull ? C.green : C.red;
            lines.push({ i1: a.i, p1: a.value, i2: b.i, p2: b.value, color, width: 2 });
            labels.push({ i: b.i, price: b.value, text: bull ? "Bull" : "Bear", color, position: bull ? "below" : "above" });
          }
        }
      };
      check(ta.pivots(r, L, R, false), ctx.source("low"), true);
      check(ta.pivots(r, L, R, true), ctx.source("high"), false);
      return { plots: { rsi: r }, lines, labels };
    },
  },
  {
    id: "squeeze-momentum",
    name: "Squeeze Momentum",
    short: "SQZMOM",
    category: M,
    placement: "pane",
    format: "price",
    inputs: [lenInput(20, "BB length", "bbLen"), { id: "bbMult", label: "BB multiplier", type: "float", default: 2, step: 0.1 }, lenInput(20, "KC length", "kcLen"), { id: "kcMult", label: "KC multiplier", type: "float", default: 1.5, step: 0.1 }],
    plots: [
      { id: "val", label: "Momentum", color: C.green, style: "columns" },
      { id: "sqz", label: "Squeeze", color: C.gray, style: "cross", width: 2 },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const c = ctx.source("close");
      const h = ctx.source("high");
      const l = ctx.source("low");
      const bbLen = num(inp, "bbLen");
      const kcLen = num(inp, "kcLen");
      const basis = ta.sma(c, bbLen);
      const dev = ta.scale(ta.stdev(c, bbLen), num(inp, "bbMult"));
      const ma = ta.sma(c, kcLen);
      const rng = ta.scale(ta.sma(ta.trueRange(h, l, c), kcLen), num(inp, "kcMult"));
      const hh = ta.highest(h, kcLen);
      const ll = ta.lowest(l, kcLen);
      const x = Float64Array.from(c, (v, i) => v - ((hh[i] + ll[i]) / 2 + ma[i]) / 2);
      const val = ta.linreg(x, kcLen, 0);
      const sqz = new Float64Array(n);
      const vc = new Array<string | null>(n).fill(null);
      const sc = new Array<string | null>(n).fill(null);
      for (let i = 0; i < n; i++) {
        const on = basis[i] - dev[i] > ma[i] - rng[i] && basis[i] + dev[i] < ma[i] + rng[i];
        const off = basis[i] - dev[i] < ma[i] - rng[i] && basis[i] + dev[i] > ma[i] + rng[i];
        sc[i] = on ? "#EF5350" : off ? "#787B86" : "#2962FF";
        const v = val[i];
        const up = i > 0 && v > val[i - 1];
        vc[i] = v > 0 ? (up ? "#00E676" : "#1B5E20") : up ? "#B71C1C" : "#FF1744";
      }
      return { plots: { val, sqz }, colors: { val: vc, sqz: sc } };
    },
  },
  {
    id: "wavetrend",
    name: "WaveTrend",
    short: "WT",
    category: M,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "Channel length", "n1"), lenInput(21, "Average length", "n2")],
    plots: [
      { id: "diff", label: "WT1 - WT2", color: alpha(C.blue, 0.4), style: "area" },
      { id: "wt1", label: "WT1", color: "#26A69A" },
      { id: "wt2", label: "WT2", color: "#EF5350" },
    ],
    hlines: [band("ob1", "Overbought 1", 60), band("ob2", "Overbought 2", 53), zero(), band("os2", "Oversold 2", -53), band("os1", "Oversold 1", -60)],
    compute: (ctx, inp) => {
      const ap = ctx.source("hlc3");
      const esa = ta.ema(ap, num(inp, "n1"));
      const d = ta.ema(Float64Array.from(ap, (v, i) => Math.abs(v - esa[i])), num(inp, "n1"));
      const ci = Float64Array.from(ap, (v, i) => (d[i] > 0 ? (v - esa[i]) / (0.015 * d[i]) : NaN));
      const wt1 = ta.ema(ci, num(inp, "n2"));
      const wt2 = ta.sma(wt1, 4);
      return { plots: { diff: ta.sub(wt1, wt2), wt1, wt2 } };
    },
  },
  osc(
    "laguerre-rsi",
    "Laguerre RSI",
    "LRSI",
    [{ id: "gamma", label: "Gamma", type: "float", default: 0.5, step: 0.05, min: 0, max: 0.99 }, srcInput()],
    (ctx, inp) => {
      const g = num(inp, "gamma");
      const src = sourceOf(ctx, inp);
      const out = ta.na(ctx.n);
      let l0 = src[0];
      let l1 = src[0];
      let l2 = src[0];
      let l3 = src[0];
      for (let i = 0; i < ctx.n; i++) {
        const p0 = l0;
        const p1 = l1;
        const p2 = l2;
        l0 = (1 - g) * src[i] + g * p0;
        l1 = -g * l0 + p0 + g * p1;
        l2 = -g * l1 + p1 + g * p2;
        l3 = -g * l2 + p2 + g * l3;
        let cu = 0;
        let cd = 0;
        if (l0 >= l1) cu += l0 - l1;
        else cd += l1 - l0;
        if (l1 >= l2) cu += l1 - l2;
        else cd += l2 - l1;
        if (l2 >= l3) cu += l2 - l3;
        else cd += l3 - l2;
        if (i > 3) out[i] = cu + cd === 0 ? 0 : cu / (cu + cd);
      }
      return out;
    },
    { plots: [{ id: "v", label: "LRSI", color: C.purple }], hlines: [band("u", "Upper", 0.8), band("l", "Lower", 0.2)], format: 3 },
  ),
);
