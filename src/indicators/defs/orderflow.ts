import { profileTimeframe } from "../profile";
import * as ta from "../ta";
import type { IndicatorDef, Label, Marker } from "../types";
import { C, alpha, str } from "../util";
import { fmtVol } from "../../orderflow/footprint";

/** Delta per bar = buy volume - sell volume. */
function delta(buy: Float64Array, vol: Float64Array, n: number): Float64Array {
  const d = new Float64Array(n);
  for (let i = 0; i < n; i++) d[i] = 2 * buy[i] - vol[i];
  return d;
}

export const ORDER_FLOW: IndicatorDef[] = [
  {
    id: "volume-delta",
    name: "Volume Delta",
    short: "Delta",
    category: "Order flow",
    placement: "pane",
    format: "volume",
    inputs: [],
    plots: [{ id: "delta", label: "Delta", color: C.teal, style: "columns" }],
    hlines: [{ id: "zero", label: "Zero", value: 0, color: alpha(C.gray, 0.5) }],
    compute: (ctx) => {
      const d = delta(ctx.bars.buyVolume, ctx.bars.volume, ctx.n);
      const colors = Array.from(d, (v) => (v >= 0 ? C.teal : "#EF5350"));
      return { plots: { delta: d }, colors: { delta: colors } };
    },
  },
  {
    id: "cvd",
    name: "Cumulative Volume Delta (CVD)",
    short: "CVD",
    category: "Order flow",
    placement: "pane",
    format: "volume",
    inputs: [
      { id: "reset", label: "Reset", type: "select", default: "Session", options: ["Session", "Week", "Never"] },
      { id: "style", label: "Display", type: "select", default: "Candles", options: ["Candles", "Line"] },
    ],
    plots: [{ id: "cvd", label: "CVD", color: C.blue }],
    hlines: [{ id: "zero", label: "Zero", value: 0, color: alpha(C.gray, 0.5) }],
    requests: (inp, chart) => (str(inp, "style") === "Candles" && chart.tf.seconds > 1 ? [{ symbol: chart.symbol, tf: profileTimeframe(chart.tf.seconds) }] : []),
    compute: (ctx, inp) => {
      const { n, bars } = ctx;
      const s = ctx.sessions();
      const reset = str(inp, "reset");
      const key = reset === "Week" ? s.weekId : reset === "Never" ? null : s.sessionId;
      const d = delta(bars.buyVolume, bars.volume, n);
      const open = ta.na(n);
      const close = ta.na(n);
      const high = ta.na(n);
      const low = ta.na(n);
      let cum = 0;
      for (let i = 0; i < n; i++) {
        if (key && i > 0 && key[i] !== key[i - 1]) cum = 0;
        open[i] = cum;
        cum += d[i];
        close[i] = cum;
        high[i] = Math.max(open[i], close[i]);
        low[i] = Math.min(open[i], close[i]);
      }
      if (str(inp, "style") === "Line") {
        const breaks = new Uint8Array(n);
        if (key) for (let i = 1; i < n; i++) if (key[i] !== key[i - 1]) breaks[i] = 1;
        return { plots: { cvd: close }, breaks };
      }

      // Intrabar high/low of the delta path from lower-timeframe bars, where available.
      const ltf = ctx.tf.seconds > 1 ? ctx.series(ctx.spec.symbol, profileTimeframe(ctx.tf.seconds)) : null;
      if (ltf && ltf.length) {
        let j = Math.max(0, ltf.indexAtOrBefore(bars.time[0]));
        for (let i = 0; i < n; i++) {
          const t0 = bars.time[i];
          const t1 = i + 1 < n ? bars.time[i + 1] : Infinity;
          while (j < ltf.length && ltf.time[j] < t0) j++;
          let run = open[i];
          while (j < ltf.length && ltf.time[j] < t1) {
            run += 2 * ltf.buyVolume[j] - ltf.volume[j];
            if (run > high[i]) high[i] = run;
            if (run < low[i]) low[i] = run;
            j++;
          }
        }
      }
      return { plots: { cvd: ta.na(n) }, candles: { open, high, low, close } };
    },
  },
];

// ------------------------------------------------------------------ batch 3

ORDER_FLOW.push(
  {
    id: "up-down-volume",
    name: "Up / Down Volume",
    short: "Up/Down Vol",
    category: "Order flow",
    placement: "pane",
    format: "volume",
    inputs: [],
    plots: [
      { id: "up", label: "Up volume", color: alpha("#26A69A", 0.7), style: "columns" },
      { id: "down", label: "Down volume", color: alpha("#EF5350", 0.7), style: "columns" },
      { id: "delta", label: "Delta", color: C.yellow, style: "line" },
    ],
    hlines: [{ id: "zero", label: "Zero", value: 0, color: alpha(C.gray, 0.5) }],
    compute: (ctx) => {
      const { buyVolume: b, volume: v } = ctx.bars;
      const up = Float64Array.from({ length: ctx.n }, (_, i) => b[i]);
      const down = Float64Array.from({ length: ctx.n }, (_, i) => -(v[i] - b[i]));
      return { plots: { up, down, delta: delta(b, v, ctx.n) } };
    },
  },
  {
    id: "delta-labels",
    name: "Delta per bar labels",
    short: "Delta labels",
    category: "Order flow",
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [{ id: "minSpacing", label: "Show when bars are at least (px) apart", type: "int", default: 34, min: 4, max: 200 }],
    compute: (ctx, inp) => {
      const d = delta(ctx.bars.buyVolume, ctx.bars.volume, ctx.n);
      const minSpacing = Number(inp.minSpacing);
      const labels: Label[] = [];
      for (let i = Math.max(0, ctx.n - 3000); i < ctx.n; i++) {
        // History bars with no trade data: delta unknown, no label.
        if (!ctx.bars.deltaKnown(i)) continue;
        const v = d[i];
        labels.push({ i, price: ctx.bars.low[i], text: (v > 0 ? "+" : "") + fmtVol(v), color: v >= 0 ? alpha("#26A69A", 0.85) : alpha("#EF5350", 0.85), position: "below", minSpacing });
      }
      return { labels };
    },
  },
  {
    id: "delta-divergence",
    name: "Delta divergence markers",
    short: "Delta div",
    category: "Order flow",
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [{ id: "minPct", label: "Min |delta| as % of bar volume", type: "float", default: 10, step: 1, min: 0, max: 100 }],
    compute: (ctx, inp) => {
      const { open: o, close: c, volume: v } = ctx.bars;
      const d = delta(ctx.bars.buyVolume, v, ctx.n);
      const minPct = Number(inp.minPct) / 100;
      const markers: Marker[] = [];
      for (let i = 0; i < ctx.n; i++) {
        if (!(v[i] > 0) || Math.abs(d[i]) < minPct * v[i]) continue;
        // Up bar with net selling, or down bar with net buying.
        if (c[i] > o[i] && d[i] < 0) markers.push({ i, shape: "diamond", position: "above", color: "#EF5350", size: 3 });
        else if (c[i] < o[i] && d[i] > 0) markers.push({ i, shape: "diamond", position: "below", color: "#26A69A", size: 3 });
      }
      return { markers };
    },
  },
);
