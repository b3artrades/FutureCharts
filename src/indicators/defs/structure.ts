/**
 * Market structure: zig zag, swing labels, BOS / CHoCH, auto fibs, pitchfork,
 * trendlines, fair value gaps, order blocks and supply / demand zones.
 *
 * Everything here works on confirmed swing pivots (a bar higher / lower than
 * `depth` bars on each side), so a swing appears `depth` bars after it forms.
 */
import * as ta from "../ta";
import type { Box, ComputeContext, IndicatorDef, InputDef, Inputs, Label, Line } from "../types";
import { C, alpha, bool, num, str } from "../util";

const CAT = "Structure";

export interface Swing {
  i: number;
  price: number;
  high: boolean;
}

const depthInput: InputDef = { id: "depth", label: "Swing depth (bars each side)", type: "int", default: 10, min: 1, max: 200 };
const devInput: InputDef = { id: "deviation", label: "Min swing (% of price)", type: "float", default: 0, step: 0.05, min: 0 };
const lastLegInput: InputDef = { id: "live", label: "Include unconfirmed last leg", type: "bool", default: true };

/** Alternating swing highs / lows from confirmed pivots (zig zag points). */
export function swings(ctx: ComputeContext, depth: number, devPct = 0, live = false): Swing[] {
  const h = ctx.source("high");
  const l = ctx.source("low");
  const pts: Swing[] = [
    ...ta.pivots(h, depth, depth, true).map((p) => ({ i: p.i, price: p.value, high: true })),
    ...ta.pivots(l, depth, depth, false).map((p) => ({ i: p.i, price: p.value, high: false })),
  ].sort((a, b) => a.i - b.i || (ctx.bars.close[a.i] >= ctx.bars.open[a.i] ? (a.high ? 1 : -1) : a.high ? -1 : 1));
  const out: Swing[] = [];
  for (const p of pts) {
    const last = out[out.length - 1];
    if (!last) {
      out.push(p);
      continue;
    }
    if (last.high === p.high) {
      if (p.high ? p.price > last.price : p.price < last.price) out[out.length - 1] = p;
      continue;
    }
    if (devPct > 0 && (Math.abs(p.price - last.price) / last.price) * 100 < devPct) continue;
    out.push(p);
  }
  if (live && out.length) {
    // Tentative final leg: the extreme since the last confirmed swing.
    const last = out[out.length - 1];
    let best = -1;
    for (let i = last.i + 1; i < ctx.n; i++) {
      if (last.high ? best < 0 || l[i] < l[best] : best < 0 || h[i] > h[best]) best = i;
    }
    if (best >= 0) {
      const price = last.high ? l[best] : h[best];
      if (last.high ? price < last.price : price > last.price) out.push({ i: best, price, high: !last.high });
    }
  }
  return out;
}

const swingArgs = (ctx: ComputeContext, inp: Inputs) => swings(ctx, num(inp, "depth"), num(inp, "deviation"), inp.live === undefined ? false : bool(inp, "live"));

function fmt(ctx: ComputeContext, v: number): string {
  return v.toFixed(ctx.spec.tickSize < 1 ? 2 : 0);
}

const FIB_RET = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];
const FIB_RET_EXT = [1.272, 1.618, 2.618];
const FIB_EXT = [0, 0.382, 0.618, 1, 1.272, 1.618, 2, 2.618];
const fibColor = (r: number) => (r === 0 || r === 1 ? C.gray : r === 0.5 ? C.green : r === 0.618 || r === 1.618 ? C.orange : r < 0.5 ? C.teal : r < 1 ? C.cyan : C.purple);

/** Confirmed pivots in the order they become known (bar index + depth). */
function confirmedPivots(ctx: ComputeContext, k: number) {
  const hs = ta.pivots(ctx.source("high"), k, k, true);
  const ls = ta.pivots(ctx.source("low"), k, k, false);
  return { hs, ls };
}

interface Break {
  i: number;
  from: number;
  price: number;
  up: boolean;
  choch: boolean;
}

/** Closes through the latest confirmed swing high / low: BOS with trend, CHoCH against it. */
function structureBreaks(ctx: ComputeContext, k: number): Break[] {
  const { hs, ls } = confirmedPivots(ctx, k);
  const close = ctx.bars.close;
  const out: Break[] = [];
  let hi = -1;
  let lo = -1;
  let curHigh: ta.Pivot | null = null;
  let curLow: ta.Pivot | null = null;
  let trend = 0;
  for (let i = 0; i < ctx.n; i++) {
    while (hi + 1 < hs.length && hs[hi + 1].i + k <= i) curHigh = hs[++hi];
    while (lo + 1 < ls.length && ls[lo + 1].i + k <= i) curLow = ls[++lo];
    if (curHigh && close[i] > curHigh.value) {
      out.push({ i, from: curHigh.i, price: curHigh.value, up: true, choch: trend === -1 });
      trend = 1;
      curHigh = null;
    }
    if (curLow && close[i] < curLow.value) {
      out.push({ i, from: curLow.i, price: curLow.value, up: false, choch: trend === 1 });
      trend = -1;
      curLow = null;
    }
  }
  return out;
}

const zoneDisplay = (def: number): InputDef[] => [
  { id: "count", label: "Zones to show (each side)", type: "int", default: def, min: 1, max: 100 },
  { id: "mitigated", label: "Show mitigated zones", type: "bool", default: false },
];

interface Zone {
  a: number;
  top: number;
  bottom: number;
  up: boolean;
  end: number; // bar the zone was mitigated, -1 if still open
  /** First bar that can mitigate it. */
  from: number;
  text?: string;
}

/** Marks each zone mitigated at the first bar after `a + 1` that trades (or closes) through it. */
function mitigate(ctx: ComputeContext, zones: Zone[], byClose: boolean): void {
  const { high, low, close } = ctx.bars;
  for (const z of zones) {
    for (let i = z.from; i < ctx.n; i++) {
      const through = z.up ? (byClose ? close[i] < z.bottom : low[i] <= z.bottom) : byClose ? close[i] > z.top : high[i] >= z.top;
      if (through) {
        z.end = i;
        break;
      }
    }
  }
}

function zoneBoxes(ctx: ComputeContext, zones: Zone[], inp: Inputs, upColor: string, dnColor: string): Box[] {
  const showMit = bool(inp, "mitigated");
  const count = num(inp, "count");
  const pick = (up: boolean) => {
    const z = zones.filter((x) => x.up === up && (showMit || x.end < 0));
    return z.slice(Math.max(0, z.length - count));
  };
  return [...pick(true), ...pick(false)].map((z) => {
    const col = z.up ? upColor : dnColor;
    const open = z.end < 0;
    return {
      i1: z.a,
      i2: open ? ctx.n - 1 : z.end,
      top: z.top,
      bottom: z.bottom,
      fill: alpha(col, open ? 0.18 : 0.07),
      border: alpha(col, open ? 0.6 : 0.25),
      dashed: !open,
      extendRight: open,
      text: z.text,
      textColor: alpha(col, 0.9),
    };
  });
}

export const STRUCTURE: IndicatorDef[] = [
  {
    id: "zigzag",
    name: "Zig Zag",
    short: "ZigZag",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      depthInput,
      devInput,
      lastLegInput,
      { id: "labels", label: "Labels", type: "select", default: "Price + %", options: ["None", "Price", "Price + %", "Change"] },
      { id: "color", label: "Line color", type: "color", default: C.orange },
    ],
    compute: (ctx, inp) => {
      const pts = swingArgs(ctx, inp);
      const color = str(inp, "color");
      const lines: Line[] = [];
      const labels: Label[] = [];
      const mode = str(inp, "labels");
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        if (k > 0) lines.push({ i1: pts[k - 1].i, p1: pts[k - 1].price, i2: p.i, p2: p.price, color, width: 2 });
        if (mode === "None") continue;
        const prev = k > 0 ? pts[k - 1].price : NaN;
        const ch = p.price - prev;
        const pct = (ch / prev) * 100;
        const parts: string[] = [];
        if (mode !== "Change") parts.push(fmt(ctx, p.price));
        if (k > 0 && mode !== "Price") parts.push(`${ch >= 0 ? "+" : ""}${fmt(ctx, ch)}${mode === "Price + %" ? ` (${pct.toFixed(2)}%)` : ""}`);
        if (parts.length) labels.push({ i: p.i, price: p.price, text: parts.join(" "), color: alpha(p.high ? C.red : C.green, 0.8), position: p.high ? "above" : "below" });
      }
      return { lines, labels };
    },
  },
  {
    id: "swing-labels",
    name: "Swing high / low labels (HH, HL, LH, LL)",
    short: "Swings",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [depthInput, { id: "lines", label: "Connect swings", type: "bool", default: false }],
    compute: (ctx, inp) => {
      const pts = swings(ctx, num(inp, "depth"));
      const labels: Label[] = [];
      const lines: Line[] = [];
      let lastH = NaN;
      let lastL = NaN;
      for (let k = 0; k < pts.length; k++) {
        const p = pts[k];
        if (bool(inp, "lines") && k > 0) lines.push({ i1: pts[k - 1].i, p1: pts[k - 1].price, i2: p.i, p2: p.price, color: alpha(C.gray, 0.6) });
        const ref = p.high ? lastH : lastL;
        if (p.high) lastH = p.price;
        else lastL = p.price;
        if (ref !== ref) continue;
        const higher = p.price > ref;
        const text = p.high ? (higher ? "HH" : "LH") : higher ? "HL" : "LL";
        const bull = text === "HH" || text === "HL";
        labels.push({ i: p.i, price: p.price, text, color: alpha(bull ? C.green : C.red, 0.85), position: p.high ? "above" : "below" });
      }
      return { labels, lines };
    },
  },
  {
    id: "market-structure",
    name: "Market structure (BOS / CHoCH)",
    short: "BOS/CHoCH",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "depth", label: "Swing depth (bars each side)", type: "int", default: 5, min: 1, max: 200 },
      { id: "show", label: "Show", type: "select", default: "BOS + CHoCH", options: ["BOS + CHoCH", "CHoCH only", "BOS only"] },
      { id: "count", label: "Breaks to show", type: "int", default: 30, min: 1, max: 1000 },
      { id: "swings", label: "Mark swing points", type: "bool", default: false },
    ],
    compute: (ctx, inp) => {
      const k = num(inp, "depth");
      const show = str(inp, "show");
      const all = structureBreaks(ctx, k).filter((b) => (show === "CHoCH only" ? b.choch : show === "BOS only" ? !b.choch : true));
      const list = all.slice(Math.max(0, all.length - num(inp, "count")));
      const lines: Line[] = [];
      const labels: Label[] = [];
      for (const b of list) {
        const col = b.up ? C.green : C.red;
        lines.push({ i1: b.from, p1: b.price, i2: b.i, p2: b.price, color: alpha(col, 0.85), dashed: !b.choch, width: b.choch ? 2 : 1 });
        labels.push({ i: Math.round((b.from + b.i) / 2), price: b.price, text: b.choch ? "CHoCH" : "BOS", color: alpha(col, 0.85), position: b.up ? "above" : "below", minSpacing: 2 });
      }
      if (bool(inp, "swings")) {
        const { hs, ls } = confirmedPivots(ctx, k);
        for (const p of hs) labels.push({ i: p.i, price: p.value, text: "▾", color: alpha(C.red, 0.6), position: "above", minSpacing: 4 });
        for (const p of ls) labels.push({ i: p.i, price: p.value, text: "▴", color: alpha(C.green, 0.6), position: "below", minSpacing: 4 });
      }
      return { lines, labels };
    },
  },
  {
    id: "auto-fib",
    name: "Auto Fib Retracement",
    short: "Auto Fib",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      depthInput,
      devInput,
      lastLegInput,
      { id: "reverse", label: "Reverse", type: "bool", default: false },
      { id: "ext", label: "Show 1.272 / 1.618 / 2.618", type: "bool", default: false },
      { id: "extend", label: "Extend lines right", type: "bool", default: true },
    ],
    compute: (ctx, inp) => {
      const pts = swingArgs(ctx, inp);
      if (pts.length < 2) return {};
      let a = pts[pts.length - 2];
      let b = pts[pts.length - 1];
      if (bool(inp, "reverse")) [a, b] = [b, a];
      const lines: Line[] = [];
      const ratios = bool(inp, "ext") ? [...FIB_RET, ...FIB_RET_EXT] : FIB_RET;
      const i1 = Math.min(a.i, b.i);
      const i2 = Math.max(a.i, b.i);
      for (const r of ratios) {
        // 0 at the end of the leg, 1 at its start.
        const p = b.price + (a.price - b.price) * r;
        lines.push({ i1, p1: p, i2: Math.max(i2, ctx.n - 1), p2: p, color: alpha(fibColor(r), 0.85), extendRight: bool(inp, "extend"), text: `${r} (${fmt(ctx, p)})` });
      }
      lines.push({ i1: a.i, p1: a.price, i2: b.i, p2: b.price, color: alpha(C.gray, 0.5), dashed: true });
      return { lines };
    },
  },
  {
    id: "auto-fib-ext",
    name: "Auto Fib Extension",
    short: "Auto Fib Ext",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [depthInput, devInput, lastLegInput, { id: "extend", label: "Extend lines right", type: "bool", default: true }],
    compute: (ctx, inp) => {
      const pts = swingArgs(ctx, inp);
      if (pts.length < 3) return {};
      const [A, B, Cp] = pts.slice(-3);
      const leg = B.price - A.price;
      const lines: Line[] = [
        { i1: A.i, p1: A.price, i2: B.i, p2: B.price, color: alpha(C.gray, 0.5), dashed: true },
        { i1: B.i, p1: B.price, i2: Cp.i, p2: Cp.price, color: alpha(C.gray, 0.5), dashed: true },
      ];
      for (const r of FIB_EXT) {
        const p = Cp.price + leg * r;
        lines.push({ i1: Cp.i, p1: p, i2: Math.max(Cp.i, ctx.n - 1), p2: p, color: alpha(fibColor(r), 0.85), extendRight: bool(inp, "extend"), text: `${r} (${fmt(ctx, p)})` });
      }
      return { lines };
    },
  },
  {
    id: "auto-pitchfork",
    name: "Auto Pitchfork",
    short: "Pitchfork",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      depthInput,
      devInput,
      { id: "type", label: "Type", type: "select", default: "Original", options: ["Original", "Schiff", "Modified Schiff", "Inside"] },
      { id: "warn", label: "Warning lines (±0.5 / ±1.5)", type: "bool", default: false },
    ],
    compute: (ctx, inp) => {
      const pts = swings(ctx, num(inp, "depth"), num(inp, "deviation"));
      if (pts.length < 3) return {};
      const [p0, p1, p2] = pts.slice(-3);
      const mid = { i: (p1.i + p2.i) / 2, price: (p1.price + p2.price) / 2 };
      let pivot = { i: p0.i, price: p0.price };
      const type = str(inp, "type");
      if (type === "Schiff") pivot = { i: p0.i, price: (p0.price + p1.price) / 2 };
      else if (type === "Modified Schiff") pivot = { i: (p0.i + p1.i) / 2, price: (p0.price + p1.price) / 2 };
      if (mid.i === pivot.i) return {};
      const slope = (mid.price - pivot.price) / (mid.i - pivot.i);
      const end = ctx.n - 1 + 20;
      const at = (i0: number, price0: number, i: number) => price0 + slope * (i - i0);
      const lines: Line[] = [];
      const line = (i0: number, price0: number, color: string, dashed = false, width = 1) =>
        lines.push({ i1: Math.round(i0), p1: at(i0, price0, Math.round(i0)), i2: end, p2: at(i0, price0, end), color, dashed, width, extendRight: true });
      line(pivot.i, pivot.price, C.red, false, 2);
      if (type === "Inside") {
        // Inside pitchfork: tines halfway between the median line and P1 / P2.
        const offset = (p: { i: number; price: number }) => p.price - at(pivot.i, pivot.price, p.i);
        line(p1.i, at(pivot.i, pivot.price, p1.i) + offset(p1) / 2, C.blue);
        line(p2.i, at(pivot.i, pivot.price, p2.i) + offset(p2) / 2, C.blue);
      } else {
        line(p1.i, p1.price, C.blue);
        line(p2.i, p2.price, C.blue);
      }
      if (bool(inp, "warn")) {
        const off1 = p1.price - at(pivot.i, pivot.price, p1.i);
        for (const m of [0.5, -0.5, 1.5, -1.5]) line(p1.i, at(pivot.i, pivot.price, p1.i) + off1 * m, alpha(C.gray, 0.6), true);
      }
      lines.push({ i1: p1.i, p1: p1.price, i2: p2.i, p2: p2.price, color: alpha(C.gray, 0.6), dashed: true });
      lines.push({ i1: Math.round(pivot.i), p1: pivot.price, i2: Math.round(mid.i), p2: mid.price, color: alpha(C.gray, 0.4), dashed: true });
      return { lines };
    },
  },
  {
    id: "auto-trendlines",
    name: "Auto Trendlines",
    short: "Trendlines",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      depthInput,
      { id: "count", label: "Lines to show (each side)", type: "int", default: 3, min: 1, max: 50 },
      { id: "broken", label: "Show broken lines", type: "bool", default: true },
    ],
    compute: (ctx, inp) => {
      const k = num(inp, "depth");
      const close = ctx.bars.close;
      const lines: Line[] = [];
      const build = (piv: ta.Pivot[], resistance: boolean) => {
        const found: Line[] = [];
        for (let j = piv.length - 1; j >= 1 && found.length < num(inp, "count"); j--) {
          const a = piv[j - 1];
          const b = piv[j];
          // Resistance needs a lower high, support a higher low.
          if (resistance ? b.value >= a.value : b.value <= a.value) continue;
          const slope = (b.value - a.value) / (b.i - a.i);
          const at = (i: number) => a.value + slope * (i - a.i);
          // Valid only if no close crossed it between the two anchors.
          let clean = true;
          for (let i = a.i + 1; i < b.i && clean; i++) if (resistance ? close[i] > at(i) : close[i] < at(i)) clean = false;
          if (!clean) continue;
          let brk = -1;
          for (let i = b.i + 1; i < ctx.n; i++) {
            if (resistance ? close[i] > at(i) : close[i] < at(i)) {
              brk = i;
              break;
            }
          }
          if (brk >= 0 && !bool(inp, "broken")) continue;
          const col = resistance ? C.red : C.green;
          const end = brk >= 0 ? brk : ctx.n - 1;
          found.push({ i1: a.i, p1: a.value, i2: end, p2: at(end), color: alpha(col, brk >= 0 ? 0.35 : 0.9), width: brk >= 0 ? 1 : 2, dashed: brk >= 0, extendRight: brk < 0 });
        }
        lines.push(...found);
      };
      const { hs, ls } = confirmedPivots(ctx, k);
      build(hs, true);
      build(ls, false);
      return { lines };
    },
  },
  {
    id: "fvg",
    name: "Fair value gaps",
    short: "FVG",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "minTicks", label: "Min gap (ticks)", type: "int", default: 2, min: 1 },
      { id: "count", label: "Gaps to show (each side)", type: "int", default: 10, min: 1, max: 200 },
      { id: "mitigated", label: "Show filled gaps", type: "bool", default: false },
      { id: "fill", label: "Filled when", type: "select", default: "Fully filled", options: ["Fully filled", "Touched"] },
      { id: "lookback", label: "Scan last N bars", type: "int", default: 10000, min: 100, max: 500000 },
    ],
    compute: (ctx, inp) => {
      const { high, low } = ctx.bars;
      const min = num(inp, "minTicks") * ctx.spec.tickSize - 1e-9;
      const zones: Zone[] = [];
      for (let i = Math.max(2, ctx.n - num(inp, "lookback")); i < ctx.n; i++) {
        if (low[i] - high[i - 2] >= min) zones.push({ a: i - 1, top: low[i], bottom: high[i - 2], up: true, end: -1, from: i + 1 });
        if (low[i - 2] - high[i] >= min) zones.push({ a: i - 1, top: low[i - 2], bottom: high[i], up: false, end: -1, from: i + 1 });
      }
      const touch = str(inp, "fill") === "Touched";
      for (const z of zones) {
        for (let i = z.from; i < ctx.n; i++) {
          const hit = z.up ? (touch ? low[i] <= z.top : low[i] <= z.bottom) : touch ? high[i] >= z.bottom : high[i] >= z.top;
          if (hit) {
            z.end = i;
            break;
          }
        }
      }
      return { boxes: zoneBoxes(ctx, zones, inp, C.green, C.red) };
    },
  },
  {
    id: "order-blocks",
    name: "Order blocks",
    short: "OB",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "depth", label: "Swing depth (bars each side)", type: "int", default: 5, min: 1, max: 200 },
      ...zoneDisplay(3),
      { id: "mitigation", label: "Invalidated on", type: "select", default: "Close", options: ["Close", "Wick"] },
    ],
    compute: (ctx, inp) => {
      // On a structure break, the block is the last opposite-colored candle
      // at the extreme of the move that led into the break.
      const { open, close, high, low } = ctx.bars;
      const zones: Zone[] = [];
      for (const b of structureBreaks(ctx, num(inp, "depth"))) {
        let ext = -1;
        for (let i = b.from; i < b.i; i++) if (ext < 0 || (b.up ? low[i] < low[ext] : high[i] > high[ext])) ext = i;
        if (ext < 0) continue;
        let ob = ext;
        for (let i = ext; i >= Math.max(0, b.from - 1); i--) {
          if (b.up ? close[i] < open[i] : close[i] > open[i]) {
            ob = i;
            break;
          }
        }
        zones.push({ a: ob, top: high[ob], bottom: low[ob], up: b.up, end: -1, from: b.i + 1, text: b.up ? "Bull OB" : "Bear OB" });
      }
      mitigate(ctx, zones, str(inp, "mitigation") === "Close");
      return { boxes: zoneBoxes(ctx, zones, inp, C.teal, C.pink) };
    },
  },
  {
    id: "supply-demand",
    name: "Supply / demand zones",
    short: "S/D zones",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "impulse", label: "Impulse candle (x ATR)", type: "float", default: 1.8, step: 0.1, min: 0.5 },
      { id: "body", label: "Impulse body (% of range)", type: "int", default: 60, min: 10, max: 100 },
      { id: "base", label: "Max base candles", type: "int", default: 3, min: 1, max: 10 },
      { id: "baseSize", label: "Base candle max range (x ATR)", type: "float", default: 0.8, step: 0.1, min: 0.1 },
      ...zoneDisplay(4),
    ],
    compute: (ctx, inp) => {
      const { open, close, high, low } = ctx.bars;
      const a = ta.atr(ctx.source("high"), ctx.source("low"), ctx.source("close"), 14);
      const zones: Zone[] = [];
      const bodyMin = num(inp, "body") / 100;
      for (let i = 15; i < ctx.n; i++) {
        const atr = a[i - 1];
        if (!(atr > 0)) continue;
        const range = high[i] - low[i];
        const body = Math.abs(close[i] - open[i]);
        if (range < num(inp, "impulse") * atr || body < bodyMin * range) continue;
        // Base: the small candles right before the impulse.
        let j = i - 1;
        let top = -Infinity;
        let bottom = Infinity;
        while (j >= 0 && i - j <= num(inp, "base") && high[j] - low[j] <= num(inp, "baseSize") * atr) {
          top = Math.max(top, Math.max(open[j], close[j]));
          bottom = Math.min(bottom, low[j]);
          j--;
        }
        if (j === i - 1) continue;
        const up = close[i] > open[i];
        if (!up) {
          top = -Infinity;
          bottom = Infinity;
          for (let q = j + 1; q < i; q++) {
            top = Math.max(top, high[q]);
            bottom = Math.min(bottom, Math.min(open[q], close[q]));
          }
        }
        if (!(top > bottom)) continue;
        const prev = zones[zones.length - 1];
        // Merge with an overlapping zone of the same kind.
        if (prev && prev.up === up && prev.end < 0 && top >= prev.bottom && bottom <= prev.top && j + 1 - prev.a < 50) {
          prev.top = Math.max(prev.top, top);
          prev.bottom = Math.min(prev.bottom, bottom);
          continue;
        }
        zones.push({ a: j + 1, top, bottom, up, end: -1, from: i + 1, text: up ? "Demand" : "Supply" });
      }
      mitigate(ctx, zones, true);
      return { boxes: zoneBoxes(ctx, zones, inp, C.green, C.red) };
    },
  },
];
