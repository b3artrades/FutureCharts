/**
 * Josh's (B3AR_Trades) Pine indicators, ported line by line:
 * PRISM, Trend Cloud (from Trend Architect v9.1), Price Extreme Bands, Dead Simple
 * Reversal, Volume Pressure Histogram, FisherRSI, Adaptive Momentum Flow,
 * B3AR's Volume Oscillator and the Contrarian Crowd Oscillator.
 *
 * The Pine color-theme inputs are left out: colors follow the app's theme
 * (up / down / neutral / highlight). Indicators that mix colors per bar are
 * marked `themed` so they recompute when the theme changes. Alert conditions
 * aren't ported (there's no alert system yet).
 *
 * Licenses of the originals: Trend Architect, FisherRSI, AMF, BVO, CCO
 * © B3AR_Trades (MPL 2.0 where stated). Dead Simple Reversal: GPL 3.0, converted
 * from p2f by @paidtofade after BenTen's Dead Simple Reversal Points.
 */
import { STOCK, mixColor, themed, withAlpha } from "../../chart/theme";
import * as ta from "../ta";
import type { ComputeContext, IndicatorDef, InputDef, Inputs, Marker } from "../types";
import { bool, num, sourceOf, srcInput, str } from "../util";

type S = Float64Array;
const nz = (v: number, d = 0) => (v === v ? v : d);

// ------------------------------------------------------------------ helpers

const int = (id: string, label: string, def: number, min?: number, max?: number, group?: string, tooltip?: string): InputDef => ({ id, label, type: "int", default: def, min, max, group, tooltip });
const flt = (id: string, label: string, def: number, min?: number, max?: number, step?: number, group?: string, tooltip?: string): InputDef => ({ id, label, type: "float", default: def, min, max, step, group, tooltip });
const flag = (id: string, label: string, def: boolean, group?: string, tooltip?: string): InputDef => ({ id, label, type: "bool", default: def, group, tooltip });
const pick = (id: string, label: string, def: string, options: string[], group?: string, tooltip?: string): InputDef => ({ id, label, type: "select", default: def, options, group, tooltip });

/** Pine's ta.tr(true): high - low on the first bar. */
function trTrue(ctx: ComputeContext): S {
  const h = ctx.source("high");
  const l = ctx.source("low");
  const c = ctx.source("close");
  const out = new Float64Array(ctx.n);
  for (let i = 0; i < ctx.n; i++) out[i] = i === 0 ? h[i] - l[i] : Math.max(h[i] - l[i], Math.abs(h[i] - c[i - 1]), Math.abs(l[i] - c[i - 1]));
  return out;
}

/** Pine ta.crossover / crossunder at bar i. */
const crossUp = (a: S, b: S, i: number) => i > 0 && a[i] > b[i] && a[i - 1] <= b[i - 1];
const crossDn = (a: S, b: S, i: number) => i > 0 && a[i] < b[i] && a[i - 1] >= b[i - 1];

/** Rolling sum that is NaN while any value in the window is NaN (Pine's math.sum). */
const sum = (s: S, len: number) => ta.sum(s, len);

/** Kaufman AMA with Pine's fast / slow constants (Price Extreme Bands' kama()). Starts at the first value. */
function kamaFS(x: S, len: number, fast: number, slow: number): S {
  const n = x.length;
  const out = ta.na(n);
  const fastSC = 2 / (fast + 1);
  const slowSC = 2 / (slow + 1);
  let k = NaN;
  for (let i = 0; i < n; i++) {
    if (x[i] !== x[i]) continue;
    const change = i >= len ? Math.abs(x[i] - x[i - len]) : NaN;
    let volat = 0;
    let ok = i >= len;
    for (let j = 0; ok && j < len; j++) {
      const d = Math.abs(x[i - j] - x[i - j - 1]);
      if (d !== d) ok = false;
      else volat += d;
    }
    const er = ok && volat !== 0 ? nz(change) / volat : 0;
    const sc = (er * (fastSC - slowSC) + slowSC) ** 2;
    k = k !== k ? x[i] : k + sc * (x[i] - k);
    out[i] = k;
  }
  return out;
}

/**
 * Trend Architect's f_kama_vb: efficiency ratio mapped to 0.0645..0.666, squared.
 * Pine starts the average at 0 and lets it climb; this starts at the first price,
 * so the first bars aren't pulled toward zero (identical once warmed up).
 */
function kamaVB(src: S, len: number): S {
  const n = src.length;
  const out = ta.na(n);
  let ama = NaN;
  let noise = 0;
  for (let i = 0; i < n; i++) {
    const v = src[i];
    if (i > 0) noise += Math.abs(v - src[i - 1]);
    if (i > len) noise -= Math.abs(src[i - len] - src[i - len - 1]);
    let er = 0;
    if (i >= len && noise !== 0) er = Math.abs(v - src[i - len]) / noise;
    const sm = (er * (0.666 - 0.0645) + 0.0645) ** 2;
    ama = ama !== ama ? v : ama + sm * (v - ama);
    out[i] = ama;
  }
  return out;
}

/** The MA switch used by Price Extreme Bands. */
function maOf(type: string, x: S, len: number, inp: Inputs): S {
  switch (type) {
    case "SMA":
      return ta.sma(x, len);
    case "EMA":
      return ta.ema(x, len);
    case "RMA":
      return ta.rma(x, len);
    case "WMA":
      return ta.wma(x, len);
    case "HMA":
      return ta.hma(x, Math.max(len, 2));
    case "ALMA":
      return ta.alma(x, len, num(inp, "almaOffset"), num(inp, "almaSigma"));
    case "LSMA":
      return ta.linreg(x, len, 0);
    default:
      return kamaFS(x, len, num(inp, "kamaFast"), num(inp, "kamaSlow"));
  }
}

/** BVO's f_ma: SMA / EMA / RMA / WMA / ALMA. */
function fMa(src: S, len: number, type: string, off: number, sig: number): S {
  switch (type) {
    case "EMA":
      return ta.ema(src, len);
    case "RMA":
      return ta.rma(src, len);
    case "WMA":
      return ta.wma(src, len);
    case "ALMA":
      return ta.alma(src, len, off, sig);
    default:
      return ta.sma(src, len);
  }
}

/** Pine's color.from_gradient(value, bottom, top, c1, c2). */
const gradient = (v: number, lo: number, hi: number, c1: string, c2: string) => mixColor(c1, c2, hi === lo ? 0 : (v - lo) / (hi - lo));

/** Bearish (oversold) → neutral → bullish (overbought) on a 0-100 scale, as FisherRSI / BVO color their lines. */
function lineColor(val: number, lo: number, hi: number, os: number, ob: number, effects: boolean, th: ReturnType<typeof themed>): string {
  if (val !== val) return th.neutral;
  if (effects) {
    const c = Math.round(Math.max(Math.min(val, hi), lo) * 4) / 4;
    return c <= 50 ? gradient(c, lo, 50, th.up, th.neutral) : gradient(c, 50, hi, th.neutral, th.down);
  }
  const modBear = (os + 50) / 2;
  const modBull = (ob + 50) / 2;
  return val <= os ? th.up : val <= modBear ? mixColor(th.up, th.neutral, 0.5) : val < modBull ? th.neutral : val < ob ? mixColor(th.neutral, th.down, 0.5) : th.down;
}

/** ta.mfi(src, len). */
function mfi(src: S, vol: S, len: number): S {
  const n = src.length;
  const up = new Float64Array(n);
  const dn = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const ch = i > 0 ? src[i] - src[i - 1] : NaN;
    up[i] = vol[i] * (ch <= 0 ? 0 : src[i]);
    dn[i] = vol[i] * (ch >= 0 ? 0 : src[i]);
    if (ch !== ch) up[i] = dn[i] = NaN;
  }
  const u = ta.sum(up, len);
  const d = ta.sum(dn, len);
  const out = ta.na(n);
  for (let i = 0; i < n; i++) out[i] = 100 - 100 / (1 + u[i] / d[i]);
  return out;
}

/** ta.percentile_nearest_rank over the last `len` values (kept sorted as the window slides). */
function percentileNearestRank(src: S, len: number, pct: number): S {
  const n = src.length;
  const out = ta.na(n);
  const win: number[] = [];
  const insert = (v: number) => {
    let lo = 0;
    let hi = win.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (win[m] < v) lo = m + 1;
      else hi = m;
    }
    win.splice(lo, 0, v);
  };
  const remove = (v: number) => {
    let lo = 0;
    let hi = win.length;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (win[m] < v) lo = m + 1;
      else hi = m;
    }
    if (win[lo] === v) win.splice(lo, 1);
  };
  for (let i = 0; i < n; i++) {
    if (src[i] === src[i]) insert(src[i]);
    if (i >= len && src[i - len] === src[i - len]) remove(src[i - len]);
    if (i >= len - 1 && win.length) {
      const rank = Math.max(1, Math.ceil((pct / 100) * win.length));
      out[i] = win[Math.min(win.length, rank) - 1];
    }
  }
  return out;
}

/** Per-bar delta (buy - sell volume) from the bars. */
function barDelta(ctx: ComputeContext): S {
  const { volume: v, buyVolume: bv } = ctx.bars;
  const out = new Float64Array(ctx.n);
  for (let i = 0; i < ctx.n; i++) out[i] = 2 * bv[i] - v[i];
  return out;
}

// ------------------------------------------------------------------ Trend Cloud

const trendCloud: IndicatorDef = {
  id: "trend-cloud",
  name: "Trend Cloud",
  short: "Trend Cloud",
  category: "Moving averages",
  placement: "overlay",
  format: "price",
  themed: true,
  inputs: [
    flag("body", "Show cloud body", true, undefined, "The shaded zone between the base line and the cloud top. Off keeps only the base line."),
    flag("slopeColor", "Color base by trend direction", true, undefined, "Base line in the up color while it rises and the down color while it falls."),
    flag("glow", "Base line glow", true, undefined, "A soft halo around the base line in the trend color."),
  ],
  plots: [
    { id: "glow4", label: "Glow 4", color: withAlpha(STOCK.up, 0.02), width: 45, noLegend: true, behind: true },
    { id: "glow3", label: "Glow 3", color: withAlpha(STOCK.up, 0.05), width: 30, noLegend: true, behind: true },
    { id: "glow2", label: "Glow 2", color: withAlpha(STOCK.up, 0.1), width: 20, noLegend: true, behind: true },
    { id: "glow1", label: "Glow 1", color: withAlpha(STOCK.up, 0.2), width: 10, noLegend: true, behind: true },
    { id: "base", label: "Trend Cloud Base", color: STOCK.up, width: 3 },
    { id: "top", label: "Trend Cloud Top", color: withAlpha(STOCK.neutral, 0.8), width: 2 },
  ],
  fills: [{ a: "base", b: "top", color: withAlpha(STOCK.up, 0.25) }],
  compute(ctx, inp) {
    const n = ctx.n;
    const th = themed();
    const { open: O, high: H, low: L, close: C } = ctx.bars;
    const ohlc4 = new Float64Array(n);
    for (let i = 0; i < n; i++) ohlc4[i] = (O[i] + H[i] + L[i] + C[i]) / 4;
    const lens = [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 100];
    const ks = lens.map((len) => kamaVB(ohlc4, len));
    const base = kamaVB(ctx.source("close").subarray(0, n) as S, 100);
    const atr = ta.atr(H.subarray(0, n), L.subarray(0, n), C.subarray(0, n), 14);
    const top = ta.na(n);
    const fill: (string | null)[] = new Array(n).fill(null);
    const baseCol: (string | null)[] = new Array(n).fill(null);
    const topCol: (string | null)[] = new Array(n).fill(withAlpha(th.neutral, 0.8));
    const showBody = bool(inp, "body");
    for (let i = 0; i < n; i++) {
      let dist = 0;
      for (let k = 0; k < 18; k++) dist += (ks[k][i] - ks[k + 1][i]) / ks[k + 1][i];
      top[i] = base[i] * (1 + (dist / 18) * 10);
      const strength = Math.abs(top[i] - base[i]) / atr[i];
      const transp = Math.max(55, Math.min(90, 90 - (strength / 2) * 35));
      if (transp === transp) fill[i] = withAlpha(top[i] > base[i] ? th.up : th.down, 1 - transp / 100);
      baseCol[i] = bool(inp, "slopeColor") ? (i > 0 && base[i] > base[i - 1] ? th.up : th.down) : withAlpha(th.neutral, 0.8);
    }
    const glowA = [0.2, 0.1, 0.05, 0.02];
    const plots: Record<string, S> = { base, top: showBody ? top : ta.na(n) };
    const colors: Record<string, (string | null)[]> = { base: baseCol, top: topCol };
    glowA.forEach((a, k) => {
      plots[`glow${k + 1}`] = bool(inp, "glow") ? base : ta.na(n);
      colors[`glow${k + 1}`] = baseCol.map((c) => (c ? withAlpha(c, a) : null));
    });
    return { plots, colors, fillColors: { 0: showBody ? fill : new Array(n).fill(null) } };
  },
};

// ------------------------------------------------------------------ Price Extreme Bands

const MA_LIST = ["SMA", "EMA", "RMA", "WMA", "HMA", "ALMA", "LSMA", "KAMA"];
const priceExtremeBands: IndicatorDef = {
  id: "price-extreme-bands",
  name: "Price Extreme Bands",
  short: "Bands",
  category: "Volatility / bands",
  placement: "overlay",
  format: "price",
  // Lines and shading under the candles: five lines and their fills would otherwise cross the bars.
  order: "below",
  inputs: [
    int("length", "Length", 20, 1),
    flt("innerMult", "Inner multiplier", 2, 0, 50, 0.1),
    flt("outerMult", "Outer multiplier", 3, 0, 50, 0.1),
    srcInput(),
    pick("basisType", "Basis type", "EMA", MA_LIST),
    pick("bandsStyle", "Bands style", "Average True Range", ["Average True Range", "True Range", "Range"]),
    pick("atrType", "ATR type", "RMA", MA_LIST, undefined, "Averaging applied to True Range (ATR style) or High-Low (Range style). RMA = standard Wilder ATR."),
    int("atrLength", "ATR length", 10, 1),
    flt("almaOffset", "ALMA offset", 0.85, 0, 1, 0.05, "MA settings"),
    flt("almaSigma", "ALMA sigma", 6, 0.5, 50, 0.5, "MA settings"),
    int("kamaFast", "KAMA fast length", 2, 1, 500, "MA settings"),
    int("kamaSlow", "KAMA slow length", 30, 1, 500, "MA settings"),
    flag("smoothOn", "Smooth bands", false, "Smoothing"),
    pick("smoothType", "Smoothing type", "EMA", MA_LIST, "Smoothing"),
    int("smoothLen", "Smoothing length", 5, 1, 500, "Smoothing"),
    flag("innerFill", "Inner background shading", true, "Display"),
    flag("grad", "Gradient fill (inner ↔ outer)", true, "Gradient"),
    int("gradTransp", "Gradient transparency", 80, 0, 100, "Gradient"),
  ],
  plots: [
    { id: "ou", label: "Outer Upper", color: "#2196F3" },
    { id: "iu", label: "Inner Upper", color: "#00E5FF" },
    { id: "basis", label: "Basis", color: "#2196F3" },
    { id: "il", label: "Inner Lower", color: "#00E5FF" },
    { id: "ol", label: "Outer Lower", color: "#2196F3" },
  ],
  fills: [
    { a: "ou", b: "iu", color: "rgba(33, 150, 243, 0.05)" },
    { a: "il", b: "ol", color: "rgba(33, 150, 243, 0.05)" },
    { a: "iu", b: "il", color: "rgba(0, 229, 255, 0.1)" },
    { a: "ou", b: "iu", color: "rgba(33, 150, 243, 0.2)", gradient: true },
    { a: "il", b: "ol", color: "rgba(33, 150, 243, 0.2)", gradient: true },
  ],
  compute(ctx, inp) {
    const n = ctx.n;
    const src = sourceOf(ctx, inp).subarray(0, n) as S;
    const len = num(inp, "length");
    const atrType = str(inp, "atrType");
    const style = str(inp, "bandsStyle");
    const maRaw = maOf(str(inp, "basisType"), src, len, inp);
    const tr = trTrue(ctx);
    let rangeRaw: S;
    if (style === "True Range") rangeRaw = tr;
    else if (style === "Average True Range") rangeRaw = maOf(atrType, tr, num(inp, "atrLength"), inp);
    else {
      const hl = new Float64Array(n);
      for (let i = 0; i < n; i++) hl[i] = ctx.bars.high[i] - ctx.bars.low[i];
      rangeRaw = maOf(atrType, hl, len, inp);
    }
    const sm = bool(inp, "smoothOn");
    const ma = sm ? maOf(str(inp, "smoothType"), maRaw, num(inp, "smoothLen"), inp) : maRaw;
    const rng = sm ? maOf(str(inp, "smoothType"), rangeRaw, num(inp, "smoothLen"), inp) : rangeRaw;
    const im = num(inp, "innerMult");
    const om = num(inp, "outerMult");
    const iu = ta.na(n);
    const il = ta.na(n);
    const ou = ta.na(n);
    const ol = ta.na(n);
    for (let i = 0; i < n; i++) {
      iu[i] = ma[i] + rng[i] * im;
      il[i] = ma[i] - rng[i] * im;
      ou[i] = ma[i] + rng[i] * om;
      ol[i] = ma[i] - rng[i] * om;
    }
    const out: ReturnType<IndicatorDef["compute"]> = { plots: { ou, iu, basis: ma, il, ol } };
    const gradA = 1 - num(inp, "gradTransp") / 100;
    const inner = "#00E5FF";
    const outer = "#2196F3";
    if (bool(inp, "grad")) {
      out.fillGradients = {
        3: { top: ou, bottom: iu, topColor: withAlpha(outer, gradA), bottomColor: withAlpha(inner, gradA) },
        4: { top: il, bottom: ol, topColor: withAlpha(inner, gradA), bottomColor: withAlpha(outer, gradA) },
      };
    } else {
      const none = new Array(n).fill(null);
      out.fillColors = { 3: none, 4: none };
    }
    if (!bool(inp, "innerFill")) out.fillColors = { ...out.fillColors, 2: new Array(n).fill(null) };
    return out;
  },
};

// ------------------------------------------------------------------ Dead Simple Reversal

const deadSimpleReversal: IndicatorDef = {
  id: "dead-simple-reversal",
  name: "Dead Simple Reversal",
  short: "DSR",
  category: "Trend",
  placement: "overlay",
  inputs: [int("nearTerm", "Near term period", 3, 1), int("longTerm", "Long term period", 50, 1), { id: "upColor", label: "Up color", type: "color", default: STOCK.up }, { id: "downColor", label: "Down color", type: "color", default: STOCK.down }, int("opacity", "Opacity", 100, 0, 100)],
  compute(ctx, inp) {
    const n = ctx.n;
    const { open: O, high: H, low: L, close: C } = ctx.bars;
    const nh = ta.highest(H.subarray(0, n) as S, num(inp, "nearTerm"));
    const nl = ta.lowest(L.subarray(0, n) as S, num(inp, "nearTerm"));
    const lh = ta.highest(H.subarray(0, n) as S, num(inp, "longTerm"));
    const ll = ta.lowest(L.subarray(0, n) as S, num(inp, "longTerm"));
    const a = num(inp, "opacity") / 100;
    const up = withAlpha(String(inp.upColor), a);
    const dn = withAlpha(String(inp.downColor), a);
    const markers: Marker[] = [];
    for (let i = 5; i < n; i++) {
      const buy = C[i - 1] < O[i - 1] && C[i] > O[i] && C[i] > O[i - 1] && (ll[i - 1] > nl[i] || ll[i - 2] > nl[i] || ll[i - 3] > nl[i] || ll[i - 4] > nl[i]);
      const sell = C[i - 1] > O[i - 1] && C[i] < O[i] && C[i] < O[i - 1] && (lh[i - 1] < nh[i] || lh[i - 2] < nh[i] || lh[i - 3] < nh[i] || lh[i - 4] < nh[i]);
      if (buy) markers.push({ i, shape: "triangleUp", position: "below", color: up });
      if (sell) markers.push({ i, shape: "triangleDown", position: "above", color: dn });
    }
    return { markers };
  },
};

// ------------------------------------------------------------------ Volume Pressure Histogram

const volumePressure: IndicatorDef = {
  id: "volume-pressure",
  name: "Volume Pressure Histogram",
  short: "VPH",
  category: "Volume",
  placement: "pane",
  format: 2,
  inputs: [
    int("length", "Volume MA length", 25, 1),
    pick("volMaType", "Volume MA type", "EMA", ["EMA", "ALMA"]),
    flt("threshold", "Extreme threshold", 20, 0.5, 1000, 0.1),
    pick("signalType", "Signal line type", "EMA", ["EMA", "ALMA"]),
    int("signalLen", "Signal smoothing length", 8, 1),
    flt("almaOffset", "ALMA offset", 0.85, 0, 1, 0.05, undefined, "Used by any average set to ALMA"),
    flt("almaSigma", "ALMA sigma", 6, 0.5, 50, 0.5, undefined, "Used by any average set to ALMA"),
    flag("log", "Use log scale", false),
  ],
  plots: [
    { id: "vp", label: "Volume Pressure", color: STOCK.up, style: "histogram", width: 3 },
    { id: "signal", label: "Signal Line", color: STOCK.text, width: 2 },
  ],
  compute(ctx, inp) {
    const n = ctx.n;
    const { open: O, close: C, volume: V } = ctx.bars;
    const len = num(inp, "length");
    const off = num(inp, "almaOffset");
    const sig = num(inp, "almaSigma");
    const d = new Float64Array(n);
    for (let i = 0; i < n; i++) d[i] = C[i] > O[i] ? V[i] : C[i] < O[i] ? -V[i] : 0;
    const sm = str(inp, "volMaType") === "ALMA" ? ta.alma(d, len, off, sig) : ta.ema(d, len);
    const avgV = ta.sma(V.subarray(0, n) as S, len);
    const r = new Float64Array(n);
    const log = bool(inp, "log");
    for (let i = 0; i < n; i++) {
      let v = (sm[i] / avgV[i]) * 100;
      if (log) v = (Math.log(Math.abs(v) + 1) / Math.log(10)) * Math.sign(v);
      r[i] = v;
    }
    const signal = str(inp, "signalType") === "ALMA" ? ta.alma(r, num(inp, "signalLen"), off, sig) : ta.ema(r, num(inp, "signalLen"));
    const thr = num(inp, "threshold");
    const colors: (string | null)[] = new Array(n);
    let last = STOCK.muted as string;
    for (let i = 0; i < n; i++) {
      const v = r[i];
      if (v > thr) last = STOCK.up;
      else if (v > 0) last = withAlpha(STOCK.up, 0.55);
      else if (v < -thr) last = STOCK.down;
      else if (v < 0) last = withAlpha(STOCK.down, 0.55);
      else if (v === 0) last = STOCK.muted;
      colors[i] = last;
    }
    return { plots: { vp: r, signal }, colors: { vp: colors } };
  },
};

// ------------------------------------------------------------------ FisherRSI

const fisherRsi: IndicatorDef = {
  id: "fisher-rsi",
  name: "FisherRSI",
  short: "FRSI",
  category: "Momentum / oscillators",
  placement: "pane",
  themed: true,
  enh: { main: "fisher" },
  format: 2,
  inputs: [
    srcInput(),
    int("rsiLen", "RSI length", 14, 2, 200, "RSI"),
    int("rsiSmooth", "RSI smoothing", 1, 1, 10, "RSI", "SMA applied to the RSI before the Fisher Transform. 1 = no smoothing."),
    int("os", "Oversold level", 30, 1, 49, "RSI", "Bullish Fisher cross arrows fire when the RSI or the Fisher line is at or below this level."),
    int("ob", "Overbought level", 70, 51, 99, "RSI", "Bearish Fisher cross arrows fire when the RSI or the Fisher line is at or above this level."),
    flag("fisher", "Show Fisher Transform lines", true, "Fisher Transform"),
    int("fisherLen", "Fisher length", 10, 2, 100, "Fisher Transform", "Lookback for the min-max rescale used by the Fisher Transform."),
    flag("arrows", "Show Fisher cross arrows", true, "Fisher Transform", "Arrows on the Fisher line at crosses of its signal line while the RSI or the Fisher line is in an extreme zone."),
    flag("priceHl", "Highlight the price chart", false, "Fisher Transform", "Shades the price chart on the arrow bars."),
    int("chartHlT", "Chart highlight transparency", 85, 0, 100, "Fisher Transform"),
    flag("anyHl", "Highlight any Fisher cross", false, "Fisher Transform", "Also shades the price chart on crosses outside the zones (no arrow)."),
    int("anyHlT", "Any-cross highlight transparency", 93, 0, 100, "Fisher Transform"),
    flag("showRsi", "Show RSI", false, "Display"),
    flag("regime", "Show regime background", true, "Display"),
    pick("regimeBasis", "Regime basis", "Fisher Transform", ["Fisher Transform", "RSI"], "Display"),
    flag("effects", "Enhanced visual effects", true, "Display", "Smooth color gradient on the lines, the shaded band and the overshoot fills. Off = flat regime colors."),
    flag("glow", "Line glow", false, "Display"),
    flt("gradLo", "Gradient lower bound", 25, 0, 49, 1, "Display"),
    flt("gradHi", "Gradient upper bound", 75, 51, 100, 1, "Display"),
  ],
  plots: [
    { id: "os", label: "Oversold", color: withAlpha(STOCK.up, 0.6) },
    { id: "mid", label: "Neutral", color: withAlpha(STOCK.neutral, 0.5), noLegend: true },
    { id: "ob", label: "Overbought", color: withAlpha(STOCK.down, 0.6) },
    { id: "rsiGlowO", label: "RSI Glow Outer", color: withAlpha(STOCK.neutral, 0.2), width: 8, noLegend: true },
    { id: "rsiGlowI", label: "RSI Glow Inner", color: withAlpha(STOCK.neutral, 0.4), width: 5, noLegend: true },
    { id: "rsi", label: "RSI", color: STOCK.neutral, width: 3 },
    { id: "fGlowO", label: "Fisher Glow Outer", color: withAlpha(STOCK.neutral, 0.2), width: 8, noLegend: true },
    { id: "fGlowI", label: "Fisher Glow Inner", color: withAlpha(STOCK.neutral, 0.4), width: 5, noLegend: true },
    { id: "signal", label: "Fisher Signal", color: STOCK.highlight, width: 1 },
    { id: "fisher", label: "Fisher Transform (RSI)", color: STOCK.neutral, width: 2 },
  ],
  fills: [
    { a: "ob", b: "os", color: withAlpha(STOCK.neutral, 0.08) },
    { a: "fisher", b: "ob", color: withAlpha(STOCK.down, 0.25) },
    { a: "fisher", b: "os", color: withAlpha(STOCK.up, 0.25) },
  ],
  compute(ctx, inp) {
    const n = ctx.n;
    const th = themed();
    const src = sourceOf(ctx, inp).subarray(0, n) as S;
    const score = ta.sma(ta.rsi(src, num(inp, "rsiLen")), num(inp, "rsiSmooth"));
    const os = num(inp, "os");
    const ob = num(inp, "ob");
    const flen = num(inp, "fisherLen");
    const hi = ta.highest(score, flen);
    const lo = ta.lowest(score, flen);
    const ft = new Float64Array(n);
    let v1 = 0;
    let t = 0;
    for (let i = 0; i < n; i++) {
      const range = hi[i] - lo[i];
      const pos = range === range && range !== 0 ? (score[i] - lo[i]) / range - 0.5 : 0;
      v1 = Math.max(Math.min(0.33 * 2 * pos + 0.67 * v1, 0.999), -0.999);
      t = 0.5 * Math.log((1 + v1) / (1 - v1)) + 0.5 * t;
      ft[i] = t;
    }
    const scaled = new Float64Array(n);
    const sigScaled = ta.na(n);
    for (let i = 0; i < n; i++) {
      scaled[i] = 50 + ft[i] * 10;
      if (i > 0) sigScaled[i] = 50 + ft[i - 1] * 10;
    }
    const effects = bool(inp, "effects");
    const gLo = num(inp, "gradLo");
    const gHi = num(inp, "gradHi");
    const rsiCol = Array.from(score, (v) => lineColor(v, gLo, gHi, os, ob, effects, th));
    const fCol = Array.from(scaled, (v) => lineColor(v, gLo, gHi, os, ob, effects, th));
    const showF = bool(inp, "fisher");
    const showRsi = bool(inp, "showRsi");
    const glow = bool(inp, "glow");
    const none = ta.na(n);
    const markers: Marker[] = [];
    const priceBg: (string | null)[] = new Array(n).fill(null);
    const ovOb: (string | null)[] = new Array(n).fill(null);
    const ovOs: (string | null)[] = new Array(n).fill(null);
    const arrows = bool(inp, "arrows");
    const chartA = 1 - num(inp, "chartHlT") / 100;
    const anyA = 1 - num(inp, "anyHlT") / 100;
    for (let i = 1; i < n; i++) {
      const up = ft[i] > ft[i - 1] && ft[i - 1] <= (i > 1 ? ft[i - 2] : NaN);
      const dn = ft[i] < ft[i - 1] && ft[i - 1] >= (i > 1 ? ft[i - 2] : NaN);
      const bullZone = score[i] <= os || scaled[i] <= os;
      const bearZone = score[i] >= ob || scaled[i] >= ob;
      const cu = arrows && up && bullZone;
      const cd = arrows && dn && bearZone;
      if (cu) markers.push({ i, shape: "triangleUp", position: "price", price: scaled[i], color: th.up, size: 5 });
      if (cd) markers.push({ i, shape: "triangleDown", position: "price", price: scaled[i], color: th.down, size: 5 });
      const zoneHl = bool(inp, "priceHl") && (cu || cd);
      if (zoneHl) priceBg[i] = withAlpha(cu ? th.up : th.down, chartA);
      else if (bool(inp, "anyHl") && (up || dn)) priceBg[i] = withAlpha(up ? th.up : th.down, anyA);
      if (effects && showF) {
        if (scaled[i] > ob) ovOb[i] = withAlpha(th.down, 0.25);
        if (scaled[i] < os) ovOs[i] = withAlpha(th.up, 0.25);
      }
    }
    const regimeSrc = str(inp, "regimeBasis") === "RSI" ? rsiCol : fCol;
    const background = bool(inp, "regime") ? regimeSrc.map((c) => withAlpha(c, 0.1)) : undefined;
    const lvl = (v: number) => new Float64Array(n).fill(v);
    const withA = (cols: string[], a: number) => cols.map((c) => withAlpha(c, a));
    return {
      plots: {
        os: lvl(os),
        mid: lvl(50),
        ob: lvl(ob),
        rsiGlowO: glow && showRsi ? score : none,
        rsiGlowI: glow && showRsi ? score : none,
        rsi: showRsi ? score : none,
        fGlowO: glow && showF ? scaled : none,
        fGlowI: glow && showF ? scaled : none,
        signal: showF ? sigScaled : none,
        fisher: showF ? scaled : none,
      },
      colors: {
        os: new Array(n).fill(withAlpha(th.up, 0.6)),
        mid: new Array(n).fill(withAlpha(th.neutral, 0.5)),
        ob: new Array(n).fill(withAlpha(th.down, 0.6)),
        rsiGlowO: withA(rsiCol, 0.2),
        rsiGlowI: withA(rsiCol, 0.4),
        rsi: rsiCol,
        fGlowO: withA(fCol, 0.2),
        fGlowI: withA(fCol, 0.4),
        signal: new Array(n).fill(th.highlight),
        fisher: fCol,
      },
      fillColors: { 0: new Array(n).fill(effects ? withAlpha(th.neutral, 0.08) : null), 1: ovOb, 2: ovOs },
      markers,
      background,
      priceBackground: priceBg,
    };
  },
};

// ------------------------------------------------------------------ Adaptive Momentum Flow (Pine v3)

const AMF_MA = ["SMA", "EMA", "WMA", "DEMA", "ALMA"];
function amfAvg(src: S, len: number, type: string): S {
  switch (type) {
    case "SMA":
      return ta.sma(src, len);
    case "EMA":
      return ta.ema(src, len);
    case "DEMA": {
      const e = ta.ema(src, len);
      const ee = ta.ema(e, len);
      return Float64Array.from(e, (v, i) => 2 * v - ee[i]);
    }
    case "ALMA":
      return ta.alma(src, len, 0.85, 6);
    default:
      return ta.wma(src, len);
  }
}

/** AMF's f_dema: EMA with a per-bar length, started from 0 like the Pine (nz(val[1])). */
function demaVar(src: S, lens: Int32Array): S {
  const n = src.length;
  const out = ta.na(n);
  let e1 = 0;
  let e2 = 0;
  for (let i = 0; i < n; i++) {
    const a = 2 / (lens[i] + 1);
    if (src[i] === src[i] && lens[i] > 0) {
      e1 = a * src[i] + (1 - a) * e1;
      e2 = a * e1 + (1 - a) * e2;
    }
    out[i] = 2 * e1 - e2;
  }
  return out;
}

const amf: IndicatorDef = {
  id: "amf-v3",
  name: "Adaptive Momentum Flow",
  short: "AMF",
  category: "Momentum / oscillators",
  placement: "pane",
  themed: true,
  format: 0,
  inputs: [
    int("baseLength", "Base lookback length", 13, 1, 500, "Main oscillator"),
    int("smoothLength", "Smoothing length", 10, 1, 500, "Main oscillator"),
    pick("smoothType", "Smoothing MA type", "WMA", AMF_MA, "Main oscillator"),
    int("signalLength", "Signal line length", 10, 1, 500, "Signal line"),
    pick("signalType", "Signal line MA type", "ALMA", AMF_MA, "Signal line"),
    int("minLb", "Min adaptive lookback", 3, 1, 500, "Adaptive lookback"),
    int("maxLb", "Max adaptive lookback", 40, 1, 500, "Adaptive lookback"),
    flt("volSens", "Volatility sensitivity", 3.5, 0, 20, 0.1, "Adaptive lookback", "How strongly the lookback shortens when volatility rises."),
    int("lbSmooth", "Lookback smoothing length", 5, 1, 100, "Adaptive lookback"),
    flt("medMult", "Medium DEMA multiplier", 1.5, 1, 10, 0.1, "DEMA length multipliers"),
    flt("slowMult", "Slow DEMA multiplier", 2.5, 1, 10, 0.1, "DEMA length multipliers"),
    flt("steep", "Sigmoid steepness", 4, 0.1, 20, 0.1, "Continuous scoring"),
    int("atrNorm", "ATR normalization period", 14, 1, 500, "Continuous scoring"),
    flt("diffMult", "Difference multiplier", 1.5, 0.5, 10, 0.5, "Continuous scoring"),
    flt("wPf", "Price vs fast DEMA", 30, 0, 100, 1, "Scoring weights"),
    flt("wFm", "Fast vs medium DEMA", 30, 0, 100, 1, "Scoring weights"),
    flt("wMs", "Medium vs slow DEMA", 40, 0, 100, 1, "Scoring weights"),
    flag("adaptive", "Use adaptive levels", true, "Overbought / oversold", "Rolling percentile bands that contract in trends and expand in ranges."),
    int("adaptPeriod", "Adaptive period", 200, 50, 2000, "Overbought / oversold"),
    flt("upperPct", "Upper percentile", 90, 51, 99, 1, "Overbought / oversold"),
    flt("lowerPct", "Lower percentile", 10, 1, 49, 1, "Overbought / oversold"),
    flt("fixedOb", "Fixed overbought level", 70, -100, 100, 1, "Overbought / oversold"),
    flt("fixedOs", "Fixed oversold level", -70, -100, 100, 1, "Overbought / oversold"),
    flag("hist", "Show histogram", true, "Histogram", "Oscillator minus signal line, scaled to ±100 over 50 bars. Bright = accelerating, dim = decelerating."),
  ],
  plots: [
    { id: "zero", label: "Zero Line", color: STOCK.muted, noLegend: true },
    { id: "hist", label: "AMF Histogram", color: STOCK.up, style: "histogram", width: 3 },
    { id: "ob", label: "Overbought Level", color: withAlpha(STOCK.muted, 0.5) },
    { id: "os", label: "Oversold Level", color: withAlpha(STOCK.muted, 0.5) },
    { id: "obArea", label: "OB anchor", color: STOCK.down, display: "none" },
    { id: "osArea", label: "OS anchor", color: STOCK.up, display: "none" },
    { id: "main", label: "Adaptive Momentum Flow", color: STOCK.line, width: 3 },
    { id: "signal", label: "AMF Signal", color: STOCK.text, width: 3 },
  ],
  fills: [
    { a: "obArea", b: "ob", color: withAlpha(STOCK.down, 0.3) },
    { a: "osArea", b: "os", color: withAlpha(STOCK.up, 0.3) },
  ],
  compute(ctx, inp) {
    const n = ctx.n;
    const th = themed();
    const { high: H, low: L, close: C } = ctx.bars;
    const h = H.subarray(0, n) as S;
    const l = L.subarray(0, n) as S;
    const c = C.subarray(0, n) as S;
    const atr = ta.atr(h, l, c, 14);
    const avgAtr = ta.sma(atr, 50);
    const clamped = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const vr = avgAtr[i] > 0 ? atr[i] / avgAtr[i] : 1;
      const raw = num(inp, "baseLength") / Math.pow(vr, num(inp, "volSens"));
      clamped[i] = Math.max(num(inp, "minLb"), Math.min(num(inp, "maxLb"), raw));
    }
    const smoothLb = ta.ema(clamped, num(inp, "lbSmooth"));
    const fastL = new Int32Array(n);
    const medL = new Int32Array(n);
    const slowL = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const s = smoothLb[i];
      fastL[i] = s === s ? Math.max(1, Math.round(s)) : 0;
      medL[i] = s === s ? Math.max(1, Math.round(s * num(inp, "medMult"))) : 0;
      slowL[i] = s === s ? Math.max(1, Math.round(s * num(inp, "slowMult"))) : 0;
    }
    const df = demaVar(c, fastL);
    const dm = demaVar(c, medL);
    const ds = demaVar(c, slowL);
    const natr = ta.atr(h, l, c, num(inp, "atrNorm"));
    const k = num(inp, "steep");
    const dmul = num(inp, "diffMult");
    const sig = (x: number) => 2 / (1 + Math.exp(-k * x)) - 1;
    const wPf = num(inp, "wPf");
    const wFm = num(inp, "wFm");
    const wMs = num(inp, "wMs");
    const maxScore = wPf + wFm + wMs;
    const norm = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = natr[i];
      const pf = a > 0 ? ((c[i] - df[i]) / a) * dmul : 0;
      const fm = a > 0 ? ((df[i] - dm[i]) / a) * dmul : 0;
      const ms = a > 0 ? ((dm[i] - ds[i]) / a) * dmul : 0;
      const sc = sig(pf) * wPf + sig(fm) * wFm + sig(ms) * wMs;
      norm[i] = maxScore !== 0 ? (sc / maxScore) * 100 : 0;
    }
    const main = amfAvg(norm, num(inp, "smoothLength"), str(inp, "smoothType"));
    const signal = amfAvg(main, num(inp, "signalLength"), str(inp, "signalType"));
    const adaptive = bool(inp, "adaptive");
    const aOb = adaptive ? percentileNearestRank(main, num(inp, "adaptPeriod"), num(inp, "upperPct")) : null;
    const aOs = adaptive ? percentileNearestRank(main, num(inp, "adaptPeriod"), num(inp, "lowerPct")) : null;
    const ob = new Float64Array(n);
    const os = new Float64Array(n);
    const obArea = ta.na(n);
    const osArea = ta.na(n);
    for (let i = 0; i < n; i++) {
      ob[i] = aOb ? nz(aOb[i], num(inp, "fixedOb")) : num(inp, "fixedOb");
      os[i] = aOs ? nz(aOs[i], num(inp, "fixedOs")) : num(inp, "fixedOs");
      if (main[i] >= ob[i]) obArea[i] = main[i];
      if (main[i] <= os[i]) osArea[i] = main[i];
    }
    const histRaw = Float64Array.from(main, (v, i) => v - signal[i]);
    const absH = Float64Array.from(histRaw, (v) => Math.abs(v));
    const maxAbs = ta.highest(absH, 50);
    const hist = ta.na(n);
    const hCol: (string | null)[] = new Array(n).fill(null);
    const show = bool(inp, "hist");
    for (let i = 0; i < n; i++) {
      hist[i] = maxAbs[i] !== 0 && maxAbs[i] === maxAbs[i] ? (histRaw[i] / maxAbs[i]) * 100 : maxAbs[i] === 0 ? 0 : NaN;
      const prev = i > 0 ? nz(hist[i - 1]) : 0;
      const v = hist[i];
      hCol[i] = v >= 0 ? withAlpha(th.up, v >= prev ? 0.8 : 0.4) : withAlpha(th.down, v <= prev ? 0.8 : 0.4);
    }
    return {
      plots: { zero: new Float64Array(n), hist: show ? hist : ta.na(n), ob, os, obArea, osArea, main, signal },
      colors: { hist: hCol },
    };
  },
};

// ------------------------------------------------------------------ B3AR's Volume Oscillator

const BVO_MA = ["SMA", "EMA", "RMA", "WMA", "ALMA"];
const bvo: IndicatorDef = {
  id: "bvo",
  name: "B3AR's Volume Oscillator",
  short: "BVO",
  category: "Order flow",
  placement: "pane",
  themed: true,
  format: 2,
  enh: { force: true },
  inputs: [
    int("flowLen", "Flow length", 20, 1, 500, "Delta flow", "Bars over which buying and selling delta are averaged separately. Delta comes from the feed's trades (exact, not estimated)."),
    pick("maType", "Averaging type", "ALMA", BVO_MA, "Delta flow"),
    flt("almaOffset", "ALMA offset", 0.85, 0, 1, 0.05, "Delta flow"),
    flt("almaSigma", "ALMA sigma", 6, 0.5, 50, 0.5, "Delta flow"),
    int("smooth", "Smoothing", 3, 1, 100, "Delta flow"),
    int("sigLen", "Signal length", 6, 1, 100, "Delta flow"),
    pick("weight", "Delta weighting", "Effort vs Result", ["None", "Price Confirmation", "Effort vs Result"], "Delta flow", "None: raw delta.\nPrice Confirmation: delta scaled 0-1 by where price closed in the bar.\nEffort vs Result: delta scaled by how far price moved relative to the delta; large delta that price didn't follow is credited to the other side."),
    flt("absStrength", "Absorption strength", 1, 0, 2, 0.1, "Delta flow"),
    flt("upper", "Upper level", 40, -100, 100, 1, "Delta flow"),
    flt("lower", "Lower level", -40, -100, 100, 1, "Delta flow"),
    flag("signals", "Show cross signals in zones", true, "Display"),
    flag("regime", "Show regime background", false, "Display"),
    flag("mag", "Show volume magnitude", true, "Volume magnitude", "Columns between the levels showing each bar's delta size against its own history."),
    pick("magBasis", "Candle size", "Range", ["Range", "Body"], "Volume magnitude", "Range: the bar's intrabar swing in delta (from the footprint when the feed has trades; otherwise its net delta). Body: absolute net delta."),
    pick("magNorm", "Normalization", "Ratio", ["Percentile", "Ratio"], "Volume magnitude"),
    int("magLen", "Normalization lookback", 50, 20, 1000, "Volume magnitude"),
    flt("magCap", "Ratio cap", 3, 0.5, 20, 0.5, "Volume magnitude"),
    flt("magHeight", "Histogram height (% of half-band)", 100, 10, 100, 5, "Volume magnitude"),
    pick("magColor", "Color", "Delta Direction", ["Delta Direction", "Neutral"], "Volume magnitude"),
    flag("magSwap", "Swap direction colors", false, "Volume magnitude"),
    int("magTMin", "Transparency (largest candles)", 45, 0, 90, "Volume magnitude"),
    pick("effMode", "Absorption check", "Highlight", ["Off", "Highlight", "Filter"], "Effort vs result", "Highlight: cross signals backed by absorption are drawn larger. Filter: only those are shown."),
    int("effWindow", "Window (bars)", 3, 1, 50, "Effort vs result"),
    int("effNorm", "Normalization length", 50, 5, 1000, "Effort vs result"),
    flt("effMin", "Minimum effort", 1, 0, 20, 0.1, "Effort vs result"),
    flt("effMax", "Maximum efficiency", 0.25, -5, 0.95, 0.05, "Effort vs result"),
    int("effLook", "Confirmation lookback (bars)", 3, 1, 50, "Effort vs result"),
    flag("gap", "Show absorption gap", true, "Absorption gap", "A second flow on raw delta; the shaded gap to the main line is delta price didn't follow."),
    flag("gapRaw", "Show raw flow line", true, "Absorption gap"),
    flt("gapMin", "Signal gap", 20, 1, 200, 1, "Absorption gap"),
    flt("gapFull", "Full shade gap", 50, 5, 200, 5, "Absorption gap"),
    flag("gapSignals", "Show gap signals", true, "Absorption gap"),
    flag("effects", "Enhanced visual effects", true, "Look", "Smooth color gradients on the main line and the histogram."),
    flag("glow", "Line glow", false, "Look"),
    flt("gradLo", "Gradient lower bound", 15, 0, 49, 1, "Look"),
    flt("gradHi", "Gradient upper bound", 85, 51, 100, 1, "Look"),
  ],
  plots: [
    { id: "upper", label: "Upper Level", color: withAlpha(STOCK.down, 0.6) },
    { id: "mid", label: "Mid", color: withAlpha(STOCK.neutral, 0.5), noLegend: true },
    { id: "lower", label: "Lower Level", color: withAlpha(STOCK.up, 0.6) },
    { id: "mag", label: "Volume Magnitude", color: withAlpha(STOCK.neutral, 0.5), style: "columns" },
    { id: "glowO", label: "Main Glow Outer", color: withAlpha(STOCK.neutral, 0.2), width: 8, noLegend: true },
    { id: "glowI", label: "Main Glow Inner", color: withAlpha(STOCK.neutral, 0.4), width: 5, noLegend: true },
    { id: "raw", label: "Raw Flow", color: withAlpha(STOCK.neutral, 0.8), width: 1 },
    { id: "main", label: "Delta Flow", color: STOCK.neutral, width: 3 },
    { id: "signal", label: "Signal", color: STOCK.highlight, width: 1 },
  ],
  fills: [
    { a: "upper", b: "lower", color: withAlpha(STOCK.neutral, 0.08) },
    { a: "main", b: "raw", color: withAlpha(STOCK.up, 0.3) },
  ],
  compute(ctx, inp) {
    const n = ctx.n;
    const th = themed();
    const { open: O, high: H, low: L, close: C } = ctx.bars;
    const d = barDelta(ctx);
    const fp = ctx.footprint();
    const type = str(inp, "maType");
    const off = num(inp, "almaOffset");
    const sg = num(inp, "almaSigma");
    const ma = (s: S, len: number) => fMa(s, len, type, off, sg);
    const flowLen = num(inp, "flowLen");
    const upper = num(inp, "upper");
    const lower = num(inp, "lower");
    const effMin = num(inp, "effMin");
    const effMax = num(inp, "effMax");
    const effNorm = num(inp, "effNorm");
    // Per-bar effort vs result.
    const absD = Float64Array.from(d, Math.abs);
    const move = Float64Array.from(C.subarray(0, n), (c, i) => c - O[i]);
    const absM = Float64Array.from(move, Math.abs);
    const effAvg = ta.sma(absD, effNorm);
    const resAvg = ta.sma(absM, effNorm);
    const flowD = new Float64Array(n);
    const mode = str(inp, "weight");
    const absStr = num(inp, "absStrength");
    for (let i = 0; i < n; i++) {
      const effort = effAvg[i] > 0 ? d[i] / effAvg[i] : 0;
      const result = resAvg[i] > 0 ? move[i] / resAvg[i] : 0;
      const eff = effort !== 0 ? result / effort : 1;
      const evrRaw = (Math.min(eff, 1) - effMax) / Math.max(1 - effMax, 0.05);
      const big = Math.abs(effort) >= effMin;
      const evrW = big ? Math.max(-1, evrRaw < 0 ? evrRaw * absStr : evrRaw) : Math.max(evrRaw, 0);
      const clv = H[i] === L[i] ? 0 : (2 * C[i] - H[i] - L[i]) / (H[i] - L[i]);
      const w = mode === "Effort vs Result" ? evrW : mode === "Price Confirmation" ? 0.5 + 0.5 * clv * Math.sign(d[i]) : 1;
      flowD[i] = d[i] * w;
    }
    const flowOf = (src: S) => {
      const b = ma(Float64Array.from(src, (v) => Math.max(v, 0)), flowLen);
      const s = ma(Float64Array.from(src, (v) => Math.max(-v, 0)), flowLen);
      const raw = ta.na(n);
      for (let i = 0; i < n; i++) {
        const den = b[i] + s[i];
        raw[i] = den !== den ? NaN : den > 0 ? (100 * (b[i] - s[i])) / den : 0;
      }
      return ma(raw, num(inp, "smooth"));
    };
    const main = flowOf(flowD);
    const sig = ma(main, num(inp, "sigLen"));
    const rawLine = flowOf(d);
    const gapOn = bool(inp, "gap");
    // Windowed effort vs result for the absorption check.
    const win = num(inp, "effWindow");
    const effSum = sum(d, win);
    const pMove = ta.na(n);
    for (let i = win - 1; i < n; i++) pMove[i] = C[i] - O[i - win + 1];
    const eAvg = ta.sma(Float64Array.from(effSum, Math.abs), effNorm);
    const rAvg = ta.sma(Float64Array.from(pMove, Math.abs), effNorm);
    const look = num(inp, "effLook");
    let lastSellAbs = -1e9;
    let lastBuyAbs = -1e9;
    const effMode = str(inp, "effMode");
    const markers: Marker[] = [];
    const th0 = th;
    const effects = bool(inp, "effects");
    const gLo = num(inp, "gradLo");
    const gHi = num(inp, "gradHi");
    const mainCol: string[] = new Array(n);
    const gapCol: (string | null)[] = new Array(n).fill(null);
    const upSpan = upper;
    const loSpan = -lower;
    let prevGapBull = false;
    let prevGapBear = false;
    for (let i = 0; i < n; i++) {
      const effort = eAvg[i] > 0 ? effSum[i] / eAvg[i] : 0;
      const result = rAvg[i] > 0 ? pMove[i] / rAvg[i] : 0;
      const efficiency = Math.abs(effort) >= effMin ? result / effort : NaN;
      if (effort <= -effMin && efficiency <= effMax) lastSellAbs = i;
      if (effort >= effMin && efficiency <= effMax) lastBuyAbs = i;
      const bullAbs = i - lastSellAbs < look;
      const bearAbs = i - lastBuyAbs < look;
      const bullCross = crossUp(main, sig, i) && main[i] < lower;
      const bearCross = crossDn(main, sig, i) && main[i] > upper;
      const bullShow = bullCross && (effMode !== "Filter" || bullAbs);
      const bearShow = bearCross && (effMode !== "Filter" || bearAbs);
      const bullBacked = bullShow && effMode !== "Off" && bullAbs;
      const bearBacked = bearShow && effMode !== "Off" && bearAbs;
      if (bool(inp, "signals")) {
        if (bullShow) markers.push({ i, shape: "triangleUp", position: "price", price: main[i], color: th0.up, size: bullBacked ? 7 : 4 });
        if (bearShow) markers.push({ i, shape: "triangleDown", position: "price", price: main[i], color: th0.down, size: bearBacked ? 7 : 4 });
      }
      const gap = main[i] - rawLine[i];
      const gBull = rawLine[i] < lower && gap >= num(inp, "gapMin");
      const gBear = rawLine[i] > upper && gap <= -num(inp, "gapMin");
      if (gapOn && bool(inp, "gapSignals")) {
        if (gBull && !prevGapBull) markers.push({ i, shape: "diamond", position: "price", price: rawLine[i], color: th0.up, size: 4 });
        if (gBear && !prevGapBear) markers.push({ i, shape: "diamond", position: "price", price: rawLine[i], color: th0.down, size: 4 });
      }
      prevGapBull = gBull;
      prevGapBear = gBear;
      if (gapOn && gap === gap) {
        const s = Math.min(Math.abs(gap) / num(inp, "gapFull"), 1);
        gapCol[i] = withAlpha(gap >= 0 ? th0.up : th0.down, 1 - (90 - 45 * s) / 100);
      }
      const m = main[i];
      const ns = m >= 0 ? 50 + (upSpan !== 0 ? (m / upSpan) * 30 : 0) : 50 - (loSpan !== 0 ? (-m / loSpan) * 30 : 0);
      if (effects) mainCol[i] = lineColor(ns, gLo, gHi, 20, 80, true, th0);
      else {
        const mb = lower / 2;
        const mu = upper / 2;
        mainCol[i] = m !== m ? th0.neutral : m <= lower ? th0.up : m <= mb ? mixColor(th0.up, th0.neutral, 0.5) : m < mu ? th0.neutral : m < upper ? mixColor(th0.neutral, th0.down, 0.5) : th0.down;
      }
    }
    // Volume magnitude columns.
    const magSize = new Float64Array(n);
    const useRange = str(inp, "magBasis") === "Range";
    for (let i = 0; i < n; i++) magSize[i] = useRange && fp && fp.has(i) ? fp.dMax[i] - fp.dMin[i] : Math.abs(d[i]);
    const magLen = num(inp, "magLen");
    const pctMode = str(inp, "magNorm") === "Percentile";
    const magAvg = ta.sma(magSize, magLen);
    const magPr = pctMode ? ta.percentrank(magSize, magLen) : null;
    const mag = ta.na(n);
    const magCol: (string | null)[] = new Array(n).fill(null);
    const tMin = num(inp, "magTMin");
    for (let i = 0; i < n; i++) {
      const norm = magPr ? magPr[i] / 100 : magAvg[i] > 0 ? Math.min(magSize[i] / magAvg[i] / num(inp, "magCap"), 1) : NaN;
      const up = d[i] >= 0;
      const span = up ? upper : -lower;
      mag[i] = (up ? 1 : -1) * nz(norm) * span * (num(inp, "magHeight") / 100);
      const side = up !== bool(inp, "magSwap") ? th0.up : th0.down;
      const ramp = effects ? mixColor(th0.neutral, side, nz(norm)) : side;
      const tr = Math.round(Math.min(95, tMin + 40 * (1 - nz(norm))));
      magCol[i] = str(inp, "magColor") === "Delta Direction" ? withAlpha(ramp, 1 - tr / 100) : withAlpha(th0.neutral, 1 - Math.min(95, tMin + 20) / 100);
    }
    const lvl = (v: number) => new Float64Array(n).fill(v);
    const glow = bool(inp, "glow");
    const none = ta.na(n);
    return {
      plots: {
        upper: lvl(upper),
        mid: lvl(0),
        lower: lvl(lower),
        mag: bool(inp, "mag") ? mag : none,
        glowO: glow ? main : none,
        glowI: glow ? main : none,
        raw: gapOn ? rawLine : none,
        main,
        signal: sig,
      },
      colors: {
        upper: new Array(n).fill(withAlpha(th0.down, 0.6)),
        mid: new Array(n).fill(withAlpha(th0.neutral, 0.5)),
        lower: new Array(n).fill(withAlpha(th0.up, 0.6)),
        mag: magCol,
        glowO: mainCol.map((c) => withAlpha(c, 0.2)),
        glowI: mainCol.map((c) => withAlpha(c, 0.4)),
        raw: new Array(n).fill(bool(inp, "gapRaw") ? withAlpha(th0.neutral, 0.8) : null),
        main: mainCol,
        signal: new Array(n).fill(th0.highlight),
      },
      fillColors: { 0: new Array(n).fill(withAlpha(th0.neutral, 0.08)), 1: gapCol },
      markers,
      background: bool(inp, "regime") ? mainCol.map((c) => withAlpha(c, 0.1)) : undefined,
    };
  },
};

// ------------------------------------------------------------------ Contrarian Crowd Oscillator

const cco: IndicatorDef = {
  id: "cco",
  name: "Contrarian Crowd Oscillator",
  short: "CCO",
  category: "Momentum / oscillators",
  placement: "pane",
  themed: true,
  enh: { main: "consensus" },
  format: 2,
  inputs: [
    int("rsiLen", "RSI length", 14, 5, 50, "Oscillators"),
    int("stochLen", "Stochastic length", 14, 5, 50, "Oscillators"),
    int("cciLen", "CCI length", 20, 5, 50, "Oscillators"),
    int("wprLen", "Williams %R length", 14, 5, 50, "Oscillators"),
    int("rocLen", "ROC length", 12, 5, 50, "Oscillators"),
    int("mfiLen", "MFI length", 14, 5, 50, "Oscillators"),
    int("smooth", "Consensus smoothing", 3, 1, 10, "Consensus"),
    int("pctLb", "Percentile lookback", 100, 50, 500, "Consensus", "Lookback for the percentile rank of CCI and ROC."),
    flag("useRsi", "Include RSI", true, "Included oscillators"),
    flag("useStoch", "Include Stochastic", true, "Included oscillators"),
    flag("useWpr", "Include Williams %R", true, "Included oscillators"),
    flag("useCci", "Include CCI", true, "Included oscillators"),
    flag("useRoc", "Include ROC", true, "Included oscillators"),
    flag("useMfi", "Include MFI", true, "Included oscillators"),
    flag("regime", "Show consensus regimes", true, "Display"),
    flag("individual", "Show individual oscillators", false, "Display"),
    flag("div", "Show divergence signals", true, "Display"),
    flag("weighted", "Weight by reliability", true, "Advanced", "RSI 1.0, Stochastic 0.8, Williams 0.7, CCI 1.2, ROC 1.1, MFI 0.9."),
    flag("momentum", "Detect consensus momentum", true, "Advanced"),
  ],
  plots: [
    { id: "strength", label: "Consensus Strength", color: STOCK.highlight, width: 2, hidden: true },
    { id: "rsi", label: "RSI", color: withAlpha(STOCK.up, 0.8) },
    { id: "stoch", label: "Stochastic", color: withAlpha(STOCK.line, 0.8) },
    { id: "wpr", label: "Williams %R", color: withAlpha(STOCK.neutral, 0.8) },
    { id: "consensus", label: "Crowd Consensus", color: STOCK.neutral, width: 3 },
  ],
  hlines: [
    { id: "os", label: "Oversold", value: 20, color: withAlpha(STOCK.up, 0.6), dashed: true },
    { id: "mid", label: "Neutral", value: 50, color: withAlpha(STOCK.neutral, 0.5) },
    { id: "ob", label: "Overbought", value: 80, color: withAlpha(STOCK.down, 0.6), dashed: true },
  ],
  compute(ctx, inp) {
    const n = ctx.n;
    const th = themed();
    const { high: H, low: L, close: C, volume: V } = ctx.bars;
    const h = H.subarray(0, n) as S;
    const l = L.subarray(0, n) as S;
    const c = C.subarray(0, n) as S;
    const lb = num(inp, "pctLb");
    const fifty = () => new Float64Array(n).fill(50);
    const rsi = bool(inp, "useRsi") ? ta.rsi(c, num(inp, "rsiLen")) : fifty();
    const stoch = bool(inp, "useStoch") ? ta.stoch(c, h, l, num(inp, "stochLen")) : fifty();
    let wpr = fifty();
    if (bool(inp, "useWpr")) {
      const wl = num(inp, "wprLen");
      const hh = ta.highest(h, wl);
      const ll = ta.lowest(l, wl);
      wpr = Float64Array.from(c, (v, i) => (100 * (v - hh[i])) / (hh[i] - ll[i]) + 100);
    }
    const cci = bool(inp, "useCci") ? ta.percentrank(ta.cci(c, num(inp, "cciLen")), lb) : fifty();
    const roc = bool(inp, "useRoc") ? ta.percentrank(ta.roc(c, num(inp, "rocLen")), lb) : fifty();
    const hlc3 = Float64Array.from(c, (v, i) => (h[i] + l[i] + v) / 3);
    const mf = bool(inp, "useMfi") ? mfi(hlc3, V.subarray(0, n) as S, num(inp, "mfiLen")) : fifty();
    const wr = bool(inp, "weighted");
    const parts: [boolean, S, number][] = [
      [bool(inp, "useRsi"), rsi, 1],
      [bool(inp, "useStoch"), stoch, wr ? 0.8 : 1],
      [bool(inp, "useWpr"), wpr, wr ? 0.7 : 1],
      [bool(inp, "useCci"), cci, wr ? 1.2 : 1],
      [bool(inp, "useRoc"), roc, wr ? 1.1 : 1],
      [bool(inp, "useMfi"), mf, wr ? 0.9 : 1],
    ];
    const used = parts.filter((p) => p[0]);
    const raw = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let tv = 0;
      let tw = 0;
      for (const [, s, w] of used) {
        tv += s[i] * w;
        tw += w;
      }
      raw[i] = tw > 0 ? tv / tw : 50;
    }
    const score = ta.sma(raw, num(inp, "smooth"));
    const strength = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      if (used.length < 2) continue;
      let vs = 0;
      for (const [, s] of used) vs += (s[i] - score[i]) ** 2;
      strength[i] = Math.max(0, 100 - Math.sqrt(vs / used.length) * 2);
    }
    const modBear = mixColor(th.up, th.neutral, 0.5);
    const modBull = mixColor(th.neutral, th.down, 0.5);
    const col = Array.from(score, (v) => (v !== v ? th.neutral : v <= 20 ? th.up : v <= 40 ? modBear : v < 60 ? th.neutral : v < 80 ? modBull : th.down));
    const mom = bool(inp, "momentum") ? ta.change(score, 5) : new Float64Array(n);
    const hi20 = ta.highest(c, 20);
    const lo20 = ta.lowest(c, 20);
    const markers: Marker[] = [];
    if (bool(inp, "div")) {
      for (let i = 0; i < n; i++) {
        if (c[i] === hi20[i] && mom[i] < -3 && score[i] > 60) markers.push({ i, shape: "cross", position: "price", price: 97, color: th.down, size: 5 });
        if (c[i] === lo20[i] && mom[i] > 3 && score[i] < 40) markers.push({ i, shape: "cross", position: "price", price: 3, color: th.up, size: 5 });
      }
    }
    const ind = bool(inp, "individual");
    const none = ta.na(n);
    return {
      plots: { consensus: score, strength, rsi: ind ? rsi : none, stoch: ind ? stoch : none, wpr: ind ? wpr : none },
      colors: {
        consensus: col,
        rsi: new Array(n).fill(withAlpha(th.up, 0.8)),
        stoch: new Array(n).fill(withAlpha(th.line, 0.8)),
        wpr: new Array(n).fill(withAlpha(th.neutral, 0.8)),
        strength: new Array(n).fill(th.highlight),
      },
      markers,
      background: bool(inp, "regime") ? col.map((x) => withAlpha(x, 0.1)) : undefined,
    };
  },
};


// ------------------------------------------------------------------ PRISM

/** PRISM's calcPoly: least-squares polynomial (x scaled to 0..1, oldest bar first) evaluated at the newest bar. */
function polyRegression(src: S, len: number, deg: number): S {
  const n = src.length;
  const out = ta.na(n);
  const dim = deg + 1;
  // Power sums of x don't depend on the data.
  const lenM1 = len - 1;
  const psum = new Float64Array(9);
  for (let i = 0; i < len; i++) {
    const x = i / lenM1;
    let xp = 1;
    for (let k = 0; k <= 8; k++) {
      psum[k] += xp;
      xp *= x;
    }
  }
  const xs = new Float64Array(len);
  for (let i = 0; i < len; i++) xs[i] = i / lenM1;
  const A = new Float64Array(dim * (dim + 1));
  const co = new Float64Array(dim);
  const dsum = new Float64Array(5);
  const w = dim + 1;
  for (let t = len - 1; t < n; t++) {
    dsum.fill(0);
    let ok = true;
    for (let i = 0; i < len; i++) {
      const y = src[t - (len - 1 - i)];
      if (y !== y) {
        ok = false;
        break;
      }
      const x = xs[i];
      let xp = 1;
      for (let k = 0; k < dim; k++) {
        dsum[k] += xp * y;
        xp *= x;
      }
    }
    if (!ok) continue;
    for (let r = 0; r < dim; r++) {
      for (let c = 0; c < dim; c++) A[r * w + c] = psum[r + c];
      A[r * w + dim] = dsum[r];
    }
    // Gaussian elimination with partial pivoting, as in the Pine.
    for (let col = 0; col <= dim - 2; col++) {
      let piv = col;
      let pmax = Math.abs(A[col * w + col]);
      for (let row = col + 1; row < dim; row++) {
        const v = Math.abs(A[row * w + col]);
        if (v > pmax) {
          pmax = v;
          piv = row;
        }
      }
      if (piv !== col)
        for (let k = 0; k <= dim; k++) {
          const tmp = A[col * w + k];
          A[col * w + k] = A[piv * w + k];
          A[piv * w + k] = tmp;
        }
      const pivot = A[col * w + col];
      if (Math.abs(pivot) > 1e-10)
        for (let row = col + 1; row < dim; row++) {
          const f = A[row * w + col] / pivot;
          for (let k = col; k <= dim; k++) A[row * w + k] -= f * A[col * w + k];
        }
    }
    co.fill(0);
    for (let ii = 0; ii < dim; ii++) {
      const r = dim - 1 - ii;
      let val = A[r * w + dim];
      for (let c = r + 1; c < dim; c++) val -= A[r * w + c] * co[c];
      const diag = A[r * w + r];
      co[r] = Math.abs(diag) > 1e-10 ? val / diag : 0;
    }
    let v = 0;
    for (let k = 0; k < dim; k++) v += co[k];
    out[t] = v;
  }
  return out;
}

/** PRISM's calcSupertrend (bands on its source, ATR by the chosen smoothing). Direction -1 = bullish. */
function prismSupertrend(src: S, factor: number, atr: S): { st: S; dir: Int8Array } {
  const n = src.length;
  const st = ta.na(n);
  const dir = new Int8Array(n);
  let pu = NaN;
  let pl = NaN;
  let prevSt = NaN;
  let d = 1;
  for (let i = 0; i < n; i++) {
    let upper = src[i] + factor * atr[i];
    let lower = src[i] - factor * atr[i];
    const prevUpper = pu === pu ? pu : upper;
    const prevLower = pl === pl ? pl : lower;
    const s1 = i > 0 ? src[i - 1] : NaN;
    lower = lower > prevLower || s1 < prevLower ? lower : prevLower;
    upper = upper < prevUpper || s1 > prevUpper ? upper : prevUpper;
    if (prevSt !== prevSt) d = 1;
    else if (prevSt === prevUpper) d = src[i] > upper ? -1 : 1;
    else d = src[i] < lower ? 1 : -1;
    st[i] = d === -1 ? lower : upper;
    dir[i] = d;
    pu = upper;
    pl = lower;
    prevSt = st[i];
  }
  return { st, dir };
}

const PIN_SIZE: Record<string, number> = { Tiny: 3, Small: 5, Normal: 7, Large: 9, Huge: 12 };

const prism: IndicatorDef = {
  id: "prism",
  name: "PRISM · Polynomial Regression Signal Monitor",
  short: "PRISM",
  category: "Trend",
  placement: "overlay",
  format: "price",
  inputs: [
    srcInput(),
    int("length", "Length", 40, 10, 500, "Polynomial regression"),
    int("degree", "Degree", 4, 1, 4, "Polynomial regression"),
    flag("cascade", "Cascaded mode (off = parallel)", false, "Supertrend architecture", "On: Supertrend 2 runs on Supertrend 1's line, a double-banded hysteresis.\nOff: both run on the regression line, and a signal fires when both agree."),
    flt("st1Factor", "Supertrend 1 factor", 0.1, 0, 20, 0.1, "Supertrend 1"),
    int("st1Period", "Supertrend 1 ATR period", 10, 1, 500, "Supertrend 1"),
    flt("st2Factor", "Supertrend 2 factor", 0.4, 0, 20, 0.1, "Supertrend 2 (confirmation)"),
    int("st2Period", "Supertrend 2 ATR period", 20, 1, 500, "Supertrend 2 (confirmation)"),
    pick("atrType", "ATR smoothing", "SMA", ["RMA", "EMA", "SMA"], "ATR", "RMA: Wilder's smoothing, smooth and stable. EMA: bands react faster to volatility changes. SMA: equal weighting, in between."),
    { id: "bullColor", label: "Bullish color", type: "color", default: STOCK.up, group: "Appearance" },
    { id: "bearColor", label: "Bearish color", type: "color", default: STOCK.down, group: "Appearance" },
    pick("sigSize", "Signal size", "Small", ["Tiny", "Small", "Normal", "Large", "Huge"], "Appearance"),
    flt("sigOff", "Signal offset (ATR)", 0.4, 0, 2, 0.1, "Appearance"),
    flag("showPoly", "Show polynomial line", true, "Appearance"),
    flag("showSt1", "Show ST1 line", true, "Appearance"),
    flag("showSt2", "Show ST2 line", true, "Appearance"),
    flag("showFill", "Show fill between STs", true, "Appearance"),
  ],
  plots: [
    { id: "poly", label: "Poly Regression", color: withAlpha(STOCK.up, 0.4), width: 1 },
    { id: "st1", label: "Supertrend 1", color: withAlpha(STOCK.up, 0.6), width: 2 },
    { id: "st2", label: "Supertrend 2", color: withAlpha(STOCK.up, 0.9), width: 3 },
  ],
  fills: [{ a: "st1", b: "st2", color: withAlpha(STOCK.up, 0.15) }],
  compute(ctx, inp) {
    const n = ctx.n;
    const { high: H, low: L, close: C } = ctx.bars;
    const src = sourceOf(ctx, inp).subarray(0, n) as S;
    const poly = polyRegression(src, num(inp, "length"), Math.max(1, Math.min(4, num(inp, "degree"))));
    const tr = ta.na(n);
    for (let i = 1; i < n; i++) tr[i] = Math.max(H[i] - L[i], Math.abs(H[i] - C[i - 1]), Math.abs(L[i] - C[i - 1]));
    const atrOf = (p: number) => {
      const t = str(inp, "atrType");
      return t === "EMA" ? ta.ema(tr, p) : t === "SMA" ? ta.sma(tr, p) : ta.rma(tr, p);
    };
    const a1 = atrOf(num(inp, "st1Period"));
    const a2 = atrOf(num(inp, "st2Period"));
    const s1 = prismSupertrend(poly, num(inp, "st1Factor"), a1);
    const cascade = bool(inp, "cascade");
    const s2 = prismSupertrend(cascade ? s1.st : poly, num(inp, "st2Factor"), a2);
    const bull = String(inp.bullColor);
    const bear = String(inp.bearColor);
    const atr14 = ta.atr(H.subarray(0, n) as S, L.subarray(0, n) as S, C.subarray(0, n) as S, 14);
    const off = num(inp, "sigOff");
    const size = PIN_SIZE[str(inp, "sigSize")] ?? 5;
    const markers: Marker[] = [];
    const cPoly: string[] = new Array(n);
    const c1: string[] = new Array(n);
    const c2: string[] = new Array(n);
    const cf: (string | null)[] = new Array(n);
    let lastDir = 1;
    let lastSignal = 0;
    for (let i = 0; i < n; i++) {
      if (s1.dir[i] === -1 && s2.dir[i] === -1) lastDir = -1;
      else if (s1.dir[i] === 1 && s2.dir[i] === 1) lastDir = 1;
      const cur = cascade ? s2.dir[i] : lastDir;
      let rawBull = false;
      let rawBear = false;
      if (i > 0) {
        if (cascade) {
          rawBull = s2.dir[i] === -1 && s2.dir[i - 1] === 1;
          rawBear = s2.dir[i] === 1 && s2.dir[i - 1] === -1;
        } else {
          const nowBull = s1.dir[i] === -1 && s2.dir[i] === -1;
          const nowBear = s1.dir[i] === 1 && s2.dir[i] === 1;
          const wasBull = s1.dir[i - 1] === -1 && s2.dir[i - 1] === -1;
          const wasBear = s1.dir[i - 1] === 1 && s2.dir[i - 1] === 1;
          rawBull = nowBull && !wasBull;
          rawBear = nowBear && !wasBear;
        }
      }
      const isBull = rawBull && lastSignal !== 1;
      const isBear = rawBear && lastSignal !== -1;
      if (isBull) lastSignal = 1;
      if (isBear) lastSignal = -1;
      const so = atr14[i] * off;
      if (isBull && so === so) markers.push({ i, shape: "triangleUp", position: "price", price: L[i] - so, color: bull, size });
      if (isBear && so === so) markers.push({ i, shape: "triangleDown", position: "price", price: H[i] + so, color: bear, size });
      const col = cur === 1 ? bear : bull;
      cPoly[i] = withAlpha(col, 0.4);
      c1[i] = withAlpha(col, 0.6);
      c2[i] = withAlpha(col, 0.9);
      cf[i] = withAlpha(col, 0.15);
    }
    const none = ta.na(n);
    const show1 = bool(inp, "showSt1");
    const show2 = bool(inp, "showSt2");
    return {
      plots: { poly: bool(inp, "showPoly") ? poly : none, st1: show1 ? s1.st : none, st2: show2 ? s2.st : none },
      colors: { poly: cPoly, st1: c1, st2: c2 },
      fillColors: { 0: bool(inp, "showFill") && show1 && show2 ? cf : new Array(n).fill(null) },
      markers,
    };
  },
};

export const B3AR_DEFS: IndicatorDef[] = [prism, trendCloud, priceExtremeBands, deadSimpleReversal, volumePressure, fisherRsi, amf, bvo, cco];
