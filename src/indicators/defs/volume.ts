import * as ta from "../ta";
import type { ComputeContext, IndicatorDef, Inputs, Marker } from "../types";
import { C, alpha, bool, lenInput, num, parseDateTime, sourceOf, srcInput, str } from "../util";

const UP_VOL = alpha("#26A69A", 0.5);
const DOWN_VOL = alpha("#EF5350", 0.5);

function volumeColors(ctx: ComputeContext): (string | null)[] {
  const { open, close } = ctx.bars;
  const out = new Array<string | null>(ctx.n);
  for (let i = 0; i < ctx.n; i++) out[i] = close[i] >= open[i] ? UP_VOL : DOWN_VOL;
  return out;
}

/** VWAP with standard deviation bands, resetting whenever `key` changes; NaN where key < 0. */
function anchoredVwap(src: Float64Array, vol: Float64Array, key: ArrayLike<number>, from = 0) {
  const n = src.length;
  const vwap = ta.na(n);
  const sd = ta.na(n);
  const breaks = new Uint8Array(n);
  let pv = 0;
  let v = 0;
  let pv2 = 0;
  let prevKey = NaN;
  for (let i = from; i < n; i++) {
    const k = key[i];
    if (k < 0) {
      prevKey = NaN;
      continue;
    }
    if (k !== prevKey) {
      pv = v = pv2 = 0;
      prevKey = k;
      breaks[i] = 1;
    }
    pv += src[i] * vol[i];
    pv2 += src[i] * src[i] * vol[i];
    v += vol[i];
    if (v > 0) {
      const m = pv / v;
      vwap[i] = m;
      sd[i] = Math.sqrt(Math.max(0, pv2 / v - m * m));
    }
  }
  return { vwap, sd, breaks };
}

const BAND_INPUTS = [
  { id: "band1", label: "Band 1", type: "bool" as const, default: true, group: "Bands" },
  { id: "mult1", label: "Band 1 multiplier", type: "float" as const, default: 1, step: 0.5, group: "Bands" },
  { id: "band2", label: "Band 2", type: "bool" as const, default: false, group: "Bands" },
  { id: "mult2", label: "Band 2 multiplier", type: "float" as const, default: 2, step: 0.5, group: "Bands" },
  { id: "band3", label: "Band 3", type: "bool" as const, default: false, group: "Bands" },
  { id: "mult3", label: "Band 3 multiplier", type: "float" as const, default: 3, step: 0.5, group: "Bands" },
];

const BAND_PLOTS = [
  { id: "u1", label: "Upper band 1", color: C.green },
  { id: "l1", label: "Lower band 1", color: C.green },
  { id: "u2", label: "Upper band 2", color: "#808000" },
  { id: "l2", label: "Lower band 2", color: "#808000" },
  { id: "u3", label: "Upper band 3", color: C.teal },
  { id: "l3", label: "Lower band 3", color: C.teal },
];

function bandPlots(inp: Inputs, vwap: Float64Array, sd: Float64Array, n: number): Record<string, Float64Array> {
  const out: Record<string, Float64Array> = { vwap };
  for (const k of [1, 2, 3]) {
    const on = bool(inp, `band${k}`);
    const m = num(inp, `mult${k}`);
    const u = ta.na(n);
    const l = ta.na(n);
    if (on) {
      for (let i = 0; i < n; i++) {
        u[i] = vwap[i] + m * sd[i];
        l[i] = vwap[i] - m * sd[i];
      }
    }
    out[`u${k}`] = u;
    out[`l${k}`] = l;
  }
  return out;
}

const BAND_FILLS = [
  { a: "u1", b: "l1", color: alpha(C.green, 0.05) },
  { a: "u2", b: "u1", color: alpha("#808000", 0.05) },
  { a: "l1", b: "l2", color: alpha("#808000", 0.05) },
];

export const VOLUME: IndicatorDef[] = [
  {
    id: "volume",
    name: "Volume",
    short: "Vol",
    category: "Volume",
    placement: "overlay",
    ownScale: { heightFraction: 0.2 },
    autoscale: false,
    format: "volume",
    inputs: [{ id: "showMa", label: "Show MA", type: "bool", default: false }, lenInput(20, "MA length", "maLength")],
    plots: [
      { id: "vol", label: "Volume", color: UP_VOL, style: "columns" },
      { id: "ma", label: "Volume MA", color: C.blue },
    ],
    compute: (ctx, inp) => {
      const vol = ctx.source("volume");
      return {
        plots: { vol: Float64Array.from(vol), ma: bool(inp, "showMa") ? ta.sma(vol, num(inp, "maLength")) : ta.na(ctx.n) },
        colors: { vol: volumeColors(ctx) },
      };
    },
  },
  {
    id: "volume-ma",
    name: "Volume with moving average",
    short: "Volume",
    category: "Volume",
    placement: "pane",
    format: "volume",
    inputs: [lenInput(20, "MA length", "maLength"), { id: "maType", label: "MA type", type: "select", default: "SMA", options: ["SMA", "EMA", "WMA"] }],
    plots: [
      { id: "vol", label: "Volume", color: UP_VOL, style: "columns" },
      { id: "ma", label: "Volume MA", color: C.blue },
    ],
    compute: (ctx, inp) => {
      const vol = Float64Array.from(ctx.source("volume"));
      return { plots: { vol, ma: ta.ma(str(inp, "maType"), vol, num(inp, "maLength")) }, colors: { vol: volumeColors(ctx) } };
    },
  },
  {
    id: "vwap",
    name: "VWAP (session)",
    short: "VWAP",
    category: "Volume",
    placement: "overlay",
    format: "price",
    inputs: [{ id: "anchor", label: "Anchor period", type: "select", default: "Session", options: ["Session", "RTH", "Week", "Month"] }, srcInput("hlc3"), ...BAND_INPUTS],
    plots: [{ id: "vwap", label: "VWAP", color: C.blue, width: 2 }, ...BAND_PLOTS],
    fills: BAND_FILLS,
    compute: (ctx, inp) => {
      const s = ctx.sessions();
      const a = str(inp, "anchor");
      let key: ArrayLike<number>;
      if (a === "Week") key = s.weekId;
      else if (a === "Month") key = s.monthId;
      else if (a === "RTH") key = Int32Array.from(s.sessionId, (sid, i) => (s.rth[i] ? sid : -1));
      else key = s.sessionId;
      const { vwap, sd, breaks } = anchoredVwap(sourceOf(ctx, inp), ctx.source("volume"), key);
      return { plots: bandPlots(inp, vwap, sd, ctx.n), breaks };
    },
  },
  {
    id: "avwap",
    name: "Anchored VWAP",
    short: "AVWAP",
    category: "Volume",
    placement: "overlay",
    format: "price",
    inputs: [
      { id: "anchor", label: "Anchor (YYYY-MM-DD HH:MM, chart time zone)", type: "datetime", default: "", tooltip: "Leave empty to anchor at the latest RTH open" },
      srcInput("hlc3"),
      ...BAND_INPUTS.map((b) => (b.type === "bool" ? { ...b, default: false } : b)),
    ],
    plots: [{ id: "vwap", label: "Anchored VWAP", color: C.purple, width: 2 }, ...BAND_PLOTS],
    fills: BAND_FILLS,
    compute: (ctx, inp) => {
      const { n, bars } = ctx;
      let from = -1;
      const text = str(inp, "anchor").trim();
      if (text) {
        const t = parseDateTime(text, ctx.tz);
        if (t === t) {
          from = bars.indexAtOrBefore(t);
          if (from < 0) from = 0;
          else if (bars.time[from] < t) from++;
        }
      } else {
        const s = ctx.sessions();
        for (let i = n - 1; i >= 0; i--) {
          if (s.rth[i] && (i === 0 || !s.rth[i - 1] || s.sessionId[i - 1] !== s.sessionId[i])) {
            from = i;
            break;
          }
        }
        if (from < 0) from = Math.max(0, n - 200);
      }
      if (from < 0 || from >= n) return { plots: bandPlots(inp, ta.na(n), ta.na(n), n) };
      const key = new Int32Array(n);
      const { vwap, sd } = anchoredVwap(sourceOf(ctx, inp), ctx.source("volume"), key, from);
      return { plots: bandPlots(inp, vwap, sd, n), markers: [{ i: from, shape: "triangleUp", position: "below", color: C.purple, text: "Anchor" }] };
    },
  },
  {
    id: "rvol",
    name: "Relative Volume at Time (RVOL)",
    short: "RVOL",
    category: "Volume",
    placement: "pane",
    format: 2,
    inputs: [lenInput(10, "Sessions to average", "sessions"), { id: "mode", label: "Calculation", type: "select", default: "Per bar", options: ["Per bar", "Cumulative"] }, { id: "high", label: "Highlight above", type: "float", default: 2, step: 0.1 }],
    plots: [{ id: "rvol", label: "RVOL", color: C.teal, style: "columns" }],
    hlines: [{ id: "one", label: "Average (1.0)", value: 1, color: C.gray, dashed: true }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      const s = ctx.sessions();
      const vol = ctx.source("volume");
      const lookback = num(inp, "sessions");
      const cumulative = str(inp, "mode") === "Cumulative";
      const hi = num(inp, "high");
      const history = new Map<number, number[]>();
      const rvol = ta.na(n);
      const colors = new Array<string | null>(n).fill(null);
      let cum = 0;
      for (let i = 0; i < n; i++) {
        if (i === 0 || s.sessionId[i] !== s.sessionId[i - 1]) cum = 0;
        cum += vol[i];
        const key = Math.round((ctx.bars.time[i] - s.sessionStart[i]) / 60);
        const value = cumulative ? cum : vol[i];
        const past = history.get(key);
        if (past && past.length) {
          const avg = past.reduce((a, b) => a + b, 0) / past.length;
          if (avg > 0) {
            rvol[i] = value / avg;
            colors[i] = rvol[i] >= hi ? C.orange : rvol[i] >= 1 ? C.teal : alpha(C.gray, 0.6);
          }
        }
        // Completed bars feed the averages for later sessions (the forming bar does not).
        if (i < n - 1) {
          const arr = history.get(key) ?? [];
          arr.push(value);
          if (arr.length > lookback) arr.shift();
          history.set(key, arr);
        }
      }
      return { plots: { rvol }, colors: { rvol: colors } };
    },
  },
];

// ------------------------------------------------------------------ batch 3

const VOL = "Volume";

function periodKey(ctx: ComputeContext, period: string): ArrayLike<number> {
  const s = ctx.sessions();
  if (period === "Week") return s.weekId;
  if (period === "Month") return s.monthId;
  return s.sessionId;
}

function breaksOf(key: ArrayLike<number>): Uint8Array {
  const b = new Uint8Array(key.length);
  for (let i = 1; i < key.length; i++) if (key[i] !== key[i - 1]) b[i] = 1;
  return b;
}

/** Money flow multiplier x volume (used by ADL and CMF). */
function mfv(ctx: ComputeContext): Float64Array {
  const { high: h, low: l, close: c, volume: v } = ctx.bars;
  return Float64Array.from({ length: ctx.n }, (_, i) => (h[i] > l[i] ? (((c[i] - l[i]) - (h[i] - c[i])) / (h[i] - l[i])) * v[i] : 0));
}

const cum = (x: Float64Array) => {
  const out = new Float64Array(x.length);
  let s = 0;
  for (let i = 0; i < x.length; i++) {
    if (x[i] === x[i]) s += x[i];
    out[i] = s;
  }
  return out;
};

const volOsc = (id: string, name: string, short: string, inputs: IndicatorDef["inputs"], fn: (ctx: ComputeContext, inp: Inputs) => Float64Array, extra: Partial<IndicatorDef> = {}): IndicatorDef => ({
  id,
  name,
  short,
  category: VOL,
  placement: "pane",
  format: 2,
  inputs,
  plots: [{ id: "v", label: short, color: C.blue }],
  compute: (ctx, inp) => ({ plots: { v: fn(ctx, inp) } }),
  ...extra,
});

const zeroLine = { id: "z", label: "Zero", value: 0, color: alpha(C.gray, 0.5) };

VOLUME.push(
  {
    id: "vwap-auto",
    name: "VWAP Auto Anchored",
    short: "Auto VWAP",
    category: VOL,
    placement: "overlay",
    format: "price",
    inputs: [
      { id: "period", label: "Period", type: "select", default: "Session", options: ["Session", "Week", "Month"] },
      { id: "anchor", label: "Anchor at", type: "select", default: "Highest high", options: ["Highest high", "Lowest low", "Highest volume"] },
      srcInput("hlc3"),
    ],
    plots: [{ id: "vwap", label: "Auto anchored VWAP", color: C.orange, width: 2 }],
    compute: (ctx, inp) => {
      const { n, bars } = ctx;
      const key = periodKey(ctx, str(inp, "period"));
      const mode = str(inp, "anchor");
      const src = sourceOf(ctx, inp);
      const vwap = ta.na(n);
      const breaks = new Uint8Array(n);
      const markers: Marker[] = [];
      let a = 0;
      for (let i = 1; i <= n; i++) {
        if (i < n && key[i] === key[a]) continue;
        // Period [a, i-1]: anchor at its extreme bar, VWAP from there to the period end.
        let at = a;
        for (let k = a; k < i; k++) {
          if (mode === "Highest high" ? bars.high[k] > bars.high[at] : mode === "Lowest low" ? bars.low[k] < bars.low[at] : bars.volume[k] > bars.volume[at]) at = k;
        }
        let pv = 0;
        let v = 0;
        for (let k = at; k < i; k++) {
          pv += src[k] * bars.volume[k];
          v += bars.volume[k];
          if (v > 0) vwap[k] = pv / v;
        }
        breaks[at] = 1;
        markers.push({ i: at, shape: "circle", position: mode === "Lowest low" ? "below" : "above", color: C.orange, size: 3 });
        a = i;
      }
      return { plots: { vwap }, breaks, markers };
    },
  },
  {
    id: "vwap-wm",
    name: "Weekly / monthly VWAP",
    short: "W/M VWAP",
    category: VOL,
    placement: "overlay",
    format: "price",
    inputs: [{ id: "weekly", label: "Weekly", type: "bool", default: true }, { id: "monthly", label: "Monthly", type: "bool", default: true }, srcInput("hlc3")],
    plots: [
      { id: "w", label: "Weekly VWAP", color: C.purple, width: 2 },
      { id: "m", label: "Monthly VWAP", color: C.pink, width: 2 },
    ],
    compute: (ctx, inp) => {
      const s = ctx.sessions();
      const src = sourceOf(ctx, inp);
      const vol = ctx.source("volume");
      const run = (key: ArrayLike<number>) => {
        const out = ta.na(ctx.n);
        let pv = 0;
        let v = 0;
        for (let i = 0; i < ctx.n; i++) {
          if (i === 0 || key[i] !== key[i - 1]) pv = v = 0;
          pv += src[i] * vol[i];
          v += vol[i];
          if (v > 0) out[i] = pv / v;
        }
        return out;
      };
      return {
        plots: { w: bool(inp, "weekly") ? run(s.weekId) : ta.na(ctx.n), m: bool(inp, "monthly") ? run(s.monthId) : ta.na(ctx.n) },
        plotBreaks: { w: breaksOf(s.weekId), m: breaksOf(s.monthId) },
      };
    },
  },
  {
    id: "twap",
    name: "Time Weighted Average Price (TWAP)",
    short: "TWAP",
    category: VOL,
    placement: "overlay",
    format: "price",
    inputs: [{ id: "anchor", label: "Anchor period", type: "select", default: "Session", options: ["Session", "Week", "Month"] }, srcInput("ohlc4")],
    plots: [{ id: "twap", label: "TWAP", color: C.cyan, width: 2 }],
    compute: (ctx, inp) => {
      const key = periodKey(ctx, str(inp, "anchor"));
      const src = sourceOf(ctx, inp);
      const out = ta.na(ctx.n);
      let sum = 0;
      let c = 0;
      for (let i = 0; i < ctx.n; i++) {
        if (i === 0 || key[i] !== key[i - 1]) sum = c = 0;
        sum += src[i];
        c++;
        out[i] = sum / c;
      }
      return { plots: { twap: out }, breaks: breaksOf(key) };
    },
  },
  {
    id: "visible-avg",
    name: "Visible Average Price",
    short: "VAP",
    category: VOL,
    placement: "overlay",
    format: "price",
    autoscale: false,
    visibleRange: true,
    inputs: [{ id: "weighting", label: "Weighting", type: "select", default: "Volume", options: ["Volume", "Equal"] }, srcInput("hlc3")],
    compute: (ctx, inp) => {
      const { from, to } = ctx.visible;
      const src = sourceOf(ctx, inp);
      const vol = ctx.source("volume");
      const byVol = str(inp, "weighting") === "Volume";
      let s = 0;
      let w = 0;
      for (let i = from; i <= to; i++) {
        const k = byVol ? vol[i] : 1;
        s += src[i] * k;
        w += k;
      }
      if (!(w > 0)) return {};
      const p = s / w;
      return { lines: [{ i1: from, p1: p, i2: to, p2: p, color: C.yellow, width: 2, dashed: true, text: `Visible avg ${p.toFixed(2)}` }] };
    },
  },
  {
    id: "net-volume",
    name: "Net Volume",
    short: "Net Vol",
    category: VOL,
    placement: "pane",
    format: "volume",
    inputs: [],
    plots: [{ id: "net", label: "Net volume", color: C.teal, style: "columns" }],
    hlines: [zeroLine],
    compute: (ctx) => {
      const net = Float64Array.from({ length: ctx.n }, (_, i) => 2 * ctx.bars.buyVolume[i] - ctx.bars.volume[i]);
      return { plots: { net }, colors: { net: Array.from(net, (v) => (v >= 0 ? C.teal : "#EF5350")) } };
    },
  },
  volOsc(
    "obv",
    "On Balance Volume (OBV)",
    "OBV",
    [],
    (ctx) => {
      const c = ctx.source("close");
      const v = ctx.source("volume");
      return cum(Float64Array.from(c, (x, i) => (i === 0 ? 0 : x > c[i - 1] ? v[i] : x < c[i - 1] ? -v[i] : 0)));
    },
    { format: "volume" },
  ),
  volOsc("adl", "Accumulation / Distribution (ADL)", "Accum/Dist", [], (ctx) => cum(mfv(ctx)), { format: "volume" }),
  volOsc("cmf", "Chaikin Money Flow (CMF)", "CMF", [lenInput(20)], (ctx, inp) => {
    const a = ta.sum(mfv(ctx), num(inp, "length"));
    const b = ta.sum(Float64Array.from(ctx.source("volume")), num(inp, "length"));
    return Float64Array.from(a, (x, i) => (b[i] > 0 ? x / b[i] : NaN));
  }, { hlines: [zeroLine], format: 3 }),
  volOsc("chaikin-osc", "Chaikin Oscillator", "Chaikin Osc", [lenInput(3, "Fast length", "fast"), lenInput(10, "Slow length", "slow")], (ctx, inp) => {
    const adl = cum(mfv(ctx));
    return ta.sub(ta.ema(adl, num(inp, "fast")), ta.ema(adl, num(inp, "slow")));
  }, { hlines: [zeroLine], format: "volume" }),
  volOsc(
    "mfi",
    "Money Flow Index (MFI)",
    "MFI",
    [lenInput(14)],
    (ctx, inp) => {
      const tp = ctx.source("hlc3");
      const v = ctx.source("volume");
      const len = num(inp, "length");
      const up = Float64Array.from(tp, (x, i) => (i > 0 && x > tp[i - 1] ? x * v[i] : 0));
      const dn = Float64Array.from(tp, (x, i) => (i > 0 && x < tp[i - 1] ? x * v[i] : 0));
      const su = ta.sum(up, len);
      const sd = ta.sum(dn, len);
      return Float64Array.from(su, (u, i) => (sd[i] === 0 ? 100 : 100 - 100 / (1 + u / sd[i])));
    },
    {
      plots: [{ id: "v", label: "MFI", color: C.purple }],
      hlines: [
        { id: "u", label: "Overbought", value: 80, color: C.gray, dashed: true },
        { id: "l", label: "Oversold", value: 20, color: C.gray, dashed: true },
      ],
      fills: [{ a: "u", b: "l", color: alpha(C.purple, 0.06) }],
    },
  ),
  volOsc("eom", "Ease of Movement (EOM)", "EOM", [lenInput(14), { id: "divisor", label: "Divisor", type: "int", default: 10000 }], (ctx, inp) => {
    const hl2 = ctx.source("hl2");
    const { high: h, low: l, volume: v } = ctx.bars;
    const d = num(inp, "divisor");
    return ta.sma(Float64Array.from(hl2, (x, i) => (i > 0 && v[i] > 0 ? (d * (x - hl2[i - 1]) * (h[i] - l[i])) / v[i] : 0)), num(inp, "length"));
  }, { hlines: [zeroLine], format: 3 }),
  volOsc("efi", "Elder's Force Index (EFI)", "EFI", [lenInput(13)], (ctx, inp) => {
    const c = ctx.source("close");
    const v = ctx.source("volume");
    return ta.ema(Float64Array.from(c, (x, i) => (i > 0 ? (x - c[i - 1]) * v[i] : NaN)), num(inp, "length"));
  }, { hlines: [zeroLine], format: "volume" }),
  {
    id: "klinger",
    name: "Klinger Oscillator",
    short: "KVO",
    category: VOL,
    placement: "pane",
    format: "volume",
    inputs: [lenInput(34, "Fast length", "fast"), lenInput(55, "Slow length", "slow"), lenInput(13, "Signal length", "signal")],
    plots: [
      { id: "kvo", label: "KVO", color: C.blue },
      { id: "signal", label: "Signal", color: "#089981" },
    ],
    hlines: [zeroLine],
    compute: (ctx, inp) => {
      const tp = ctx.source("hlc3");
      const v = ctx.source("volume");
      const sv = Float64Array.from(tp, (x, i) => (i > 0 && x - tp[i - 1] >= 0 ? v[i] : -v[i]));
      const kvo = ta.sub(ta.ema(sv, num(inp, "fast")), ta.ema(sv, num(inp, "slow")));
      return { plots: { kvo, signal: ta.ema(kvo, num(inp, "signal")) } };
    },
  },
  volOsc("pvt", "Price Volume Trend (PVT)", "PVT", [], (ctx) => {
    const c = ctx.source("close");
    const v = ctx.source("volume");
    return cum(Float64Array.from(c, (x, i) => (i > 0 ? ((x - c[i - 1]) / c[i - 1]) * v[i] : 0)));
  }, { format: "volume" }),
  {
    id: "nvi",
    name: "Negative Volume Index (NVI)",
    short: "NVI",
    category: VOL,
    placement: "pane",
    format: 2,
    inputs: [lenInput(255, "EMA length", "ema")],
    plots: [
      { id: "nvi", label: "NVI", color: C.blue },
      { id: "ema", label: "EMA", color: C.orange },
    ],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const v = ctx.source("volume");
      const nvi = new Float64Array(ctx.n);
      nvi[0] = 1000;
      for (let i = 1; i < ctx.n; i++) nvi[i] = v[i] < v[i - 1] ? nvi[i - 1] * (c[i] / c[i - 1]) : nvi[i - 1];
      return { plots: { nvi, ema: ta.ema(nvi, num(inp, "ema")) } };
    },
  },
  {
    id: "pvi",
    name: "Positive Volume Index (PVI)",
    short: "PVI",
    category: VOL,
    placement: "pane",
    format: 2,
    inputs: [lenInput(255, "EMA length", "ema")],
    plots: [
      { id: "pvi", label: "PVI", color: C.blue },
      { id: "ema", label: "EMA", color: C.orange },
    ],
    compute: (ctx, inp) => {
      const c = ctx.source("close");
      const v = ctx.source("volume");
      const pvi = new Float64Array(ctx.n);
      pvi[0] = 1000;
      for (let i = 1; i < ctx.n; i++) pvi[i] = v[i] > v[i - 1] ? pvi[i - 1] * (c[i] / c[i - 1]) : pvi[i - 1];
      return { plots: { pvi, ema: ta.ema(pvi, num(inp, "ema")) } };
    },
  },
  {
    id: "pvo",
    name: "Percentage Volume Oscillator (PVO)",
    short: "PVO",
    category: VOL,
    placement: "pane",
    format: 2,
    inputs: [lenInput(12, "Short length", "short"), lenInput(26, "Long length", "long"), lenInput(9, "Signal length", "signal")],
    plots: [
      { id: "hist", label: "Histogram", color: C.teal, style: "columns" },
      { id: "pvo", label: "PVO", color: C.blue },
      { id: "signal", label: "Signal", color: C.orange },
    ],
    hlines: [zeroLine],
    compute: (ctx, inp) => {
      const v = Float64Array.from(ctx.source("volume"));
      const s = ta.ema(v, num(inp, "short"));
      const l = ta.ema(v, num(inp, "long"));
      const pvo = Float64Array.from(s, (x, i) => ((x - l[i]) / l[i]) * 100);
      const signal = ta.ema(pvo, num(inp, "signal"));
      const hist = ta.sub(pvo, signal);
      return { plots: { hist, pvo, signal }, colors: { hist: Array.from(hist, (h) => (h >= 0 ? "#26A69A" : "#FF5252")) } };
    },
  },
  volOsc("volume-osc", "Volume Oscillator", "Vol Osc", [lenInput(5, "Short length", "short"), lenInput(10, "Long length", "long")], (ctx, inp) => {
    const v = Float64Array.from(ctx.source("volume"));
    const s = ta.ema(v, num(inp, "short"));
    const l = ta.ema(v, num(inp, "long"));
    return Float64Array.from(s, (x, i) => (100 * (x - l[i])) / l[i]);
  }, { hlines: [zeroLine] }),
  volOsc("asi", "Accumulative Swing Index", "ASI", [{ id: "limit", label: "Limit move value", type: "float", default: 10, step: 1, min: 0.0001 }], (ctx, inp) => {
    const { open: o, high: h, low: l, close: c } = ctx.bars;
    const T = num(inp, "limit");
    const si = new Float64Array(ctx.n);
    for (let i = 1; i < ctx.n; i++) {
      const hc = Math.abs(h[i] - c[i - 1]);
      const lc = Math.abs(l[i] - c[i - 1]);
      const hl = h[i] - l[i];
      const co = Math.abs(c[i - 1] - o[i - 1]);
      const R = hc >= lc && hc >= hl ? hc - 0.5 * lc + 0.25 * co : lc >= hc && lc >= hl ? lc - 0.5 * hc + 0.25 * co : hl + 0.25 * co;
      const K = Math.max(hc, lc);
      si[i] = R === 0 ? 0 : ((50 * (c[i] - c[i - 1] + 0.5 * (c[i] - o[i]) + 0.25 * (c[i - 1] - o[i - 1]))) / R) * (K / T);
    }
    return cum(si);
  }),
  {
    id: "bw-mfi",
    name: "Market Facilitation Index (BW MFI)",
    short: "BW MFI",
    category: VOL,
    placement: "overlay",
    format: "price",
    inputs: [],
    compute: (ctx) => {
      const { high: h, low: l, volume: v } = ctx.bars;
      const barColors = new Array<string | null>(ctx.n).fill(null);
      for (let i = 1; i < ctx.n; i++) {
        if (!(v[i] > 0 && v[i - 1] > 0)) continue;
        const m = (h[i] - l[i]) / v[i];
        const mp = (h[i - 1] - l[i - 1]) / v[i - 1];
        const mUp = m > mp;
        const vUp = v[i] > v[i - 1];
        // Green: both up. Fade (brown): both down. Fake (blue): MFI up, volume down. Squat (pink): MFI down, volume up.
        barColors[i] = mUp && vUp ? "#26A69A" : !mUp && !vUp ? "#8D6E63" : mUp ? "#42A5F5" : "#F06292";
      }
      return { barColors };
    },
  },
  {
    id: "volume-candles",
    name: "Volume-colored candles",
    short: "Vol candles",
    category: VOL,
    placement: "overlay",
    format: "price",
    inputs: [lenInput(20, "Average length", "length"), { id: "high", label: "High volume (x average)", type: "float", default: 2, step: 0.1 }, { id: "low", label: "Low volume (x average)", type: "float", default: 0.5, step: 0.1 }],
    compute: (ctx, inp) => {
      const { open: o, close: c, volume: v } = ctx.bars;
      const avg = ta.sma(Float64Array.from(v.subarray(0, ctx.n)), num(inp, "length"));
      const hi = num(inp, "high");
      const lo = num(inp, "low");
      const barColors = Array.from(avg, (a, i) => {
        if (!(a > 0)) return null;
        const r = v[i] / a;
        const up = c[i] >= o[i];
        if (r >= hi) return up ? "#00E676" : "#FF1744";
        if (r <= lo) return up ? alpha("#26A69A", 0.35) : alpha("#EF5350", 0.35);
        return null;
      });
      return { barColors };
    },
  },
);
