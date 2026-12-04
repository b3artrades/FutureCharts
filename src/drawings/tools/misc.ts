/** Rectangle, text, long / short position, measurers, and volume-based anchor tools. */
import { wallClock } from "../../time";
import { P, type Pt, distSeg, fillPoly, fmtDuration, label, pt, rgba, stroke } from "../geom";
import type { Anchor, Drawing, Handle, ToolDef, View } from "../types";
import { BLUE, GREEN, RED, col, extendProps, fillProps, flag, int, lineProps, strokeLine, txt } from "./common";

// ------------------------------------------------------------------ rectangle

const PURPLE = "#9C27B0";

function rectPx(v: View, d: Drawing) {
  const a = pt(v, d.points[0]);
  const b = pt(v, d.points[1]);
  let x1 = Math.min(a.x, b.x);
  let x2 = Math.max(a.x, b.x);
  if (P.bool(d, "extendLeft")) x1 = v.left;
  if (P.bool(d, "extendRight")) x2 = v.right;
  return { x1, x2, y1: Math.min(a.y, b.y), y2: Math.max(a.y, b.y), a, b };
}

const rectangle: ToolDef = {
  id: "rectangle",
  name: "Rectangle",
  group: "shapes",
  section: "Shapes",
  icon: "M4 6h16v12H4z",
  hotkey: "Alt+Shift+R",
  anchors: 2,
  props: [...lineProps(PURPLE, 1), ...fillProps(PURPLE, 20), ...extendProps(false, false), txt("text", "Text", ""), col("textColor", "Text color", "#D1D4DC")],
  draw(v, d) {
    const r = rectPx(v, d);
    const corners: Pt[] = [
      { x: r.x1, y: r.y1 },
      { x: r.x2, y: r.y1 },
      { x: r.x2, y: r.y2 },
      { x: r.x1, y: r.y2 },
    ];
    if (P.bool(d, "fill", true)) fillPoly(v, corners, rgba(P.str(d, "fillColor", PURPLE), P.num(d, "fillOpacity", 20) / 100));
    strokeLine(v, d, [...corners, corners[0]]);
    const t = P.str(d, "text");
    if (t) label(v, t, r.x1 + 6, r.y1 + 6, { color: P.str(d, "textColor", "#D1D4DC"), baseline: "top", size: 12 });
  },
  hit(v, d, x, y) {
    const r = rectPx(v, d);
    const inside = x >= r.x1 && x <= r.x2 && y >= r.y1 && y <= r.y2;
    if (inside && P.bool(d, "fill", true)) return 0;
    const e = [
      distSeg({ x, y }, { x: r.x1, y: r.y1 }, { x: r.x2, y: r.y1 }),
      distSeg({ x, y }, { x: r.x2, y: r.y1 }, { x: r.x2, y: r.y2 }),
      distSeg({ x, y }, { x: r.x2, y: r.y2 }, { x: r.x1, y: r.y2 }),
      distSeg({ x, y }, { x: r.x1, y: r.y2 }, { x: r.x1, y: r.y1 }),
    ];
    return Math.min(...e);
  },
  handles(v, d) {
    const a = pt(v, d.points[0]);
    const b = pt(v, d.points[1]);
    const mx = (a.x + b.x) / 2;
    const my = (a.y + b.y) / 2;
    return [
      { ...a, id: 0 },
      { ...b, id: 1 },
      { x: a.x, y: b.y, id: 2 },
      { x: b.x, y: a.y, id: 3 },
      { x: mx, y: a.y, id: 4 },
      { x: mx, y: b.y, id: 5 },
      { x: a.x, y: my, id: 6 },
      { x: b.x, y: my, id: 7 },
    ];
  },
  moveHandle(d, id, a) {
    const [p0, p1] = d.points;
    if (id === 0) d.points[0] = a;
    else if (id === 1) d.points[1] = a;
    else if (id === 2) {
      d.points[0] = { t: a.t, p: p0.p };
      d.points[1] = { t: p1.t, p: a.p };
    } else if (id === 3) {
      d.points[1] = { t: a.t, p: p1.p };
      d.points[0] = { t: p0.t, p: a.p };
    } else if (id === 4) d.points[0] = { t: p0.t, p: a.p };
    else if (id === 5) d.points[1] = { t: p1.t, p: a.p };
    else if (id === 6) d.points[0] = { t: a.t, p: p0.p };
    else if (id === 7) d.points[1] = { t: a.t, p: p1.p };
  },
};

// ---------------------------------------------------------------------- text

function textBox(v: View, d: Drawing) {
  const size = P.num(d, "size", 14);
  const ctx = v.ctx;
  ctx.save();
  ctx.font = `${P.bool(d, "bold") ? "600 " : ""}${size}px ${v.font}`;
  const lines = P.str(d, "text", "Text").split("\n");
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + (P.bool(d, "bg") ? 12 : 0);
  ctx.restore();
  const h = lines.length * (size + 4) + (P.bool(d, "bg") ? 6 : 0);
  const a = pt(v, d.points[0]);
  return { x: a.x, y: a.y - h, w, h };
}

const text: ToolDef = {
  id: "text",
  name: "Text",
  group: "text",
  section: "Text and notes",
  icon: "M5 5h14M12 5v14M9 19h6",
  anchors: 1,
  editOnCreate: true,
  props: [txt("text", "Text", "Text"), col("color", "Color", BLUE), int("size", "Font size", 14, 8, 72), flag("bold", "Bold", false), flag("bg", "Background", false), col("bgColor", "Background color", "#1E222D")],
  draw(v, d) {
    const a = pt(v, d.points[0]);
    label(v, P.str(d, "text", "Text"), a.x, a.y, {
      color: P.str(d, "color", BLUE),
      size: P.num(d, "size", 14),
      bold: P.bool(d, "bold"),
      bg: P.bool(d, "bg") ? P.str(d, "bgColor", "#1E222D") : undefined,
      baseline: "bottom",
    });
  },
  hit(v, d, x, y) {
    const b = textBox(v, d);
    return x >= b.x - 2 && x <= b.x + b.w + 2 && y >= b.y - 2 && y <= b.y + b.h + 2 ? 0 : Infinity;
  },
  handles: (v, d) => [{ ...pt(v, d.points[0]), id: 0 }],
};

// ------------------------------------------------------- long / short position

function positionTool(id: string, name: string, long: boolean): ToolDef {
  // points: [entry (t0, entry), right edge (t1, entry), target (t0, target), stop (t0, stop)]
  const stats = (v: View, d: Drawing) => {
    const [e, r, tg, st] = d.points;
    const qty = P.num(d, "qty", 1);
    const tick = v.spec.tickSize;
    const tickValue = v.spec.tickValue;
    const tTicks = Math.round(Math.abs(tg.p - e.p) / tick);
    const sTicks = Math.round(Math.abs(st.p - e.p) / tick);
    // Outcome: first bar after entry (up to the right edge) that touches the stop or the target.
    const i0 = Math.round(v.index(e.t));
    const i1 = Math.min(v.bars.length - 1, Math.round(v.index(r.t)));
    let outcome: "target" | "stop" | null = null;
    let exitIdx = -1;
    for (let i = i0 + 1; i <= i1; i++) {
      const hitStop = long ? v.bars.low[i] <= st.p : v.bars.high[i] >= st.p;
      const hitTarget = long ? v.bars.high[i] >= tg.p : v.bars.low[i] <= tg.p;
      if (hitStop || hitTarget) {
        outcome = hitStop ? "stop" : "target"; // both in one bar: count the stop
        exitIdx = i;
        break;
      }
    }
    const last = i1 >= i0 && i1 >= 0 ? v.bars.close[Math.max(0, i1)] : e.p;
    const openTicks = Math.round(((long ? 1 : -1) * (last - e.p)) / tick);
    return { qty, tTicks, sTicks, tickValue, rr: sTicks ? tTicks / sTicks : 0, outcome, exitIdx, openTicks };
  };
  const money = (ticks: number, d: Drawing, tv: number) => `$${(ticks * tv * P.num(d, "qty", 1)).toFixed(2)}`;
  return {
    id,
    name,
    group: "forecast",
    section: "Forecasting",
    icon: long ? "M4 4h16M4 12h16M8 4v8M4 20h16" : "M4 4h16M4 12h16M8 12v8M4 20h16",
    anchors: 1,
    props: [int("qty", "Quantity (contracts)", 1, 1, 10000), col("profit", "Target color", GREEN), col("loss", "Stop color", RED), int("opacity", "Background opacity (%)", 20, 0, 100)],
    preview(d, _placed, v) {
      const e = d.points[0];
      const span = Math.max(v.spec.tickSize * 4, (v.p(v.top) - v.p(v.bottom)) * 0.06);
      const round = (p: number) => Math.round(p / v.spec.tickSize) * v.spec.tickSize;
      const dir = long ? 1 : -1;
      const right = v.time(Math.round(v.index(e.t)) + 25);
      d.points = [e, { t: right, p: e.p }, { t: e.t, p: round(e.p + dir * span * 2) }, { t: e.t, p: round(e.p - dir * span) }];
    },
    draw(v, d) {
      const [e, r, tg, st] = d.points;
      const x0 = v.x(e.t);
      const x1 = v.x(r.t);
      const ye = v.y(e.p);
      const yt = v.y(tg.p);
      const ys = v.y(st.p);
      const op = P.num(d, "opacity", 20) / 100;
      const profit = P.str(d, "profit", GREEN);
      const loss = P.str(d, "loss", RED);
      const box = (y1: number, y2: number, c: string) =>
        fillPoly(v, [{ x: x0, y: y1 }, { x: x1, y: y1 }, { x: x1, y: y2 }, { x: x0, y: y2 }], rgba(c, op));
      box(ye, yt, profit);
      box(ye, ys, loss);
      const s = stats(v, d);
      if (s.exitIdx >= 0) {
        const xe = v.x(v.time(s.exitIdx));
        const yx = v.y(s.outcome === "stop" ? st.p : tg.p);
        stroke(v, [{ x: x0, y: ye }, { x: xe, y: yx }], s.outcome === "stop" ? loss : profit, 1, "Dashed");
      }
      stroke(v, [{ x: x0, y: ye }, { x: x1, y: ye }], "#787B86", 1);
      const cx = (x0 + x1) / 2;
      const pctT = ((Math.abs(tg.p - e.p) / e.p) * 100).toFixed(2);
      const pctS = ((Math.abs(st.p - e.p) / e.p) * 100).toFixed(2);
      label(v, `Target: ${v.fmtPrice(Math.abs(tg.p - e.p))} (${pctT}%) ${s.tTicks} ticks, Amount: ${money(s.tTicks, d, s.tickValue)}`, cx, yt + (long ? -12 : 12), { bg: profit, color: "#fff", align: "center", size: 11 });
      label(v, `Stop: ${v.fmtPrice(Math.abs(st.p - e.p))} (${pctS}%) ${s.sTicks} ticks, Amount: ${money(s.sTicks, d, s.tickValue)}`, cx, ys + (long ? 12 : -12), { bg: loss, color: "#fff", align: "center", size: 11 });
      const result =
        s.outcome === "target"
          ? `Target hit: +${money(s.tTicks, d, s.tickValue)}`
          : s.outcome === "stop"
            ? `Stopped out: -${money(s.sTicks, d, s.tickValue)}`
            : `Open P&L: ${s.openTicks >= 0 ? "" : "-"}${money(Math.abs(s.openTicks), d, s.tickValue)}`;
      label(v, `${result}, Qty: ${s.qty}\nRisk/reward ratio: ${s.rr.toFixed(2)}`, cx, ye, {
        bg: s.outcome === "stop" ? loss : s.outcome === "target" ? profit : "#2A2E39",
        color: "#fff",
        align: "center",
        size: 11,
      });
    },
    hit(v, d, x, y) {
      const [e, r, tg, st] = d.points;
      const x0 = Math.min(v.x(e.t), v.x(r.t));
      const x1 = Math.max(v.x(e.t), v.x(r.t));
      const y0 = Math.min(v.y(tg.p), v.y(st.p));
      const y1 = Math.max(v.y(tg.p), v.y(st.p));
      return x >= x0 && x <= x1 && y >= y0 && y <= y1 ? 0 : Infinity;
    },
    handles(v, d) {
      const [e, r, tg, st] = d.points;
      const x0 = v.x(e.t);
      return [
        { x: x0, y: v.y(e.p), id: 0 },
        { x: v.x(r.t), y: v.y(e.p), id: 1 },
        { x: x0, y: v.y(tg.p), id: 2 },
        { x: x0, y: v.y(st.p), id: 3 },
      ];
    },
    moveHandle(d, id, a) {
      const [e, r, tg, st] = d.points;
      if (id === 0) d.points = [a, { t: r.t, p: a.p }, { t: a.t, p: tg.p }, { t: a.t, p: st.p }];
      else if (id === 1) d.points[1] = { t: a.t, p: e.p };
      else if (id === 2) d.points[2] = { t: e.t, p: a.p };
      else d.points[3] = { t: e.t, p: a.p };
    },
    axisPrices: (d) => d.points.slice(2).map((a) => a.p),
  };
}

// ------------------------------------------------------------------ measurers

function measureTool(id: string, name: string, icon: string, price: boolean, date: boolean): ToolDef {
  return {
    id,
    name,
    group: "forecast",
    section: "Measurers",
    icon,
    anchors: 2,
    props: [col("upColor", "Up color", BLUE), col("downColor", "Down color", RED), int("opacity", "Background opacity (%)", 20, 0, 100)],
    draw(v, d) {
      const [a, b] = d.points;
      const pa = pt(v, a);
      const pb = pt(v, b);
      const up = b.p >= a.p;
      const c = up ? P.str(d, "upColor", BLUE) : P.str(d, "downColor", RED);
      const forward = pb.x >= pa.x;
      const dc = forward ? P.str(d, "upColor", BLUE) : P.str(d, "downColor", RED);
      const color = price ? c : dc;
      fillPoly(v, [pa, { x: pb.x, y: pa.y }, pb, { x: pa.x, y: pb.y }], rgba(color, P.num(d, "opacity", 20) / 100));
      const mx = (pa.x + pb.x) / 2;
      const my = (pa.y + pb.y) / 2;
      const arrow = (from: Pt, to: Pt) => {
        stroke(v, [from, to], color, 1);
        const ang = Math.atan2(to.y - from.y, to.x - from.x);
        stroke(
          v,
          [
            { x: to.x - 7 * Math.cos(ang - 0.45), y: to.y - 7 * Math.sin(ang - 0.45) },
            to,
            { x: to.x - 7 * Math.cos(ang + 0.45), y: to.y - 7 * Math.sin(ang + 0.45) },
          ],
          color,
          1,
        );
      };
      if (price) arrow({ x: mx, y: pa.y }, { x: mx, y: pb.y });
      if (date) arrow({ x: pa.x, y: my }, { x: pb.x, y: my });
      const lines: string[] = [];
      if (price) {
        const dp = b.p - a.p;
        lines.push(`${dp >= 0 ? "+" : ""}${v.fmtPrice(dp)} (${((dp / a.p) * 100).toFixed(2)}%) ${Math.round(dp / v.spec.tickSize)} ticks`);
      }
      if (date) {
        const i0 = Math.round(v.index(a.t));
        const i1 = Math.round(v.index(b.t));
        let vol = 0;
        for (let i = Math.max(0, Math.min(i0, i1)); i <= Math.min(v.bars.length - 1, Math.max(i0, i1)); i++) vol += v.bars.volume[i];
        lines.push(`${i1 - i0} bars, ${fmtDuration(b.t - a.t)}`);
        lines.push(`Vol ${vol >= 1e6 ? `${(vol / 1e6).toFixed(2)}M` : vol >= 1e3 ? `${(vol / 1e3).toFixed(2)}K` : vol.toFixed(0)}`);
      }
      const below = price ? !up : true;
      label(v, lines.join("\n"), mx, Math.max(pa.y, pb.y) * (below ? 1 : 0) + Math.min(pa.y, pb.y) * (below ? 0 : 1) + (below ? 8 : -8), {
        bg: color,
        color: "#fff",
        align: "center",
        baseline: below ? "top" : "bottom",
        size: 11,
      });
    },
    hit(v, d, x, y) {
      const pa = pt(v, d.points[0]);
      const pb = pt(v, d.points[1]);
      return x >= Math.min(pa.x, pb.x) && x <= Math.max(pa.x, pb.x) && y >= Math.min(pa.y, pb.y) && y <= Math.max(pa.y, pb.y) ? 0 : Infinity;
    },
  };
}

// ----------------------------------------------------- volume-based (anchors)

/** "YYYY-MM-DD HH:MM[:SS]" in the chart's time zone, the format the anchored indicators read. */
export function fmtAnchor(t: number, tz: string): string {
  const w = wallClock(t, tz);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${w.year}-${p(w.month)}-${p(w.day)} ${p(w.hour)}:${p(w.minute)}${w.second ? `:${p(w.second)}` : ""}`;
}

function anchorPreview(v: View, d: Drawing, color: string): void {
  for (const a of d.points) {
    const x = v.x(a.t);
    stroke(v, [{ x, y: v.top }, { x, y: v.bottom }], color, 1, "Dashed");
  }
}

function volumeTool(id: string, name: string, icon: string, anchors: number, indicator: string, inputs: (pts: Anchor[], tz: string) => Record<string, string>): ToolDef {
  return {
    id,
    name,
    group: "forecast",
    section: "Volume-based",
    icon,
    anchors,
    props: [],
    action: { indicator, inputs },
    draw: (v, d) => anchorPreview(v, d, BLUE),
    hit: () => Infinity,
  };
}

const sortT = (pts: Anchor[]) => [...pts].sort((a, b) => a.t - b.t);

export const MISC: ToolDef[] = [
  positionTool("longposition", "Long position", true),
  positionTool("shortposition", "Short position", false),
  volumeTool("anchoredvwap", "Anchored VWAP", "M4 20V10M8 20V6M12 20V12M3 15c5-6 10-2 18-8", 1, "avwap", (p, tz) => ({ anchor: fmtAnchor(p[0].t, tz) })),
  volumeTool("fixedrangevp", "Fixed range volume profile", "M4 4v16M20 4v16M4 7h9M4 11h13M4 15h7", 2, "frvp", (p, tz) => {
    const [a, b] = sortT(p);
    return { start: fmtAnchor(a.t, tz), end: fmtAnchor(b.t, tz) };
  }),
  volumeTool("anchoredvp", "Anchored volume profile", "M4 4v16M4 7h9M4 11h13M4 15h7M4 19h4", 1, "avp", (p, tz) => ({ anchor: fmtAnchor(p[0].t, tz) })),
  measureTool("pricerange", "Price range", "M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4", true, false),
  measureTool("daterange", "Date range", "M3 12h18M7 8l-4 4 4 4M17 8l4 4-4 4", false, true),
  measureTool("datepricerange", "Date and price range", "M4 4h16v16H4zM12 7v10M7 12h10", true, true),
  rectangle,
  text,
];

export type { Handle };
