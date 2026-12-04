import { inRange, isIntraday, parseRange, RTH_END_MIN } from "../sessions";
import * as ta from "../ta";
import type { Box, ComputeContext, IndicatorDef, Label, Line } from "../types";
import { C, alpha, bool, lenInput, num, str } from "../util";
import { decimalsFor } from "../../chart/priceScale";

/** First/last bar of each session, limited to the last `count` sessions. */
function sessionsOf(ctx: ComputeContext, count: number) {
  const s = ctx.sessions();
  const f = s.sessionFirstBar;
  const out: { k: number; a: number; b: number; last: boolean }[] = [];
  for (let k = Math.max(0, f.length - count - 1); k < f.length; k++) {
    out.push({ k, a: f[k], b: k + 1 < f.length ? f[k + 1] - 1 : ctx.n - 1, last: k === f.length - 1 });
  }
  return out;
}

function rangeHL(ctx: ComputeContext, a: number, b: number, keep: (i: number) => boolean) {
  let hi = -Infinity;
  let lo = Infinity;
  let first = -1;
  let last = -1;
  for (let i = a; i <= b; i++) {
    if (!keep(i)) continue;
    if (first < 0) first = i;
    last = i;
    if (ctx.bars.high[i] > hi) hi = ctx.bars.high[i];
    if (ctx.bars.low[i] < lo) lo = ctx.bars.low[i];
  }
  return first < 0 ? null : { hi, lo, first, last };
}

function level(i1: number, i2: number, price: number, color: string, text: string, extend: boolean, dashed = false): Line {
  return { i1, p1: price, i2, p2: price, color, width: 1, dashed, extendRight: extend, text };
}

const COUNT_INPUT = { id: "count", label: "Sessions to show", type: "int" as const, default: 5, min: 1, max: 100 };

export const LEVELS: IndicatorDef[] = [
  {
    id: "prev-day",
    name: "Previous day high / low / close / settlement",
    short: "Prev day",
    category: "Levels & sessions",
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "range", label: "High / low from", type: "select", default: "Globex session", options: ["Globex session", "RTH only"] },
      { id: "high", label: "High", type: "bool", default: true },
      { id: "low", label: "Low", type: "bool", default: true },
      { id: "close", label: "Close", type: "bool", default: true },
      { id: "settle", label: "Settlement (15:00 CT)", type: "bool", default: false },
      COUNT_INPUT,
    ],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const list = sessionsOf(ctx, num(inp, "count"));
      const lines: Line[] = [];
      const rthOnly = str(inp, "range") === "RTH only";
      for (let j = 1; j < list.length; j++) {
        const prev = list[j - 1];
        const cur = list[j];
        const r = rangeHL(ctx, prev.a, prev.b, (i) => !rthOnly || s.rth[i] === 1);
        if (!r) continue;
        const ext = cur.last;
        if (bool(inp, "high")) lines.push(level(cur.a, cur.b, r.hi, C.green, "PDH", ext));
        if (bool(inp, "low")) lines.push(level(cur.a, cur.b, r.lo, C.red, "PDL", ext));
        if (bool(inp, "close")) lines.push(level(cur.a, cur.b, ctx.bars.close[prev.b], C.gray, "PDC", ext, true));
        if (bool(inp, "settle")) {
          let i = prev.b;
          while (i > prev.a && !(s.ctMinute[i] < RTH_END_MIN && s.rth[i])) i--;
          lines.push(level(cur.a, cur.b, ctx.bars.close[i], C.yellow, "Settle", ext, true));
        }
      }
      return { lines };
    },
  },
  {
    id: "overnight",
    name: "Overnight (Globex) high / low",
    short: "ON H/L",
    category: "Levels & sessions",
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [COUNT_INPUT],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const lines: Line[] = [];
      for (const ses of sessionsOf(ctx, num(inp, "count"))) {
        let rthStart = -1;
        for (let i = ses.a; i <= ses.b; i++)
          if (s.rth[i]) {
            rthStart = i;
            break;
          }
        const end = rthStart < 0 ? ses.b : rthStart - 1;
        const r = rangeHL(ctx, ses.a, end, () => true);
        if (!r) continue;
        const from = rthStart < 0 ? ses.a : rthStart;
        lines.push(level(from, ses.b, r.hi, C.cyan, "ONH", ses.last));
        lines.push(level(from, ses.b, r.lo, C.orange, "ONL", ses.last));
      }
      return { lines };
    },
  },
  {
    id: "rth-ohl",
    name: "RTH open / high / low",
    short: "RTH OHL",
    category: "Levels & sessions",
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [{ id: "open", label: "Open", type: "bool", default: true }, { id: "hl", label: "High / low", type: "bool", default: true }, COUNT_INPUT],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const lines: Line[] = [];
      for (const ses of sessionsOf(ctx, num(inp, "count"))) {
        const r = rangeHL(ctx, ses.a, ses.b, (i) => s.rth[i] === 1);
        if (!r) continue;
        const live = ses.last && r.last === ctx.n - 1;
        if (bool(inp, "open")) lines.push(level(r.first, r.last, ctx.bars.open[r.first], C.white, "RTH open", live, true));
        if (bool(inp, "hl")) {
          lines.push(level(r.first, r.last, r.hi, C.green, "RTH high", live));
          lines.push(level(r.first, r.last, r.lo, C.red, "RTH low", live));
        }
      }
      return { lines };
    },
  },
  {
    id: "ib",
    name: "Initial Balance (IB) high / low + extensions",
    short: "IB",
    category: "Levels & sessions",
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "minutes", label: "IB length (minutes)", type: "int", default: 60, min: 1, max: 390 },
      { id: "ext", label: "Extensions", type: "bool", default: true },
      { id: "ext1", label: "Extension 1 (x IB)", type: "float", default: 1.5, step: 0.25 },
      { id: "ext2", label: "Extension 2 (x IB)", type: "float", default: 2, step: 0.25 },
      COUNT_INPUT,
    ],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const mins = num(inp, "minutes");
      const lines: Line[] = [];
      const boxes: Box[] = [];
      for (const ses of sessionsOf(ctx, num(inp, "count"))) {
        const rth = rangeHL(ctx, ses.a, ses.b, (i) => s.rth[i] === 1);
        if (!rth) continue;
        const ibEndMin = 510 + mins;
        const ib = rangeHL(ctx, rth.first, rth.last, (i) => i === rth.first || s.ctMinute[i] < ibEndMin);
        if (!ib) continue;
        const live = ses.last && rth.last === ctx.n - 1;
        boxes.push({ i1: ib.first, i2: ib.last, top: ib.hi, bottom: ib.lo, fill: alpha(C.blue, 0.08), border: alpha(C.blue, 0.4) });
        lines.push(level(ib.first, rth.last, ib.hi, C.blue, "IBH", live));
        lines.push(level(ib.first, rth.last, ib.lo, C.blue, "IBL", live));
        if (bool(inp, "ext")) {
          const r = ib.hi - ib.lo;
          for (const m of [num(inp, "ext1"), num(inp, "ext2")]) {
            const off = r * (m - 1);
            lines.push(level(ib.last, rth.last, ib.hi + off, alpha(C.blue, 0.6), `IBH x${m}`, live, true));
            lines.push(level(ib.last, rth.last, ib.lo - off, alpha(C.blue, 0.6), `IBL x${m}`, live, true));
          }
        }
      }
      return { lines, boxes };
    },
  },
  {
    id: "orb",
    name: "Opening Range (ORB)",
    short: "ORB",
    category: "Levels & sessions",
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [{ id: "minutes", label: "Range length (minutes)", type: "select", default: "15", options: ["5", "15", "30", "60"] }, COUNT_INPUT],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const mins = Number(str(inp, "minutes"));
      const lines: Line[] = [];
      const boxes: Box[] = [];
      for (const ses of sessionsOf(ctx, num(inp, "count"))) {
        const rth = rangeHL(ctx, ses.a, ses.b, (i) => s.rth[i] === 1);
        if (!rth) continue;
        // The first RTH bar always counts, so the range exists on bars longer than the window.
        const or = rangeHL(ctx, rth.first, rth.last, (i) => i === rth.first || s.ctMinute[i] < 510 + mins);
        if (!or) continue;
        const live = ses.last && rth.last === ctx.n - 1;
        boxes.push({ i1: or.first, i2: or.last, top: or.hi, bottom: or.lo, fill: alpha(C.orange, 0.1), border: alpha(C.orange, 0.5) });
        lines.push(level(or.last, rth.last, or.hi, C.orange, `OR${mins} high`, live, true));
        lines.push(level(or.last, rth.last, or.lo, C.orange, `OR${mins} low`, live, true));
      }
      return { lines, boxes };
    },
  },
  {
    id: "sessions",
    name: "Trading Sessions boxes (Asia / London / NY)",
    short: "Sessions",
    category: "Levels & sessions",
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "asia", label: "Asia", type: "bool", default: true, group: "Sessions (New York time)" },
      { id: "asiaTime", label: "Asia hours", type: "text", default: "1900-0300", group: "Sessions (New York time)" },
      { id: "london", label: "London", type: "bool", default: true, group: "Sessions (New York time)" },
      { id: "londonTime", label: "London hours", type: "text", default: "0300-0830", group: "Sessions (New York time)" },
      { id: "ny", label: "New York", type: "bool", default: true, group: "Sessions (New York time)" },
      { id: "nyTime", label: "New York hours", type: "text", default: "0930-1600", group: "Sessions (New York time)" },
      COUNT_INPUT,
    ],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const defs = [
        { on: bool(inp, "asia"), r: parseRange(str(inp, "asiaTime")), name: "Asia", color: C.purple },
        { on: bool(inp, "london"), r: parseRange(str(inp, "londonTime")), name: "London", color: C.blue },
        { on: bool(inp, "ny"), r: parseRange(str(inp, "nyTime")), name: "New York", color: C.orange },
      ];
      const first = s.sessionFirstBar[Math.max(0, s.sessionFirstBar.length - num(inp, "count"))] ?? 0;
      const boxes: Box[] = [];
      for (const d of defs) {
        if (!d.on || !d.r) continue;
        let start = -1;
        let hi = -Infinity;
        let lo = Infinity;
        const flush = (end: number) => {
          if (start >= 0) boxes.push({ i1: start, i2: end, top: hi, bottom: lo, fill: alpha(d.color, 0.08), border: alpha(d.color, 0.5), text: d.name, textColor: d.color });
          start = -1;
          hi = -Infinity;
          lo = Infinity;
        };
        for (let i = first; i < ctx.n; i++) {
          const inside = inRange(s.etMinute[i], d.r);
          const gap = i > first && ctx.bars.time[i] - ctx.bars.time[i - 1] > 3 * 3600;
          if (start >= 0 && (!inside || gap)) flush(i - 1);
          if (inside) {
            if (start < 0) start = i;
            if (ctx.bars.high[i] > hi) hi = ctx.bars.high[i];
            if (ctx.bars.low[i] < lo) lo = ctx.bars.low[i];
          }
        }
        flush(ctx.n - 1);
      }
      return { boxes };
    },
  },
];

// ------------------------------------------------------------------ batch 4

const LV = "Levels & sessions";

/** Bar spans of the periods in `key` (session / week / month ids). */
function spansOf(key: ArrayLike<number>): { a: number; b: number }[] {
  const out: { a: number; b: number }[] = [];
  let a = 0;
  for (let i = 1; i <= key.length; i++) {
    if (i < key.length && key[i] === key[a]) continue;
    out.push({ a, b: i - 1 });
    a = i;
  }
  return out;
}

function hlOf(ctx: ComputeContext, a: number, b: number) {
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = a; i <= b; i++) {
    hi = Math.max(hi, ctx.bars.high[i]);
    lo = Math.min(lo, ctx.bars.low[i]);
  }
  return { hi, lo };
}

type PivotSet = [string, number][];

function pivotLevels(type: string, H: number, L: number, C: number, O: number, curOpen: number): PivotSet {
  const R = H - L;
  switch (type) {
    case "Fibonacci": {
      const P = (H + L + C) / 3;
      return [["P", P], ["R1", P + 0.382 * R], ["S1", P - 0.382 * R], ["R2", P + 0.618 * R], ["S2", P - 0.618 * R], ["R3", P + R], ["S3", P - R]];
    }
    case "Woodie": {
      const P = (H + L + 2 * curOpen) / 4;
      return [["P", P], ["R1", 2 * P - L], ["S1", 2 * P - H], ["R2", P + R], ["S2", P - R], ["R3", H + 2 * (P - L)], ["S3", L - 2 * (H - P)]];
    }
    case "Classic": {
      const P = (H + L + C) / 3;
      return [["P", P], ["R1", 2 * P - L], ["S1", 2 * P - H], ["R2", P + R], ["S2", P - R], ["R3", P + 2 * R], ["S3", P - 2 * R]];
    }
    case "DM": {
      const X = C < O ? H + 2 * L + C : C > O ? 2 * H + L + C : H + L + 2 * C;
      return [["P", X / 4], ["R1", X / 2 - L], ["S1", X / 2 - H]];
    }
    case "Camarilla": {
      const P = (H + L + C) / 3;
      const k = 1.1 * R;
      return [["P", P], ["R1", C + k / 12], ["S1", C - k / 12], ["R2", C + k / 6], ["S2", C - k / 6], ["R3", C + k / 4], ["S3", C - k / 4], ["R4", C + k / 2], ["S4", C - k / 2]];
    }
    default: {
      const P = (H + L + C) / 3;
      return [["P", P], ["R1", 2 * P - L], ["S1", 2 * P - H], ["R2", P + R], ["S2", P - R], ["R3", H + 2 * (P - L)], ["S3", L - 2 * (H - P)]];
    }
  }
}

function niceRound(x: number): number {
  const e = Math.pow(10, Math.floor(Math.log10(x)));
  const f = x / e;
  return (f < 1.5 ? 1 : f < 2.25 ? 2 : f < 3.5 ? 2.5 : f < 7.5 ? 5 : 10) * e;
}

LEVELS.push(
  {
    id: "pivots-standard",
    name: "Pivot Points Standard",
    short: "Pivots",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "type", label: "Type", type: "select", default: "Traditional", options: ["Traditional", "Fibonacci", "Woodie", "Classic", "DM", "Camarilla"] },
      { id: "period", label: "Pivots timeframe", type: "select", default: "Auto", options: ["Auto", "Daily", "Weekly", "Monthly"] },
      { id: "count", label: "Number of pivots back", type: "int", default: 3, min: 1, max: 50 },
      { id: "labels", label: "Show labels", type: "bool", default: true },
    ],
    compute: (ctx, inp) => {
      const s = ctx.sessions();
      let period = str(inp, "period");
      if (period === "Auto") period = ctx.tf.seconds <= 900 ? "Daily" : ctx.tf.seconds < 86400 ? "Weekly" : "Monthly";
      const key = period === "Weekly" ? s.weekId : period === "Monthly" ? s.monthId : s.sessionId;
      const spans = spansOf(key);
      const type = str(inp, "type");
      const lines: Line[] = [];
      const showLabels = bool(inp, "labels");
      for (let k = Math.max(1, spans.length - num(inp, "count")); k < spans.length; k++) {
        const prev = spans[k - 1];
        const cur = spans[k];
        const { hi, lo } = hlOf(ctx, prev.a, prev.b);
        const set = pivotLevels(type, hi, lo, ctx.bars.close[prev.b], ctx.bars.open[prev.a], ctx.bars.open[cur.a]);
        const live = cur.b === ctx.n - 1;
        for (const [name, price] of set) {
          const color = name === "P" ? C.orange : name.startsWith("R") ? C.red : C.green;
          lines.push({ i1: cur.a, p1: price, i2: cur.b, p2: price, color: alpha(color, 0.8), extendRight: live, text: showLabels ? name : undefined });
        }
      }
      return { lines };
    },
  },
  {
    id: "pivots-hl",
    name: "Pivot Points High Low",
    short: "Pivots HL",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [lenInput(10, "Left bars", "left"), lenInput(10, "Right bars", "right")],
    compute: (ctx, inp) => {
      const L = num(inp, "left");
      const R = num(inp, "right");
      const labels: Label[] = [];
      const dec = decimalsFor(ctx.spec.tickSize);
      for (const p of ta.pivots(ctx.source("high"), L, R, true)) labels.push({ i: p.i, price: p.value, text: p.value.toFixed(dec), color: alpha(C.red, 0.85), position: "above" });
      for (const p of ta.pivots(ctx.source("low"), L, R, false)) labels.push({ i: p.i, price: p.value, text: p.value.toFixed(dec), color: alpha(C.green, 0.85), position: "below" });
      return { labels };
    },
  },
  {
    id: "wm-levels",
    name: "Weekly / monthly open, high, low",
    short: "W/M levels",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "weekly", label: "Weekly (open, prior week high / low)", type: "bool", default: true },
      { id: "monthly", label: "Monthly (open, prior month high / low)", type: "bool", default: true },
      { id: "count", label: "Periods to show", type: "int", default: 2, min: 1, max: 20 },
    ],
    compute: (ctx, inp) => {
      const s = ctx.sessions();
      const lines: Line[] = [];
      const add = (key: ArrayLike<number>, tag: string, color: string) => {
        const spans = spansOf(key);
        for (let k = Math.max(1, spans.length - num(inp, "count")); k < spans.length; k++) {
          const prev = spans[k - 1];
          const cur = spans[k];
          const { hi, lo } = hlOf(ctx, prev.a, prev.b);
          const live = cur.b === ctx.n - 1;
          lines.push({ i1: cur.a, p1: ctx.bars.open[cur.a], i2: cur.b, p2: ctx.bars.open[cur.a], color, dashed: true, extendRight: live, text: `${tag}O` });
          lines.push({ i1: cur.a, p1: hi, i2: cur.b, p2: hi, color, extendRight: live, text: `P${tag}H` });
          lines.push({ i1: cur.a, p1: lo, i2: cur.b, p2: lo, color, extendRight: live, text: `P${tag}L` });
        }
      };
      if (bool(inp, "weekly")) add(s.weekId, "W", C.purple);
      if (bool(inp, "monthly")) add(s.monthId, "M", C.pink);
      return { lines };
    },
  },
  {
    id: "52w",
    name: "52 Week High / Low",
    short: "52W H/L",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [{ id: "days", label: "Lookback (days)", type: "int", default: 364, min: 1, max: 3650 }],
    plots: [
      { id: "hi", label: "High", color: C.green, style: "step" },
      { id: "lo", label: "Low", color: C.red, style: "step" },
    ],
    compute: (ctx, inp) => {
      const { n, bars } = ctx;
      const win = num(inp, "days") * 86400;
      const hi = ta.na(n);
      const lo = ta.na(n);
      // Monotonic deques over a time window.
      const qh: number[] = [];
      const ql: number[] = [];
      let hh = 0;
      let hl = 0;
      for (let i = 0; i < n; i++) {
        while (qh.length > hh && bars.high[qh[qh.length - 1]] <= bars.high[i]) qh.pop();
        qh.push(i);
        while (ql.length > hl && bars.low[ql[ql.length - 1]] >= bars.low[i]) ql.pop();
        ql.push(i);
        while (bars.time[qh[hh]] <= bars.time[i] - win) hh++;
        while (bars.time[ql[hl]] <= bars.time[i] - win) hl++;
        hi[i] = bars.high[qh[hh]];
        lo[i] = bars.low[ql[hl]];
      }
      return { plots: { hi, lo } };
    },
  },
  {
    id: "key-levels",
    name: "Auto key levels",
    short: "Key levels",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      lenInput(5, "Swing strength (bars each side)", "strength"),
      { id: "touches", label: "Min touches", type: "int", default: 3, min: 2, max: 20 },
      { id: "tolerance", label: "Cluster tolerance (x ATR)", type: "float", default: 0.25, step: 0.05, min: 0.01 },
      { id: "lookback", label: "Lookback (bars)", type: "int", default: 1500, min: 50, max: 50000 },
      { id: "max", label: "Max levels", type: "int", default: 8, min: 1, max: 30 },
    ],
    compute: (ctx, inp) => {
      const { n } = ctx;
      if (n < 20) return {};
      const k = num(inp, "strength");
      const from = Math.max(0, n - num(inp, "lookback"));
      const h = ctx.source("high");
      const l = ctx.source("low");
      const a = ta.atr(h, l, ctx.source("close"), 14);
      const tol = (a[n - 1] === a[n - 1] ? a[n - 1] : (h[n - 1] - l[n - 1]) * 3) * num(inp, "tolerance");
      const pts = [...ta.pivots(h, k, k, true), ...ta.pivots(l, k, k, false)].filter((p) => p.i >= from).sort((x, y) => x.value - y.value);
      const clusters: { price: number; count: number; first: number }[] = [];
      let group: ta.Pivot[] = [];
      const flush = () => {
        if (group.length >= num(inp, "touches")) clusters.push({ price: group.reduce((s2, p) => s2 + p.value, 0) / group.length, count: group.length, first: Math.min(...group.map((p) => p.i)) });
        group = [];
      };
      for (const p of pts) {
        if (group.length && p.value - group[0].value > tol) flush();
        group.push(p);
      }
      flush();
      clusters.sort((x, y) => y.count - x.count);
      const lines: Line[] = clusters.slice(0, num(inp, "max")).map((c) => ({ i1: c.first, p1: c.price, i2: n - 1, p2: c.price, color: alpha(C.yellow, 0.8), width: 1 + Math.min(2, Math.floor(c.count / 3)), extendRight: true, text: `${c.count} touches` }));
      return { lines };
    },
  },
  {
    id: "rth-gap",
    name: "RTH gap / gap fill levels",
    short: "RTH gap",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [{ id: "count", label: "Sessions to show", type: "int", default: 10, min: 1, max: 100 }, { id: "minTicks", label: "Min gap (ticks)", type: "int", default: 4, min: 1 }],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const list = sessionsOf(ctx, num(inp, "count") + 1);
      const boxes: Box[] = [];
      let prevClose = NaN;
      for (const ses of list) {
        const r = rangeHL(ctx, ses.a, ses.b, (i) => s.rth[i] === 1);
        if (!r) continue;
        const open = ctx.bars.open[r.first];
        if (prevClose === prevClose && Math.abs(open - prevClose) >= num(inp, "minTicks") * ctx.spec.tickSize) {
          // Filled when price trades back to the prior close.
          let filled = -1;
          for (let i = r.first; i < ctx.n; i++) {
            if (ctx.bars.low[i] <= prevClose && ctx.bars.high[i] >= prevClose) {
              filled = i;
              break;
            }
          }
          const up = open > prevClose;
          boxes.push({
            i1: r.first,
            i2: filled < 0 ? ctx.n - 1 : filled,
            top: Math.max(open, prevClose),
            bottom: Math.min(open, prevClose),
            fill: alpha(up ? C.green : C.red, 0.12),
            border: alpha(up ? C.green : C.red, 0.5),
            dashed: filled >= 0,
            extendRight: filled < 0,
            text: filled < 0 ? "Open gap" : "Gap (filled)",
          });
        }
        prevClose = ctx.bars.close[r.last];
      }
      return { boxes };
    },
  },
  {
    id: "round-numbers",
    name: "Round-number levels",
    short: "Round #",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [{ id: "step", label: "Step (0 = auto)", type: "float", default: 0, min: 0 }, { id: "each", label: "Levels each side", type: "int", default: 6, min: 1, max: 50 }],
    compute: (ctx, inp) => {
      const { n } = ctx;
      if (!n) return {};
      const last = ctx.bars.close[n - 1];
      const step = num(inp, "step") > 0 ? num(inp, "step") : niceRound(last * 0.005);
      const base = Math.round(last / step) * step;
      const lines: Line[] = [];
      for (let k = -num(inp, "each"); k <= num(inp, "each"); k++) {
        const p = base + k * step;
        const major = Math.abs(Math.round(p / (step * 5)) * step * 5 - p) < 1e-9;
        lines.push({ i1: 0, p1: p, i2: n - 1, p2: p, color: alpha(C.white, major ? 0.35 : 0.15), width: major ? 2 : 1, extendRight: true, text: String(p) });
      }
      return { lines };
    },
  },
  {
    id: "session-lines",
    name: "Session open vertical lines",
    short: "Session lines",
    category: LV,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [{ id: "globex", label: "Globex open (17:00 CT)", type: "bool", default: true }, { id: "rth", label: "RTH open (08:30 CT)", type: "bool", default: true }],
    compute: (ctx, inp) => {
      if (!isIntraday(ctx.tf.seconds)) return {};
      const s = ctx.sessions();
      const vlines: { i: number; color: string; dashed?: boolean }[] = [];
      for (let i = 1; i < ctx.n; i++) {
        if (bool(inp, "globex") && s.sessionId[i] !== s.sessionId[i - 1]) vlines.push({ i, color: alpha(C.gray, 0.7), dashed: true });
        if (bool(inp, "rth") && s.rth[i] && !s.rth[i - 1]) vlines.push({ i, color: alpha(C.orange, 0.6), dashed: true });
      }
      return { vlines };
    },
  },
);
