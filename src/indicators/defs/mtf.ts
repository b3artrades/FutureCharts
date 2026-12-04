/**
 * Multi-timeframe tools: higher-timeframe candles, period range boxes and
 * higher-timeframe moving averages / VWAP.
 */
import type { BarSeries } from "../../data/barSeries";
import { findTimeframe } from "../../data/symbols";
import { bucketStart } from "../../time";
import { sessionInfo } from "../sessions";
import * as ta from "../ta";
import type { Box, ComputeContext, IndicatorDef, InputDef, Inputs, Line } from "../types";
import { C, alpha, bool, lenInput, num, str } from "../util";

const CAT = "Multi-timeframe";

/** A sensible higher timeframe for a chart timeframe. */
export function autoHtf(chartSec: number): string {
  if (chartSec < 60) return "1m";
  if (chartSec < 300) return "15m";
  if (chartSec < 1800) return "1h";
  if (chartSec < 14400) return "4h";
  return "1D";
}

const htfInput = (def = "Auto"): InputDef => ({ id: "tf", label: "Timeframe", type: "select", default: def, options: ["Auto", "1m", "5m", "15m", "30m", "1h", "2h", "4h", "1D"] });
const resolveTf = (inp: Inputs, chartSec: number) => (str(inp, "tf") === "Auto" ? autoHtf(chartSec) : str(inp, "tf"));
const htfRequest = (inp: Inputs, chart: { symbol: string; tf: { seconds: number } }) => [{ symbol: chart.symbol, tf: resolveTf(inp, chart.tf.seconds) }];

/** The higher-timeframe series, or null when it isn't actually higher than the chart. */
function htfSeries(ctx: ComputeContext, inp: Inputs): BarSeries | null {
  const id = resolveTf(inp, ctx.tf.seconds);
  const tf = findTimeframe(id);
  if (!tf || tf.seconds <= ctx.tf.seconds) return null;
  return ctx.series(ctx.spec.symbol, id);
}

/** Index of the HTF bar containing each chart bar (-1 before the HTF history starts). */
function htfIndex(ctx: ComputeContext, htf: BarSeries): Int32Array {
  const out = new Int32Array(ctx.n).fill(-1);
  let j = 0;
  for (let i = 0; i < ctx.n; i++) {
    const t = ctx.bars.time[i];
    while (j + 1 < htf.length && htf.time[j + 1] <= t) j++;
    if (htf.length && htf.time[j] <= t) out[i] = j;
  }
  return out;
}

/** Contiguous chart-bar runs per HTF bar: [htf index, first bar, last bar]. */
function runs(idx: Int32Array): [number, number, number][] {
  const out: [number, number, number][] = [];
  let a = 0;
  for (let i = 1; i <= idx.length; i++) {
    if (i < idx.length && idx[i] === idx[a]) continue;
    if (idx[a] >= 0) out.push([idx[a], a, i - 1]);
    a = i;
  }
  return out;
}

const htfSrc = (htf: BarSeries, name: string): Float64Array => {
  const n = htf.length;
  const o = htf.open.subarray(0, n);
  const h = htf.high.subarray(0, n);
  const l = htf.low.subarray(0, n);
  const c = htf.close.subarray(0, n);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    out[i] =
      name === "open" ? o[i] : name === "high" ? h[i] : name === "low" ? l[i] : name === "hl2" ? (h[i] + l[i]) / 2 : name === "hlc3" ? (h[i] + l[i] + c[i]) / 3 : name === "ohlc4" ? (o[i] + h[i] + l[i] + c[i]) / 4 : c[i];
  }
  return out;
};

export const MTF: IndicatorDef[] = [
  {
    id: "htf-candles",
    name: "Higher-timeframe candles overlay",
    short: "HTF candles",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      htfInput(),
      { id: "count", label: "Candles to show", type: "int", default: 60, min: 1, max: 2000 },
      { id: "opacity", label: "Body opacity (%)", type: "int", default: 18, min: 0, max: 100 },
      { id: "wicks", label: "Wicks", type: "bool", default: true },
    ],
    requests: htfRequest,
    compute: (ctx, inp) => {
      const htf = htfSeries(ctx, inp);
      if (!htf) return {};
      const rs = runs(htfIndex(ctx, htf));
      const op = num(inp, "opacity") / 100;
      const boxes: Box[] = [];
      const lines: Line[] = [];
      for (const [j, a, b] of rs.slice(Math.max(0, rs.length - num(inp, "count")))) {
        const o = htf.open[j];
        const c = htf.close[j];
        const col = c >= o ? C.green : C.red;
        boxes.push({ i1: a, i2: b, top: Math.max(o, c), bottom: Math.min(o, c), fill: alpha(col, op), border: alpha(col, 0.8) });
        if (bool(inp, "wicks")) {
          const m = Math.round((a + b) / 2);
          lines.push({ i1: m, p1: htf.high[j], i2: m, p2: Math.max(o, c), color: alpha(col, 0.8) });
          lines.push({ i1: m, p1: Math.min(o, c), i2: m, p2: htf.low[j], color: alpha(col, 0.8) });
        }
      }
      return { boxes, lines };
    },
  },
  {
    id: "mtpc",
    name: "Multi-Time Period Charts",
    short: "MTPC",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "period", label: "Period", type: "select", default: "Auto", options: ["Auto", "15m", "30m", "1h", "4h", "Session", "Week"] },
      { id: "count", label: "Periods to show", type: "int", default: 30, min: 1, max: 1000 },
      { id: "body", label: "Show open / close body", type: "bool", default: true },
    ],
    compute: (ctx, inp) => {
      let period = str(inp, "period");
      if (period === "Auto") period = ctx.tf.seconds < 300 ? "1h" : ctx.tf.seconds < 3600 ? "Session" : "Week";
      const sec = findTimeframe(period)?.seconds ?? 0;
      if (sec && sec <= ctx.tf.seconds) return {};
      const s = period === "Session" || period === "Week" ? sessionInfo(ctx.bars) : null;
      const key = new Float64Array(ctx.n);
      for (let i = 0; i < ctx.n; i++) key[i] = s ? (period === "Week" ? s.weekId[i] : s.sessionId[i]) : bucketStart(ctx.bars.time[i], sec);
      const spans: [number, number][] = [];
      let a = 0;
      for (let i = 1; i <= ctx.n; i++) {
        if (i < ctx.n && key[i] === key[a]) continue;
        spans.push([a, i - 1]);
        a = i;
      }
      const boxes: Box[] = [];
      for (const [x, y] of spans.slice(Math.max(0, spans.length - num(inp, "count")))) {
        let hi = -Infinity;
        let lo = Infinity;
        for (let i = x; i <= y; i++) {
          hi = Math.max(hi, ctx.bars.high[i]);
          lo = Math.min(lo, ctx.bars.low[i]);
        }
        const o = ctx.bars.open[x];
        const c = ctx.bars.close[y];
        const col = c >= o ? C.green : C.red;
        boxes.push({ i1: x, i2: y, top: hi, bottom: lo, fill: alpha(col, 0.05), border: alpha(col, 0.55), dashed: true });
        if (bool(inp, "body")) boxes.push({ i1: x, i2: y, top: Math.max(o, c), bottom: Math.min(o, c), fill: alpha(col, 0.12) });
      }
      return { boxes };
    },
  },
  {
    id: "htf-ma",
    name: "Higher-timeframe MA / VWAP",
    short: "HTF MA",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [
      htfInput("15m"),
      { id: "type", label: "Type", type: "select", default: "EMA", options: [...ta.MA_TYPES_EXT, "Session VWAP"] },
      lenInput(20),
      { id: "source", label: "Source", type: "select", default: "close", options: ["close", "open", "high", "low", "hl2", "hlc3", "ohlc4"] },
      { id: "confirmed", label: "Wait for HTF bar close (no repaint)", type: "bool", default: true },
    ],
    plots: [{ id: "v", label: "HTF MA", color: C.cyan, width: 2, style: "step" }],
    requests: htfRequest,
    compute: (ctx, inp) => {
      // A timeframe at or below the chart's just computes on the chart's own bars.
      const htf = htfSeries(ctx, inp) ?? ctx.bars;
      const n = htf === ctx.bars ? ctx.n : htf.length;
      let val: Float64Array;
      if (str(inp, "type") === "Session VWAP") {
        const s = sessionInfo(htf);
        val = ta.na(n);
        const src = htfSrc(htf, "hlc3");
        let pv = 0;
        let vol = 0;
        for (let i = 0; i < n; i++) {
          if (i === 0 || s.sessionId[i] !== s.sessionId[i - 1]) pv = vol = 0;
          pv += src[i] * htf.volume[i];
          vol += htf.volume[i];
          val[i] = vol > 0 ? pv / vol : src[i];
        }
      } else {
        val = ta.ma(str(inp, "type"), htfSrc(htf, str(inp, "source")), num(inp, "length"), htf.volume.subarray(0, n) as Float64Array);
      }
      if (htf === ctx.bars) return { plots: { v: val } };
      const idx = htfIndex(ctx, htf);
      // Confirmed: use the last closed HTF bar, so history matches what was known live.
      const lag = bool(inp, "confirmed") ? 1 : 0;
      const v = ta.na(ctx.n);
      for (let i = 0; i < ctx.n; i++) if (idx[i] - lag >= 0) v[i] = val[idx[i] - lag];
      return { plots: { v } };
    },
  },
];
