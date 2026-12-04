/**
 * Volume profile tools. All profiles are built from lower-timeframe bars
 * (1-minute, or 1-second on charts of 1 minute and below), like TradingView.
 */
import type { BarSeries } from "../../data/barSeries";
import { EXCHANGE_TZ, tzOffset } from "../../time";
import { buildProfile, profileTimeframe, valueArea, type ProfileData, type RowSpec } from "../profile";
import { RTH_END_MIN, RTH_START_MIN } from "../sessions";
import * as ta from "../ta";
import type { Box, ComputeContext, IndicatorDef, InputDef, Inputs, Line, Profile } from "../types";
import { C, alpha, bool, num, parseDateTime, str } from "../util";

const CAT = "Volume profile";

// ------------------------------------------------------------------ helpers

/** RTH test on a raw time (lower-timeframe bars carry no session info of their own). */
function isRthTime(t: number): boolean {
  const ct = new Date((t + tzOffset(t, EXCHANGE_TZ)) * 1000);
  const m = ct.getUTCHours() * 60 + ct.getUTCMinutes();
  return m >= RTH_START_MIN && m < RTH_END_MIN;
}

const ltfOf = (ctx: ComputeContext) => ctx.series(ctx.spec.symbol, profileTimeframe(ctx.tf.seconds));
const ltfRequest: IndicatorDef["requests"] = (_inp, chart) => [{ symbol: chart.symbol, tf: profileTimeframe(chart.tf.seconds) }];

/** Lower-timeframe index range covering chart bars i1..i2. */
function ltfSpan(ctx: ComputeContext, ltf: BarSeries, i1: number, i2: number, rthOnly = false): [number, number] {
  const t0 = ctx.bars.time[i1];
  const t1 = i2 + 1 < ctx.n ? ctx.bars.time[i2 + 1] : Infinity;
  let a = ltf.indexAtOrBefore(t0);
  if (a < 0 || ltf.time[a] < t0) a++;
  let b = ltf.indexAtOrBefore(t1 - 1e-6);
  if (rthOnly) {
    while (a <= b && !isRthTime(ltf.time[a])) a++;
    while (b >= a && !isRthTime(ltf.time[b])) b--;
  }
  return [a, b];
}

/** Chart-bar spans of the periods defined by `key` (optionally RTH bars only), last `count` of them. */
function periodSpans(ctx: ComputeContext, key: ArrayLike<number>, count: number, rthOnly = false): { i1: number; i2: number }[] {
  const s = ctx.sessions();
  const spans: { i1: number; i2: number }[] = [];
  let a = 0;
  for (let i = 1; i <= ctx.n; i++) {
    if (i < ctx.n && key[i] === key[a]) continue;
    let i1 = a;
    let i2 = i - 1;
    if (rthOnly) {
      while (i1 <= i2 && !s.rth[i1]) i1++;
      while (i2 >= i1 && !s.rth[i2]) i2--;
    }
    if (i1 <= i2) spans.push({ i1, i2 });
    a = i;
  }
  return spans.slice(-count);
}

function toProfile(p: ProfileData, i1: number, i2: number, placement: Profile["placement"], widthFraction: number, showPoc: boolean, showVa: boolean): Profile {
  return { i1, i2, low: p.low, rowSize: p.rowSize, volume: p.volume, buy: p.buy, poc: p.poc, vah: p.vah, val: p.val, placement, widthFraction, showPoc, showVa };
}

const rowInputs = (mode: RowSpec["mode"], value: number): InputDef[] => [
  { id: "rowMode", label: "Row size", type: "select", default: mode, options: ["Number of rows", "Ticks per row"] },
  { id: "rows", label: "Rows / ticks per row", type: "int", default: value, min: 1, max: 2000 },
  { id: "va", label: "Value area volume %", type: "int", default: 70, min: 1, max: 100 },
];
const displayInputs = (width: number): InputDef[] => [
  { id: "width", label: "Width (%)", type: "int", default: width, min: 5, max: 100 },
  { id: "poc", label: "Show POC", type: "bool", default: true },
  { id: "vaLines", label: "Show value area lines", type: "bool", default: true },
];
const rowSpec = (inp: Inputs): RowSpec => ({ mode: str(inp, "rowMode") as RowSpec["mode"], value: num(inp, "rows") });

/** Profiles for chart-bar spans. */
function profilesFor(ctx: ComputeContext, inp: Inputs, spans: { i1: number; i2: number }[], rthOnly = false, placement: Profile["placement"] = "range"): Profile[] {
  const ltf = ltfOf(ctx);
  if (!ltf) return [];
  const out: Profile[] = [];
  for (const sp of spans) {
    const [a, b] = ltfSpan(ctx, ltf, sp.i1, sp.i2, rthOnly);
    const p = buildProfile(ltf, a, b, ctx.spec.tickSize, rowSpec(inp), num(inp, "va"));
    if (p) out.push(toProfile(p, sp.i1, sp.i2, placement, num(inp, "width") / 100, bool(inp, "poc"), bool(inp, "vaLines")));
  }
  return out;
}

/** First bar at or after a "YYYY-MM-DD HH:MM" time (chart time zone), or -1. */
function barAt(ctx: ComputeContext, text: string): number {
  const t = parseDateTime(text, ctx.tz);
  if (t !== t) return -1;
  let i = ctx.bars.indexAtOrBefore(t);
  if (i < 0) return 0;
  if (ctx.bars.time[i] < t) i++;
  return i < ctx.n ? i : -1;
}

/** Latest RTH open bar (fallback anchor). */
function lastRthOpen(ctx: ComputeContext): number {
  const s = ctx.sessions();
  for (let i = ctx.n - 1; i >= 0; i--) if (s.rth[i] && (i === 0 || !s.rth[i - 1] || s.sessionId[i - 1] !== s.sessionId[i])) return i;
  return Math.max(0, ctx.n - 200);
}

// --------------------------------------------------------------- session VP

function sessionVp(id: string, name: string, short: string, mode: RowSpec["mode"], rows: number): IndicatorDef {
  return {
    id,
    name,
    short,
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [
      { id: "session", label: "Session", type: "select", default: "Globex", options: ["Globex", "RTH"] },
      ...rowInputs(mode, rows),
      { id: "count", label: "Sessions to show", type: "int", default: 20, min: 1, max: 200 },
      ...displayInputs(35),
    ],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      if (!ctx.n) return {};
      const rth = str(inp, "session") === "RTH";
      return { profiles: profilesFor(ctx, inp, periodSpans(ctx, ctx.sessions().sessionId, num(inp, "count"), rth), rth) };
    },
  };
}

// ---------------------------------------------------------------- the tools

export const PROFILES: IndicatorDef[] = [
  sessionVp("svp", "Session Volume Profile", "SVP", "Number of rows", 24),
  sessionVp("svp-hd", "Session Volume Profile HD", "SVP HD", "Ticks per row", 4),
  {
    id: "vrvp",
    name: "Visible Range Volume Profile",
    short: "VRVP",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    visibleRange: true,
    format: "volume",
    inputs: [...rowInputs("Number of rows", 24), ...displayInputs(30)],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      if (!ctx.n) return {};
      return { profiles: profilesFor(ctx, inp, [{ i1: ctx.visible.from, i2: ctx.visible.to }], false, "right") };
    },
  },
  {
    id: "frvp",
    name: "Fixed Range Volume Profile",
    short: "FRVP",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [
      { id: "start", label: "Start (YYYY-MM-DD HH:MM)", type: "datetime", default: "", tooltip: "Empty = latest RTH open" },
      { id: "end", label: "End (YYYY-MM-DD HH:MM)", type: "datetime", default: "", tooltip: "Empty = latest bar" },
      ...rowInputs("Number of rows", 24),
      ...displayInputs(60),
    ],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      if (!ctx.n) return {};
      const i1 = str(inp, "start").trim() ? barAt(ctx, str(inp, "start")) : lastRthOpen(ctx);
      let i2 = str(inp, "end").trim() ? barAt(ctx, str(inp, "end")) : ctx.n - 1;
      if (i2 < 0) i2 = ctx.n - 1;
      if (i1 < 0 || i2 < i1) return {};
      const boxes: Box[] = [{ i1, i2, top: maxHigh(ctx, i1, i2), bottom: minLow(ctx, i1, i2), fill: alpha(C.blue, 0.03), border: alpha(C.blue, 0.4), dashed: true }];
      return { profiles: profilesFor(ctx, inp, [{ i1, i2 }]), boxes };
    },
  },
  {
    id: "pvp",
    name: "Periodic Volume Profile",
    short: "PVP",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [
      { id: "period", label: "Period", type: "select", default: "Week", options: ["Session", "Week", "Month"] },
      ...rowInputs("Number of rows", 24),
      { id: "count", label: "Periods to show", type: "int", default: 6, min: 1, max: 100 },
      ...displayInputs(35),
    ],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      if (!ctx.n) return {};
      const s = ctx.sessions();
      const p = str(inp, "period");
      const key = p === "Week" ? s.weekId : p === "Month" ? s.monthId : s.sessionId;
      return { profiles: profilesFor(ctx, inp, periodSpans(ctx, key, num(inp, "count"))) };
    },
  },
  {
    id: "aavp",
    name: "Auto Anchored Volume Profile",
    short: "AAVP",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [
      { id: "anchor", label: "Anchor", type: "select", default: "Auto", options: ["Auto", "Session", "Week", "Month", "Highest high", "Lowest low", "Highest volume"] },
      { id: "lookback", label: "Lookback (bars, for high/low/volume anchors)", type: "int", default: 200, min: 2, max: 20000 },
      ...rowInputs("Number of rows", 24),
      ...displayInputs(40),
    ],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      const { n, bars } = ctx;
      if (!n) return {};
      const s = ctx.sessions();
      let mode = str(inp, "anchor");
      if (mode === "Auto") mode = ctx.tf.seconds <= 900 ? "Session" : ctx.tf.seconds <= 14400 ? "Week" : "Month";
      let a = 0;
      if (mode === "Session" || mode === "Week" || mode === "Month") {
        const key = mode === "Week" ? s.weekId : mode === "Month" ? s.monthId : s.sessionId;
        a = n - 1;
        while (a > 0 && key[a - 1] === key[n - 1]) a--;
      } else {
        const from = Math.max(0, n - num(inp, "lookback"));
        a = from;
        for (let i = from; i < n; i++) {
          if (mode === "Highest high" ? bars.high[i] > bars.high[a] : mode === "Lowest low" ? bars.low[i] < bars.low[a] : bars.volume[i] > bars.volume[a]) a = i;
        }
      }
      return { profiles: profilesFor(ctx, inp, [{ i1: a, i2: n - 1 }]), vlines: [{ i: a, color: alpha(C.orange, 0.6), dashed: true }] };
    },
  },
  {
    id: "avp",
    name: "Anchored Volume Profile",
    short: "AVP",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [{ id: "anchor", label: "Anchor (YYYY-MM-DD HH:MM)", type: "datetime", default: "", tooltip: "Empty = latest RTH open" }, ...rowInputs("Number of rows", 24), ...displayInputs(40)],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      if (!ctx.n) return {};
      const a = str(inp, "anchor").trim() ? barAt(ctx, str(inp, "anchor")) : lastRthOpen(ctx);
      if (a < 0) return {};
      return { profiles: profilesFor(ctx, inp, [{ i1: a, i2: ctx.n - 1 }]), vlines: [{ i: a, color: alpha(C.orange, 0.6), dashed: true }] };
    },
  },
  {
    id: "tpo",
    name: "Market Profile (TPO)",
    short: "TPO",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: 0,
    inputs: [
      { id: "session", label: "Session", type: "select", default: "RTH", options: ["RTH", "Globex"] },
      { id: "period", label: "TPO period (minutes)", type: "select", default: "30", options: ["5", "15", "30", "60"] },
      { id: "ticks", label: "Ticks per row", type: "int", default: 20, min: 1, max: 2000 },
      { id: "va", label: "Value area %", type: "int", default: 70, min: 1, max: 100 },
      { id: "count", label: "Sessions to show", type: "int", default: 5, min: 1, max: 60 },
      { id: "width", label: "Width (%)", type: "int", default: 45, min: 5, max: 100 },
      { id: "ib", label: "Show initial balance", type: "bool", default: true },
    ],
    requests: () => [],
    compute: (ctx, inp) => {
      if (!ctx.n || ctx.tf.seconds > 1800) return {};
      const rth = str(inp, "session") === "RTH";
      const periodSec = Number(str(inp, "period")) * 60;
      const rowSize = num(inp, "ticks") * ctx.spec.tickSize;
      const profiles: Profile[] = [];
      const lines: Line[] = [];
      for (const sp of periodSpans(ctx, ctx.sessions().sessionId, num(inp, "count"), rth)) {
        // Rows touched by each TPO period.
        let lo = Infinity;
        let hi = -Infinity;
        for (let i = sp.i1; i <= sp.i2; i++) {
          lo = Math.min(lo, ctx.bars.low[i]);
          hi = Math.max(hi, ctx.bars.high[i]);
        }
        const base = Math.floor(lo / rowSize) * rowSize;
        const rows = Math.max(1, Math.floor((hi - base) / rowSize) + 1);
        const counts = new Float64Array(rows);
        const t0 = ctx.bars.time[sp.i1];
        let period = -1;
        let pLo = 0;
        let pHi = 0;
        let ibLo = Infinity;
        let ibHi = -Infinity;
        let ibEnd = sp.i1;
        const flush = () => {
          if (period < 0) return;
          const r0 = Math.max(0, Math.floor((pLo - base) / rowSize));
          const r1 = Math.min(rows - 1, Math.floor((pHi - base) / rowSize));
          for (let r = r0; r <= r1; r++) counts[r]++;
        };
        for (let i = sp.i1; i <= sp.i2; i++) {
          const p = Math.floor((ctx.bars.time[i] - t0) / periodSec);
          if (p !== period) {
            flush();
            period = p;
            pLo = ctx.bars.low[i];
            pHi = ctx.bars.high[i];
          } else {
            pLo = Math.min(pLo, ctx.bars.low[i]);
            pHi = Math.max(pHi, ctx.bars.high[i]);
          }
          if (p < 2) {
            ibLo = Math.min(ibLo, ctx.bars.low[i]);
            ibHi = Math.max(ibHi, ctx.bars.high[i]);
            ibEnd = i;
          }
        }
        flush();
        const va = valueArea(counts, num(inp, "va"));
        profiles.push({ i1: sp.i1, i2: sp.i2, low: base, rowSize, volume: counts, buy: counts, poc: va.poc, vah: va.vah, val: va.val, placement: "range", widthFraction: num(inp, "width") / 100, showPoc: true, showVa: true });
        if (bool(inp, "ib") && isFinite(ibHi)) {
          const live = sp.i2 === ctx.n - 1;
          lines.push({ i1: sp.i1, p1: ibHi, i2: Math.max(ibEnd, sp.i2), p2: ibHi, color: alpha(C.yellow, 0.7), dashed: true, extendRight: live, text: "IBH" });
          lines.push({ i1: sp.i1, p1: ibLo, i2: Math.max(ibEnd, sp.i2), p2: ibLo, color: alpha(C.yellow, 0.7), dashed: true, extendRight: live, text: "IBL" });
        }
      }
      return { profiles, lines };
    },
  },
  {
    id: "prior-poc-va",
    name: "POC / VAH / VAL lines (prior sessions)",
    short: "Prior POC/VA",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "price",
    inputs: [
      { id: "session", label: "Session", type: "select", default: "Globex", options: ["Globex", "RTH"] },
      { id: "ticks", label: "Ticks per row", type: "int", default: 4, min: 1, max: 1000 },
      { id: "va", label: "Value area volume %", type: "int", default: 70, min: 1, max: 100 },
      { id: "count", label: "Sessions to show", type: "int", default: 5, min: 1, max: 100 },
    ],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      const ltf = ltfOf(ctx);
      if (!ltf || !ctx.n) return {};
      const rth = str(inp, "session") === "RTH";
      const all = periodSpans(ctx, ctx.sessions().sessionId, num(inp, "count") + 1, false);
      const lines: Line[] = [];
      for (let k = 1; k < all.length; k++) {
        const prev = all[k - 1];
        const cur = all[k];
        const [a, b] = ltfSpan(ctx, ltf, prev.i1, prev.i2, rth);
        const p = buildProfile(ltf, a, b, ctx.spec.tickSize, { mode: "Ticks per row", value: num(inp, "ticks") }, num(inp, "va"));
        if (!p) continue;
        const live = cur.i2 === ctx.n - 1;
        const at = (r: number, edge: number) => p.low + (r + edge) * p.rowSize;
        lines.push({ i1: cur.i1, p1: at(p.poc, 0.5), i2: cur.i2, p2: at(p.poc, 0.5), color: "#FF5252", width: 2, extendRight: live, text: "pPOC" });
        lines.push({ i1: cur.i1, p1: at(p.vah, 1), i2: cur.i2, p2: at(p.vah, 1), color: C.blue, dashed: true, extendRight: live, text: "pVAH" });
        lines.push({ i1: cur.i1, p1: at(p.val, 0), i2: cur.i2, p2: at(p.val, 0), color: C.blue, dashed: true, extendRight: live, text: "pVAL" });
      }
      return { lines };
    },
  },
  {
    id: "developing-poc",
    name: "Developing POC / value area",
    short: "dPOC",
    category: CAT,
    placement: "overlay",
    format: "price",
    inputs: [
      { id: "session", label: "Session", type: "select", default: "Globex", options: ["Globex", "RTH"] },
      { id: "ticks", label: "Ticks per row", type: "int", default: 4, min: 1, max: 1000 },
      { id: "va", label: "Value area volume %", type: "int", default: 70, min: 1, max: 100 },
    ],
    plots: [
      { id: "poc", label: "Developing POC", color: "#FF5252", style: "step", width: 2 },
      { id: "vah", label: "Developing VAH", color: C.blue, style: "step" },
      { id: "val", label: "Developing VAL", color: C.blue, style: "step" },
    ],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      const ltf = ltfOf(ctx);
      const { n } = ctx;
      const poc = ta.na(n);
      const vah = ta.na(n);
      const val = ta.na(n);
      const breaks = new Uint8Array(n);
      if (!ltf || !n) return { plots: { poc, vah, val } };
      const s = ctx.sessions();
      const rth = str(inp, "session") === "RTH";
      const rowSize = num(inp, "ticks") * ctx.spec.tickSize;
      const vaPct = num(inp, "va") / 100;
      const SIZE = 8192;
      const vol = new Float64Array(SIZE);
      let base = 0;
      let minR = SIZE;
      let maxR = -1;
      let total = 0;
      let active = false;
      let j = Math.max(0, ltf.indexAtOrBefore(ctx.bars.time[0]));
      for (let i = 0; i < n; i++) {
        const newSession = i === 0 || s.sessionId[i] !== s.sessionId[i - 1] || (rth && s.rth[i] && !s.rth[i - 1]);
        if (rth && !s.rth[i]) {
          active = false;
          continue;
        }
        if (newSession || !active) {
          vol.fill(0);
          base = Math.floor(ctx.bars.open[i] / rowSize) - SIZE / 2;
          minR = SIZE;
          maxR = -1;
          total = 0;
          active = true;
          breaks[i] = 1;
        }
        // Add this bar's lower-timeframe bars.
        const t0 = ctx.bars.time[i];
        const t1 = i + 1 < n ? ctx.bars.time[i + 1] : Infinity;
        while (j < ltf.length && ltf.time[j] < t0) j++;
        while (j < ltf.length && ltf.time[j] < t1) {
          const r0 = Math.min(SIZE - 1, Math.max(0, Math.floor(ltf.low[j] / rowSize) - base));
          const r1 = Math.min(SIZE - 1, Math.max(0, Math.floor(ltf.high[j] / rowSize) - base));
          const per = ltf.volume[j] / (r1 - r0 + 1);
          for (let r = r0; r <= r1; r++) vol[r] += per;
          total += ltf.volume[j];
          if (r0 < minR) minR = r0;
          if (r1 > maxR) maxR = r1;
          j++;
        }
        if (maxR < minR || total <= 0) continue;
        let p = minR;
        for (let r = minR; r <= maxR; r++) if (vol[r] > vol[p]) p = r;
        let up = p;
        let dn = p;
        let inVa = vol[p];
        while (inVa < total * vaPct && (up < maxR || dn > minR)) {
          const above = up < maxR ? vol[up + 1] : -1;
          const below = dn > minR ? vol[dn - 1] : -1;
          if (above >= below) inVa += vol[++up];
          else inVa += vol[--dn];
        }
        poc[i] = (base + p + 0.5) * rowSize;
        vah[i] = (base + up + 1) * rowSize;
        val[i] = (base + dn) * rowSize;
      }
      return { plots: { poc, vah, val }, breaks };
    },
  },
  {
    id: "hvn-lvn",
    name: "High / low volume nodes (HVN / LVN)",
    short: "HVN/LVN",
    category: CAT,
    placement: "overlay",
    autoscale: false,
    format: "volume",
    inputs: [
      { id: "session", label: "Session", type: "select", default: "Globex", options: ["Globex", "RTH"] },
      { id: "ticks", label: "Ticks per row", type: "int", default: 4, min: 1, max: 1000 },
      { id: "smooth", label: "Smoothing (rows)", type: "int", default: 5, min: 1, max: 51 },
      { id: "nodes", label: "Nodes per type", type: "int", default: 3, min: 1, max: 20 },
      { id: "count", label: "Sessions to show", type: "int", default: 3, min: 1, max: 30 },
      { id: "extend", label: "Extend current session's nodes", type: "bool", default: true },
    ],
    requests: ltfRequest,
    compute: (ctx, inp) => {
      const ltf = ltfOf(ctx);
      if (!ltf || !ctx.n) return {};
      const rth = str(inp, "session") === "RTH";
      const boxes: Box[] = [];
      const k = num(inp, "nodes");
      const w = Math.max(1, Math.floor(num(inp, "smooth") / 2));
      for (const sp of periodSpans(ctx, ctx.sessions().sessionId, num(inp, "count"), rth)) {
        const [a, b] = ltfSpan(ctx, ltf, sp.i1, sp.i2, rth);
        const p = buildProfile(ltf, a, b, ctx.spec.tickSize, { mode: "Ticks per row", value: num(inp, "ticks") });
        if (!p || p.volume.length < 5) continue;
        const sm = Float64Array.from(p.volume, (_, r) => {
          let s = 0;
          let c = 0;
          for (let q = r - w; q <= r + w; q++) if (q >= 0 && q < p.volume.length) (s += p.volume[q]), c++;
          return s / c;
        });
        const mean = sm.reduce((x, y) => x + y, 0) / sm.length;
        const peaks: { r: number; v: number }[] = [];
        const troughs: { r: number; v: number }[] = [];
        for (let r = w; r < sm.length - w; r++) {
          let isMax = true;
          let isMin = true;
          for (let q = r - w; q <= r + w; q++) {
            if (q === r) continue;
            if (sm[q] > sm[r]) isMax = false;
            if (sm[q] < sm[r]) isMin = false;
          }
          if (isMax && sm[r] > mean * 1.2) peaks.push({ r, v: sm[r] });
          if (isMin && sm[r] < mean * 0.6) troughs.push({ r, v: sm[r] });
        }
        peaks.sort((x, y) => y.v - x.v);
        troughs.sort((x, y) => x.v - y.v);
        const live = sp.i2 === ctx.n - 1 && bool(inp, "extend");
        const zone = (r: number, color: string, text: string): Box => ({
          i1: sp.i1,
          i2: sp.i2,
          top: p.low + (Math.min(p.volume.length - 1, r + w) + 1) * p.rowSize,
          bottom: p.low + Math.max(0, r - w) * p.rowSize,
          fill: alpha(color, 0.18),
          border: alpha(color, 0.5),
          extendRight: live,
          text,
          textColor: color,
        });
        const taken: number[] = [];
        const pick = (list: { r: number }[]) => {
          const out: number[] = [];
          for (const x of list) {
            if (out.length >= k) break;
            if (taken.some((t) => Math.abs(t - x.r) <= 2 * w)) continue;
            out.push(x.r);
            taken.push(x.r);
          }
          return out;
        };
        for (const r of pick(peaks)) boxes.push(zone(r, C.orange, "HVN"));
        for (const r of pick(troughs)) boxes.push(zone(r, C.cyan, "LVN"));
      }
      return { boxes };
    },
  },
];

function maxHigh(ctx: ComputeContext, a: number, b: number): number {
  let m = -Infinity;
  for (let i = a; i <= b; i++) m = Math.max(m, ctx.bars.high[i]);
  return m;
}

function minLow(ctx: ComputeContext, a: number, b: number): number {
  let m = Infinity;
  for (let i = a; i <= b; i++) m = Math.min(m, ctx.bars.low[i]);
  return m;
}
