import * as ta from "../ta";
import type { IndicatorDef, Marker } from "../types";
import { STOCK, setAlpha, themed } from "../../chart/theme";
import { C, alpha, bool, flipLabels, labelsInput, lenInput, num, sourceOf, srcInput } from "../util";

/** +DI, -DI and ADX (Wilder), as TradingView's DMI. */
export function dmi(h: Float64Array, l: Float64Array, c: Float64Array, len: number, adxLen: number) {
  const n = h.length;
  const plusDM = ta.na(n);
  const minusDM = ta.na(n);
  for (let i = 1; i < n; i++) {
    const up = h[i] - h[i - 1];
    const dn = l[i - 1] - l[i];
    plusDM[i] = up > dn && up > 0 ? up : 0;
    minusDM[i] = dn > up && dn > 0 ? dn : 0;
  }
  const tr = ta.rma(ta.trueRange(h, l, c), len);
  const p = ta.rma(plusDM, len);
  const m = ta.rma(minusDM, len);
  const plus = ta.na(n);
  const minus = ta.na(n);
  const dx = ta.na(n);
  for (let i = 0; i < n; i++) {
    if (!(tr[i] > 0)) continue;
    plus[i] = (100 * p[i]) / tr[i];
    minus[i] = (100 * m[i]) / tr[i];
    const s = plus[i] + minus[i];
    dx[i] = s === 0 ? 0 : (100 * Math.abs(plus[i] - minus[i])) / s;
  }
  return { plus, minus, adx: ta.rma(dx, adxLen) };
}

/** Supertrend (ta.supertrend). dir: 1 = uptrend, -1 = downtrend. */
export function supertrend(h: Float64Array, l: Float64Array, c: Float64Array, src: Float64Array, factor: number, atrLen: number) {
  const n = h.length;
  const a = ta.atr(h, l, c, atrLen);
  const line = ta.na(n);
  const dir = new Int8Array(n);
  let upper = NaN;
  let lower = NaN;
  let prevSt = NaN;
  for (let i = 0; i < n; i++) {
    if (a[i] !== a[i]) continue;
    let ub = src[i] + factor * a[i];
    let lb = src[i] - factor * a[i];
    const prevUpper = upper;
    const prevLower = lower;
    const pc = c[i - 1];
    if (prevLower === prevLower && !(lb > prevLower || pc < prevLower)) lb = prevLower;
    if (prevUpper === prevUpper && !(ub < prevUpper || pc > prevUpper)) ub = prevUpper;
    let d: number;
    if (prevSt !== prevSt) d = -1;
    else if (prevSt === prevUpper) d = c[i] > ub ? 1 : -1;
    else d = c[i] < lb ? -1 : 1;
    upper = ub;
    lower = lb;
    prevSt = d === 1 ? lb : ub;
    line[i] = prevSt;
    dir[i] = d;
  }
  return { line, dir };
}

export const TREND: IndicatorDef[] = [
  {
    id: "supertrend",
    name: "Supertrend",
    category: "Trend",
    placement: "overlay",
    format: "price",
    inputs: [lenInput(10, "ATR length", "atrLength"), { id: "factor", label: "Factor", type: "float", default: 3, step: 0.1, min: 0.1 }, labelsInput],
    plots: [
      { id: "up", label: "Up trend", color: C.green, width: 2 },
      { id: "down", label: "Down trend", color: C.red, width: 2 },
    ],
    compute: (ctx, inp) => {
      const st = supertrend(ctx.source("high"), ctx.source("low"), ctx.source("close"), ctx.source("hl2"), num(inp, "factor"), num(inp, "atrLength"));
      const up = ta.na(ctx.n);
      const down = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) {
        if (st.dir[i] === 1) up[i] = st.line[i];
        else if (st.dir[i] === -1) down[i] = st.line[i];
      }
      return { plots: { up, down }, labels: bool(inp, "labels") ? flipLabels(ctx, st.dir) : undefined };
    },
  },
  {
    id: "adx",
    name: "Average Directional Index (ADX)",
    short: "ADX",
    category: "Trend",
    placement: "pane",
    format: 2,
    inputs: [lenInput(14, "ADX smoothing", "adxLength"), lenInput(14, "DI length", "diLength")],
    plots: [{ id: "adx", label: "ADX", color: C.red }],
    hlines: [{ id: "h25", label: "Trend threshold", value: 25, color: C.gray, dashed: true }],
    compute: (ctx, inp) => ({ plots: { adx: dmi(ctx.source("high"), ctx.source("low"), ctx.source("close"), num(inp, "diLength"), num(inp, "adxLength")).adx } }),
  },
  {
    id: "dmi",
    name: "Directional Movement Index (DMI)",
    short: "DMI",
    category: "Trend",
    placement: "pane",
    format: 2,
    inputs: [lenInput(14, "ADX smoothing", "adxLength"), lenInput(14, "DI length", "diLength")],
    plots: [
      { id: "adx", label: "ADX", color: C.red },
      { id: "plus", label: "+DI", color: C.blue },
      { id: "minus", label: "-DI", color: C.orange },
    ],
    compute: (ctx, inp) => {
      const d = dmi(ctx.source("high"), ctx.source("low"), ctx.source("close"), num(inp, "diLength"), num(inp, "adxLength"));
      return { plots: { adx: d.adx, plus: d.plus, minus: d.minus } };
    },
  },
];

// ------------------------------------------------------------------ batch 2

const T = "Trend";

function donchianMid(h: Float64Array, l: Float64Array, len: number): Float64Array {
  return ta.scale(ta.add(ta.highest(h, len), ta.lowest(l, len)), 0.5);
}

/** Splits a stop line into long/short plots by direction. */
function splitByDir(line: Float64Array, dir: Int8Array) {
  const up = ta.na(line.length);
  const dn = ta.na(line.length);
  for (let i = 0; i < line.length; i++) {
    if (dir[i] === 1) up[i] = line[i];
    else if (dir[i] === -1) dn[i] = line[i];
  }
  return { up, dn };
}

TREND.push(
  {
    id: "psar",
    name: "Parabolic SAR",
    short: "SAR",
    category: T,
    placement: "overlay",
    format: "price",
    inputs: [
      { id: "start", label: "Start", type: "float", default: 0.02, step: 0.01 },
      { id: "inc", label: "Increment", type: "float", default: 0.02, step: 0.01 },
      { id: "max", label: "Max value", type: "float", default: 0.2, step: 0.01 },
    ],
    plots: [{ id: "sar", label: "SAR", color: C.blue, style: "cross", width: 1 }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const h = ctx.source("high");
      const l = ctx.source("low");
      const c = ctx.source("close");
      const start = num(inp, "start");
      const inc = num(inp, "inc");
      const mx = num(inp, "max");
      const sar = ta.na(n);
      const colors = new Array<string | null>(n).fill(null);
      if (n < 3) return { plots: { sar } };
      let up = c[1] >= c[0];
      let s = up ? l[0] : h[0];
      let ep = up ? h[1] : l[1];
      let af = start;
      for (let i = 2; i < n; i++) {
        s = s + af * (ep - s);
        if (up) {
          s = Math.min(s, l[i - 1], l[i - 2]);
          if (l[i] < s) {
            up = false;
            s = ep;
            ep = l[i];
            af = start;
          } else if (h[i] > ep) {
            ep = h[i];
            af = Math.min(af + inc, mx);
          }
        } else {
          s = Math.max(s, h[i - 1], h[i - 2]);
          if (h[i] > s) {
            up = true;
            s = ep;
            ep = h[i];
            af = start;
          } else if (l[i] < ep) {
            ep = l[i];
            af = Math.min(af + inc, mx);
          }
        }
        sar[i] = s;
        colors[i] = up ? C.green : C.red;
      }
      return { plots: { sar }, colors: { sar: colors } };
    },
  },
  {
    id: "ichimoku",
    name: "Ichimoku Cloud",
    short: "Ichimoku",
    category: T,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(9, "Conversion line length", "conv"), lenInput(26, "Base line length", "base"), lenInput(52, "Leading span B length", "spanB"), lenInput(26, "Lagging span", "disp")],
    plots: [
      { id: "conv", label: "Conversion line", color: C.blue },
      { id: "base", label: "Base line", color: "#B71C1C" },
      { id: "lag", label: "Lagging span", color: "#43A047" },
      { id: "a", label: "Leading span A", color: "#A5D6A7" },
      { id: "b", label: "Leading span B", color: "#EF9A9A" },
    ],
    fills: [{ a: "a", b: "b", color: alpha("#43A047", 0.1) }],
    compute: (ctx, inp) => {
      const h = ctx.source("high");
      const l = ctx.source("low");
      const conv = donchianMid(h, l, num(inp, "conv"));
      const base = donchianMid(h, l, num(inp, "base"));
      const a = ta.scale(ta.add(conv, base), 0.5);
      const b = donchianMid(h, l, num(inp, "spanB"));
      const d = num(inp, "disp") - 1;
      const bull = alpha("#43A047", 0.1);
      const bear = alpha("#EF5350", 0.1);
      const fill = Array.from(a, (v, i) => (v === v && b[i] === b[i] ? (v >= b[i] ? bull : bear) : null));
      return {
        plots: { conv, base, lag: Float64Array.from(ctx.source("close")), a, b },
        offsets: { lag: -d, a: d, b: d },
        fillColors: { 0: fill },
      };
    },
  },
  {
    id: "aroon",
    name: "Aroon",
    category: T,
    placement: "pane",
    format: 2,
    inputs: [lenInput(14)],
    plots: [
      { id: "up", label: "Aroon Up", color: C.orange },
      { id: "down", label: "Aroon Down", color: C.blue },
    ],
    compute: (ctx, inp) => {
      const len = num(inp, "length");
      const sh = ta.barsSinceExtreme(ctx.source("high"), len, true);
      const sl = ta.barsSinceExtreme(ctx.source("low"), len, false);
      const up = ta.na(ctx.n);
      const down = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) {
        if (sh[i] === sh[i]) up[i] = (100 * (len - sh[i])) / len;
        if (sl[i] === sl[i]) down[i] = (100 * (len - sl[i])) / len;
      }
      return { plots: { up, down } };
    },
  },
  {
    id: "aroon-osc",
    name: "Aroon Oscillator",
    short: "Aroon Osc",
    category: T,
    placement: "pane",
    format: 2,
    inputs: [lenInput(14)],
    plots: [{ id: "osc", label: "Oscillator", color: C.blue }],
    hlines: [
      { id: "u", label: "Upper", value: 90, color: alpha(C.gray, 0.6), dashed: true },
      { id: "z", label: "Zero", value: 0, color: alpha(C.gray, 0.5) },
      { id: "d", label: "Lower", value: -90, color: alpha(C.gray, 0.6), dashed: true },
    ],
    compute: (ctx, inp) => {
      const len = num(inp, "length");
      const sh = ta.barsSinceExtreme(ctx.source("high"), len, true);
      const sl = ta.barsSinceExtreme(ctx.source("low"), len, false);
      const osc = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) if (sh[i] === sh[i]) osc[i] = (100 * (sl[i] - sh[i])) / len;
      return { plots: { osc } };
    },
  },
  {
    id: "vortex",
    name: "Vortex Indicator",
    short: "VI",
    category: T,
    placement: "pane",
    format: 3,
    inputs: [lenInput(14)],
    plots: [
      { id: "plus", label: "VI +", color: C.blue },
      { id: "minus", label: "VI -", color: C.pink },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const len = num(inp, "length");
      const h = ctx.source("high");
      const l = ctx.source("low");
      const vmp = ta.na(n);
      const vmm = ta.na(n);
      for (let i = 1; i < n; i++) {
        vmp[i] = Math.abs(h[i] - l[i - 1]);
        vmm[i] = Math.abs(l[i] - h[i - 1]);
      }
      const tr = ta.sum(ta.trueRange(h, l, ctx.source("close")), len);
      const sp = ta.sum(vmp, len);
      const sm = ta.sum(vmm, len);
      const plus = ta.na(n);
      const minus = ta.na(n);
      for (let i = 0; i < n; i++) {
        if (tr[i] > 0) {
          plus[i] = sp[i] / tr[i];
          minus[i] = sm[i] / tr[i];
        }
      }
      return { plots: { plus, minus } };
    },
  },
  {
    id: "chande-kroll",
    name: "Chande Kroll Stop",
    short: "CKS",
    category: T,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(10, "ATR length (p)", "p"), { id: "x", label: "ATR coefficient (x)", type: "float", default: 1, step: 0.1 }, lenInput(9, "Stop length (q)", "q")],
    plots: [
      { id: "long", label: "Stop long", color: C.blue },
      { id: "short", label: "Stop short", color: C.orange },
    ],
    compute: (ctx, inp) => {
      const p = num(inp, "p");
      const q = num(inp, "q");
      const a = ta.scale(ta.atr(ctx.source("high"), ctx.source("low"), ctx.source("close"), p), num(inp, "x"));
      const fh = ta.sub(ta.highest(ctx.source("high"), p), a);
      const fl = ta.add(ta.lowest(ctx.source("low"), p), a);
      return { plots: { short: ta.highest(fh, q), long: ta.lowest(fl, q) } };
    },
  },
  {
    id: "chandelier",
    name: "Chandelier Exit",
    category: T,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(22, "ATR period", "length"), { id: "mult", label: "ATR multiplier", type: "float", default: 3, step: 0.1 }, { id: "useClose", label: "Use close for extremes", type: "bool", default: true }, labelsInput],
    plots: [
      { id: "long", label: "Long stop", color: C.green, style: "step" },
      { id: "short", label: "Short stop", color: C.red, style: "step" },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const len = num(inp, "length");
      const c = ctx.source("close");
      const a = ta.scale(ta.atr(ctx.source("high"), ctx.source("low"), c, len), num(inp, "mult"));
      const hi = ta.highest(bool(inp, "useClose") ? c : ctx.source("high"), len);
      const lo = ta.lowest(bool(inp, "useClose") ? c : ctx.source("low"), len);
      const line = ta.na(n);
      const dir = new Int8Array(n);
      let ls = NaN;
      let ss = NaN;
      let d = 1;
      for (let i = 0; i < n; i++) {
        if (a[i] !== a[i] || hi[i] !== hi[i]) continue;
        let l = hi[i] - a[i];
        let s = lo[i] + a[i];
        const lsPrev = ls === ls ? ls : l;
        const ssPrev = ss === ss ? ss : s;
        if (i > 0 && c[i - 1] > lsPrev) l = Math.max(l, lsPrev);
        if (i > 0 && c[i - 1] < ssPrev) s = Math.min(s, ssPrev);
        d = c[i] > ssPrev ? 1 : c[i] < lsPrev ? -1 : d;
        ls = l;
        ss = s;
        dir[i] = d;
        line[i] = d === 1 ? l : s;
      }
      const { up, dn } = splitByDir(line, dir);
      return { plots: { long: up, short: dn }, labels: bool(inp, "labels") ? flipLabels(ctx, dir) : undefined };
    },
  },
  {
    id: "vstop",
    name: "Volatility Stop",
    short: "VStop",
    category: T,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20), srcInput(), { id: "mult", label: "Multiplier", type: "float", default: 2, step: 0.1 }],
    plots: [{ id: "stop", label: "Volatility stop", color: C.green, style: "cross" }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const src = sourceOf(ctx, inp);
      const a = ta.scale(ta.atr(ctx.source("high"), ctx.source("low"), ctx.source("close"), num(inp, "length")), num(inp, "mult"));
      const stop = ta.na(n);
      const colors = new Array<string | null>(n).fill(null);
      let mx = NaN;
      let mn = NaN;
      let st = NaN;
      let up = true;
      for (let i = 0; i < n; i++) {
        if (a[i] !== a[i]) continue;
        if (st !== st) {
          mx = mn = src[i];
          st = src[i] - a[i];
        }
        mx = Math.max(mx, src[i]);
        mn = Math.min(mn, src[i]);
        st = up ? Math.max(st, mx - a[i]) : Math.min(st, mn + a[i]);
        const nowUp = src[i] - st >= 0;
        if (nowUp !== up) {
          up = nowUp;
          mx = mn = src[i];
          st = up ? mx - a[i] : mn + a[i];
        }
        stop[i] = st;
        colors[i] = up ? C.green : C.red;
      }
      return { plots: { stop }, colors: { stop: colors } };
    },
  },
  {
    id: "trend-strength",
    name: "Trend Strength Index",
    short: "TSI(trend)",
    category: T,
    placement: "pane",
    format: 3,
    inputs: [lenInput(14), srcInput()],
    plots: [{ id: "tsi", label: "Trend strength", color: C.blue }],
    hlines: [
      { id: "u", label: "Strong up", value: 0.8, color: alpha(C.gray, 0.5), dashed: true },
      { id: "z", label: "Zero", value: 0, color: alpha(C.gray, 0.5) },
      { id: "d", label: "Strong down", value: -0.8, color: alpha(C.gray, 0.5), dashed: true },
    ],
    compute: (ctx, inp) => {
      const idx = Float64Array.from({ length: ctx.n }, (_, i) => i);
      return { plots: { tsi: ta.correlation(sourceOf(ctx, inp), idx, num(inp, "length")) } };
    },
  },
  {
    id: "bbtrend",
    name: "BBTrend",
    category: T,
    placement: "pane",
    format: 2,
    inputs: [lenInput(20, "Short BB length", "short"), lenInput(50, "Long BB length", "long"), { id: "mult", label: "StdDev", type: "float", default: 2, step: 0.1 }],
    plots: [{ id: "bbt", label: "BBTrend", color: C.teal, style: "columns" }],
    hlines: [{ id: "z", label: "Zero", value: 0, color: alpha(C.gray, 0.5) }],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const m = num(inp, "mult");
      const bands = (len: number) => {
        const mid = ta.sma(c, len);
        const d = ta.scale(ta.stdev(c, len), m);
        return { mid, up: ta.add(mid, d), lo: ta.sub(mid, d) };
      };
      const s = bands(num(inp, "short"));
      const l = bands(num(inp, "long"));
      const bbt = ta.na(ctx.n);
      const colors = new Array<string | null>(ctx.n).fill(null);
      for (let i = 0; i < ctx.n; i++) {
        const v = ((Math.abs(s.lo[i] - l.lo[i]) - Math.abs(s.up[i] - l.up[i])) / s.mid[i]) * 100;
        if (v !== v) continue;
        bbt[i] = v;
        const rising = i > 0 && v > bbt[i - 1];
        colors[i] = v >= 0 ? (rising ? "#089981" : "#B2DFDB") : rising ? "#FCCBCD" : "#F23645";
      }
      return { plots: { bbt }, colors: { bbt: colors } };
    },
  },
  {
    id: "chop-zone",
    themed: true,
    name: "Chop Zone",
    category: T,
    placement: "pane",
    format: 0,
    inputs: [],
    plots: [{ id: "cz", label: "Chop zone", color: C.yellow, style: "columns" }],
    compute: (ctx) => {
      // Basic keeps TradingView's palette; other themes use a gradient of the
      // theme's up / down colors (the stock palette's oranges would read as signals).
      const th = themed();
      const stock = th.up === STOCK.up && th.down === STOCK.down;
      const zone = (ang: number): string =>
        stock
          ? ang >= 5 ? "#26C6DA" : ang >= 3.57 ? "#43A047" : ang >= 2.14 ? "#A5D6A7" : ang >= 0.71 ? "#009688" : ang <= -5 ? "#D50000" : ang <= -3.57 ? "#E91E63" : ang <= -2.14 ? "#FF9800" : ang <= -0.71 ? "#FFB74D" : "#FDD835"
          : ang >= 5 ? th.up : ang >= 3.57 ? setAlpha(th.up, 0.78) : ang >= 2.14 ? setAlpha(th.up, 0.56) : ang >= 0.71 ? setAlpha(th.up, 0.36)
          : ang <= -5 ? th.down : ang <= -3.57 ? setAlpha(th.down, 0.78) : ang <= -2.14 ? setAlpha(th.down, 0.56) : ang <= -0.71 ? setAlpha(th.down, 0.36) : th.highlight;
      const { n } = ctx;
      const c = ctx.source("close");
      const avg = ctx.source("hlc3");
      const hh = ta.highest(ctx.source("high"), 30);
      const ll = ta.lowest(ctx.source("low"), 30);
      const e = ta.ema(c, 34);
      const cz = ta.na(n);
      const colors = new Array<string | null>(n).fill(null);
      for (let i = 1; i < n; i++) {
        if (e[i] !== e[i] || e[i - 1] !== e[i - 1] || hh[i] === ll[i]) continue;
        const span = (25 / (hh[i] - ll[i])) * ll[i];
        const y2 = ((e[i - 1] - e[i]) / avg[i]) * span;
        const ce = Math.sqrt(1 + y2 * y2);
        const a1 = Math.round((180 * Math.acos(1 / ce)) / Math.PI);
        const ang = y2 > 0 ? -a1 : a1;
        cz[i] = 1;
        colors[i] =
          zone(ang);
      }
      return { plots: { cz }, colors: { cz: colors } };
    },
  },
  {
    id: "chop",
    name: "Choppiness Index (CHOP)",
    short: "CHOP",
    category: T,
    placement: "pane",
    format: 2,
    inputs: [lenInput(14)],
    plots: [{ id: "chop", label: "CHOP", color: C.blue }],
    hlines: [
      { id: "u", label: "Upper band", value: 61.8, color: C.gray, dashed: true },
      { id: "l", label: "Lower band", value: 38.2, color: C.gray, dashed: true },
    ],
    fills: [{ a: "u", b: "l", color: alpha(C.blue, 0.06) }],
    compute: (ctx, inp) => {
      const len = num(inp, "length");
      const s = ta.sum(ta.trueRange(ctx.source("high"), ctx.source("low"), ctx.source("close")), len);
      const hh = ta.highest(ctx.source("high"), len);
      const ll = ta.lowest(ctx.source("low"), len);
      const out = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) if (hh[i] > ll[i]) out[i] = (100 * Math.log10(s[i] / (hh[i] - ll[i]))) / Math.log10(len);
      return { plots: { chop: out } };
    },
  },
  {
    id: "elder-impulse",
    name: "Elder Impulse System",
    short: "Impulse",
    category: T,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(13, "EMA length", "ema"), lenInput(12, "MACD fast", "fast"), lenInput(26, "MACD slow", "slow"), lenInput(9, "MACD signal", "signal")],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const e = ta.ema(c, num(inp, "ema"));
      const macd = ta.sub(ta.ema(c, num(inp, "fast")), ta.ema(c, num(inp, "slow")));
      const hist = ta.sub(macd, ta.ema(macd, num(inp, "signal")));
      const barColors = new Array<string | null>(ctx.n).fill(null);
      for (let i = 1; i < ctx.n; i++) {
        if (e[i - 1] !== e[i - 1] || hist[i - 1] !== hist[i - 1]) continue;
        const up = e[i] > e[i - 1] && hist[i] > hist[i - 1];
        const down = e[i] < e[i - 1] && hist[i] < hist[i - 1];
        barColors[i] = up ? "#26A69A" : down ? "#EF5350" : "#42A5F5";
      }
      return { barColors };
    },
  },
  {
    id: "stc",
    name: "Schaff Trend Cycle",
    short: "STC",
    category: T,
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "Cycle length", "cycle"), lenInput(23, "Fast length", "fast"), lenInput(50, "Slow length", "slow"), { id: "factor", label: "Factor", type: "float", default: 0.5, step: 0.05, min: 0.01, max: 1 }],
    plots: [{ id: "stc", label: "STC", color: C.blue, width: 2 }],
    hlines: [
      { id: "u", label: "Upper", value: 75, color: C.gray, dashed: true },
      { id: "l", label: "Lower", value: 25, color: C.gray, dashed: true },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const c = ctx.source("close");
      const macd = ta.sub(ta.ema(c, num(inp, "fast")), ta.ema(c, num(inp, "slow")));
      const len = num(inp, "cycle");
      const f = num(inp, "factor");
      const stage = (x: Float64Array) => {
        const lo = ta.lowest(x, len);
        const hi = ta.highest(x, len);
        const out = ta.na(n);
        let raw = NaN;
        let sm = NaN;
        for (let i = 0; i < n; i++) {
          if (lo[i] !== lo[i]) continue;
          const r = hi[i] - lo[i];
          raw = r > 0 ? ((x[i] - lo[i]) / r) * 100 : raw === raw ? raw : 50;
          sm = sm === sm ? sm + f * (raw - sm) : raw;
          out[i] = sm;
        }
        return out;
      };
      return { plots: { stc: stage(stage(macd)) } };
    },
  },
  {
    id: "qqe",
    name: "QQE",
    category: T,
    placement: "pane",
    format: 2,
    inputs: [lenInput(14, "RSI length", "rsi"), lenInput(5, "RSI smoothing", "sf"), { id: "factor", label: "QQE factor", type: "float", default: 4.238, step: 0.1 }, srcInput()],
    plots: [
      { id: "rsi", label: "Smoothed RSI", color: C.blue, width: 2 },
      { id: "trail", label: "QQE trailing line", color: C.orange },
    ],
    hlines: [{ id: "mid", label: "50", value: 50, color: alpha(C.gray, 0.6), dashed: true }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const rlen = num(inp, "rsi");
      const wilders = rlen * 2 - 1;
      const rsiMa = ta.ema(ta.rsi(sourceOf(ctx, inp), rlen), num(inp, "sf"));
      const atrRsi = ta.na(n);
      for (let i = 1; i < n; i++) atrRsi[i] = Math.abs(rsiMa[i - 1] - rsiMa[i]);
      const dar = ta.scale(ta.ema(ta.ema(atrRsi, wilders), wilders), num(inp, "factor"));
      const trail = ta.na(n);
      let lb = NaN;
      let sb = NaN;
      let trend = 1;
      for (let i = 1; i < n; i++) {
        const r = rsiMa[i];
        const rp = rsiMa[i - 1];
        if (r !== r || dar[i] !== dar[i]) continue;
        const nl = r - dar[i];
        const ns = r + dar[i];
        const pl = lb;
        const psb = sb;
        lb = pl === pl && rp > pl && r > pl ? Math.max(pl, nl) : nl;
        sb = psb === psb && rp < psb && r < psb ? Math.min(psb, ns) : ns;
        if (psb === psb && rp <= psb && r > psb) trend = 1;
        else if (pl === pl && rp >= pl && r < pl) trend = -1;
        trail[i] = trend === 1 ? lb : sb;
      }
      return { plots: { rsi: rsiMa, trail } };
    },
  },
  {
    id: "ha-trend",
    name: "Heikin Ashi trend overlay",
    short: "HA trend",
    category: T,
    placement: "overlay",
    format: "price",
    inputs: [],
    compute: (ctx) => {
      const { open: o, high: h, low: l, close: c } = ctx.bars;
      const barColors = new Array<string | null>(ctx.n).fill(null);
      let hao = NaN;
      let hac = NaN;
      for (let i = 0; i < ctx.n; i++) {
        const nc = (o[i] + h[i] + l[i] + c[i]) / 4;
        hao = hao === hao ? (hao + hac) / 2 : (o[i] + c[i]) / 2;
        hac = nc;
        barColors[i] = hac >= hao ? "#26A69A" : "#EF5350";
      }
      return { barColors };
    },
  },
);

// ------------------------------------------------------------ Bill Williams
// Alligator is a trend tool, Fractals mark swing points (Structure), Gator is an oscillator.

function alligatorLines(hl2: Float64Array, k = 1) {
  const L = (l: number) => Math.max(1, Math.round(l * k));
  return { jaw: ta.rma(hl2, L(13)), teeth: ta.rma(hl2, L(8)), lips: ta.rma(hl2, L(5)) };
}

TREND.push(
  {
    id: "alligator",
    name: "Williams Alligator",
    short: "Alligator",
    category: T,
    placement: "overlay",
    order: "below",
    format: "price",
    inputs: [lenInput(13, "Jaw length", "jawLen"), lenInput(8, "Teeth length", "teethLen"), lenInput(5, "Lips length", "lipsLen"), lenInput(8, "Jaw offset", "jawOff"), lenInput(5, "Teeth offset", "teethOff"), lenInput(3, "Lips offset", "lipsOff")],
    plots: [
      { id: "jaw", label: "Jaw", color: C.blue },
      { id: "teeth", label: "Teeth", color: "#E91E63" },
      { id: "lips", label: "Lips", color: "#66BB6A" },
    ],
    compute: (ctx, inp) => {
      const hl2 = ctx.source("hl2");
      return {
        plots: { jaw: ta.rma(hl2, num(inp, "jawLen")), teeth: ta.rma(hl2, num(inp, "teethLen")), lips: ta.rma(hl2, num(inp, "lipsLen")) },
        offsets: { jaw: num(inp, "jawOff"), teeth: num(inp, "teethOff"), lips: num(inp, "lipsOff") },
      };
    },
  },
  {
    id: "fractals",
    name: "Williams Fractals",
    short: "Fractals",
    category: "Structure",
    placement: "overlay",
    format: "price",
    inputs: [lenInput(2, "Periods", "n")],
    compute: (ctx, inp) => {
      const k = num(inp, "n");
      const markers: Marker[] = [];
      for (const p of ta.pivots(ctx.source("high"), k, k, true)) markers.push({ i: p.i, shape: "triangleDown", position: "above", color: C.green, size: 4 });
      for (const p of ta.pivots(ctx.source("low"), k, k, false)) markers.push({ i: p.i, shape: "triangleUp", position: "below", color: C.red, size: 4 });
      return { markers };
    },
  },
  {
    id: "gator",
    name: "Gator Oscillator",
    short: "Gator",
    category: "Momentum / oscillators",
    placement: "pane",
    format: "price",
    inputs: [{ id: "lenScale", label: "Length scale %", type: "int", default: 100, min: 10, max: 1000, step: 5, tooltip: "All the built-in lengths times this percentage. 100 = the standard lengths." }],
    enh: { lengths: ["lenScale"], scale: { input: "lenScale", shortest: 5 } },
    plots: [
      { id: "upper", label: "Upper", color: C.green, style: "columns" },
      { id: "lower", label: "Lower", color: C.red, style: "columns" },
    ],
    hlines: [{ id: "z", label: "Zero", value: 0, color: alpha(C.gray, 0.5) }],
    compute: (ctx, inp) => {
      const a = alligatorLines(ctx.source("hl2"), num(inp, "lenScale") / 100);
      const jaw = ta.shift(a.jaw, 8);
      const teeth = ta.shift(a.teeth, 5);
      const lips = ta.shift(a.lips, 3);
      const upper = ta.na(ctx.n);
      const lower = ta.na(ctx.n);
      const cu = new Array<string | null>(ctx.n).fill(null);
      const cl = new Array<string | null>(ctx.n).fill(null);
      for (let i = 0; i < ctx.n; i++) {
        upper[i] = Math.abs(jaw[i] - teeth[i]);
        lower[i] = -Math.abs(teeth[i] - lips[i]);
        if (i > 0) {
          cu[i] = upper[i] >= upper[i - 1] ? C.green : C.red;
          cl[i] = -lower[i] >= -lower[i - 1] ? C.green : C.red;
        }
      }
      return { plots: { upper, lower }, colors: { upper: cu, lower: cl } };
    },
  },
);
