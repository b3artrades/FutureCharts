/** More Fibonacci tools and the Gann tools. */
import { P, type Pt, distEllipse, distSeg, ellipse, fillPoly, label, pt, ray, rgba, stroke } from "../geom";
import type { Drawing, ToolDef, View } from "../types";
import { BLUE, GRAY, RED, col, extendProps, flag, hitSeg, int, priceOnLine, segment, txt } from "./common";
import { DEFAULT_LEVELS, levelColor, parseLevels } from "./fib";

const FIB = "Fibonacci";
const GANN = "Gann";

const levelsOf = (d: Drawing, def: string) => parseLevels(P.str(d, "levels", def));
const opacity = (d: Drawing) => (P.bool(d, "fill", true) ? P.num(d, "fillOpacity", 8) / 100 : 0);
const baseProps = (levels: string, fillOpacity = 8) => [
  txt("levels", "Levels (comma separated)", levels),
  flag("labels", "Level labels", true),
  flag("fill", "Background", true),
  int("fillOpacity", "Background opacity (%)", fillOpacity, 0, 100),
  { id: "width", label: "Line width", type: "int" as const, default: 1, min: 1, max: 4 },
];
const W = (d: Drawing) => P.num(d, "width", 1);
const dist = (a: Pt, b: Pt) => Math.hypot(b.x - a.x, b.y - a.y);

// ---------------------------------------------------------------- fib channel

const fibChannel: ToolDef = {
  id: "fibchannel",
  name: "Fib channel",
  group: "fib",
  section: FIB,
  icon: "M3 15L15 3M6 18L18 6M9 21L21 9",
  anchors: 3,
  props: [...baseProps(DEFAULT_LEVELS), ...extendProps(false, false)],
  preview(d, placed, v) {
    if (placed < 2 && d.points[2]) d.points[2] = { t: d.points[1].t, p: priceOnLine(v, d.points[0], d.points[1], d.points[1].t) };
  },
  draw(v, d) {
    const [a, b, c] = d.points;
    const off = c.p - priceOnLine(v, a, b, c.t);
    const lv = levelsOf(d, DEFAULT_LEVELS);
    const segs = lv.map((l) => segment(v, d, { t: a.t, p: a.p + off * l }, { t: b.t, p: b.p + off * l }));
    const op = opacity(d);
    for (let k = 1; k < segs.length && op > 0; k++) fillPoly(v, [segs[k - 1][0], segs[k - 1][1], segs[k][1], segs[k][0]], rgba(levelColor(lv[k], k), op));
    segs.forEach((s, k) => {
      stroke(v, s, levelColor(lv[k], k), W(d));
      if (P.bool(d, "labels", true)) label(v, String(lv[k]), s[0].x - 4, s[0].y, { color: levelColor(lv[k], k), size: 11, align: "right" });
    });
  },
  hit(v, d, x, y) {
    const [a, b, c] = d.points;
    const off = c.p - priceOnLine(v, a, b, c.t);
    return Math.min(...levelsOf(d, DEFAULT_LEVELS).map((l) => hitSeg(x, y, segment(v, d, { t: a.t, p: a.p + off * l }, { t: b.t, p: b.p + off * l }))));
  },
  handles(v, d) {
    const [a, b, c] = d.points;
    const off = c.p - priceOnLine(v, a, b, c.t);
    return [{ ...pt(v, a), id: 0 }, { ...pt(v, b), id: 1 }, { x: v.x(a.t), y: v.y(a.p + off), id: 2 }];
  },
  moveHandle(d, id, a) {
    if (id < 2) d.points[id] = a;
    else d.points[2] = { t: d.points[0].t, p: a.p };
  },
};

// ----------------------------------------------------------- time-based fibs

/** Vertical lines at bar positions, labelled at the top or bottom. */
function verticals(v: View, d: Drawing, items: { i: number; text: string }[], top: boolean): void {
  const op = opacity(d);
  items.forEach((it, k) => {
    const x = v.x(v.time(it.i));
    const c = levelColor(Number(it.text), k);
    if (op > 0 && k > 0) {
      const xp = v.x(v.time(items[k - 1].i));
      fillPoly(v, [{ x: xp, y: v.top }, { x, y: v.top }, { x, y: v.bottom }, { x: xp, y: v.bottom }], rgba(c, op));
    }
    stroke(v, [{ x, y: v.top }, { x, y: v.bottom }], c, W(d));
    if (P.bool(d, "labels", true)) label(v, it.text, x + 3, top ? v.top + 4 : v.bottom - 4, { color: c, size: 11, baseline: top ? "top" : "bottom" });
  });
}

const timeZoneItems = (v: View, d: Drawing) => {
  const i0 = v.index(d.points[0].t);
  const step = v.index(d.points[1].t) - i0;
  return parseLevels(P.str(d, "levels", "0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89")).map((k) => ({ i: i0 + k * step, text: String(k) }));
};

const fibTimeZone: ToolDef = {
  id: "fibtimezone",
  name: "Fib time zone",
  group: "fib",
  section: FIB,
  icon: "M4 3v18M7 3v18M10 3v18M15 3v18M22 3v18",
  anchors: 2,
  props: baseProps("0, 1, 2, 3, 5, 8, 13, 21, 34, 55, 89", 0),
  draw(v, d) {
    verticals(v, d, timeZoneItems(v, d), false);
    stroke(v, [pt(v, d.points[0]), pt(v, d.points[1])], rgba(GRAY, 0.8), 1, "Dashed");
  },
  hit: (v, d, x) => Math.min(...timeZoneItems(v, d).map((it) => Math.abs(x - v.x(v.time(it.i))))),
};

const trendTimeItems = (v: View, d: Drawing) => {
  const [a, b, c] = d.points;
  const span = v.index(b.t) - v.index(a.t);
  const i2 = v.index(c.t);
  return parseLevels(P.str(d, "levels", "0, 0.382, 0.5, 0.618, 1, 1.382, 1.618, 2, 2.382, 2.618, 3, 3.618, 4.236")).map((l) => ({ i: i2 + l * span, text: String(l) }));
};

const trendFibTime: ToolDef = {
  id: "trendfibtime",
  name: "Trend-based fib time",
  group: "fib",
  section: FIB,
  icon: "M3 18L8 6l4 8M14 3v18M18 3v18M22 3v18",
  anchors: 3,
  props: baseProps("0, 0.382, 0.5, 0.618, 1, 1.382, 1.618, 2, 2.382, 2.618, 3, 3.618, 4.236", 0),
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
  },
  draw(v, d) {
    stroke(v, d.points.map((a) => pt(v, a)), rgba(GRAY, 0.8), 1, "Dashed");
    verticals(v, d, trendTimeItems(v, d), true);
  },
  hit: (v, d, x, y) => Math.min(...trendTimeItems(v, d).map((it) => Math.abs(x - v.x(v.time(it.i)))), distSeg({ x, y }, pt(v, d.points[0]), pt(v, d.points[1]))),
};

// ------------------------------------------------------------------- fans

/** Rays from `o` through each target, with fills between neighbours and labels at the targets. */
function fan(v: View, d: Drawing, o: Pt, targets: { p: Pt; text: string; color: string }[]): void {
  const op = opacity(d);
  const rays = targets.map((t) => ray(v, o, t.p));
  for (let k = 1; k < rays.length && op > 0; k++) fillPoly(v, [o, rays[k - 1][1], rays[k][1]], rgba(targets[k].color, op));
  rays.forEach((r, k) => {
    stroke(v, r, targets[k].color, W(d));
    if (P.bool(d, "labels", true)) label(v, targets[k].text, targets[k].p.x + 4, targets[k].p.y, { color: targets[k].color, size: 11 });
  });
}
const hitFan = (v: View, o: Pt, targets: Pt[], x: number, y: number) => Math.min(...targets.map((t) => hitSeg(x, y, ray(v, o, t))));

const SPEED = "0.25, 0.382, 0.5, 0.618, 0.75, 1";
function speedTargets(v: View, d: Drawing) {
  const a = pt(v, d.points[0]);
  const b = pt(v, d.points[1]);
  const lv = levelsOf(d, SPEED);
  const price = lv.map((l, k) => ({ p: { x: b.x, y: a.y + (b.y - a.y) * l }, text: String(l), color: levelColor(l, k) }));
  const time = lv.filter((l) => l !== 1).map((l, k) => ({ p: { x: a.x + (b.x - a.x) * l, y: b.y }, text: String(l), color: levelColor(l, k) }));
  return { a, b, price, time };
}

const speedFan: ToolDef = {
  id: "fibspeedfan",
  name: "Fib speed resistance fan",
  group: "fib",
  section: FIB,
  icon: "M3 21L21 3M3 21L21 9M3 21L21 15M3 21L15 3M3 21L9 3",
  anchors: 2,
  props: [...baseProps(SPEED, 6), flag("grid", "Grid", true)],
  draw(v, d) {
    const { a, b, price, time } = speedTargets(v, d);
    if (P.bool(d, "grid", true)) {
      for (const t of price) stroke(v, [{ x: a.x, y: t.p.y }, { x: b.x, y: t.p.y }], rgba(GRAY, 0.35), 1);
      for (const t of time) stroke(v, [{ x: t.p.x, y: a.y }, { x: t.p.x, y: b.y }], rgba(GRAY, 0.35), 1);
    }
    fan(v, d, a, price);
    fan(v, d, a, time.reverse());
  },
  hit(v, d, x, y) {
    const { a, price, time } = speedTargets(v, d);
    return hitFan(v, a, [...price, ...time].map((t) => t.p), x, y);
  },
};

const PITCHFAN = "0, 0.25, 0.382, 0.5, 0.618, 0.75, 1";
const pitchfan: ToolDef = {
  id: "pitchfan",
  name: "Pitchfan",
  group: "fib",
  section: FIB,
  icon: "M3 20L21 4M3 20L21 10M3 20L21 16M17 4v12",
  anchors: 3,
  props: [...baseProps(PITCHFAN, 6), col("color", "Median color", RED)],
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
  },
  draw(v, d) {
    const [o, p1, p2] = d.points.map((a) => pt(v, a));
    const lv = levelsOf(d, PITCHFAN);
    fan(
      v,
      d,
      o,
      lv.map((l, k) => ({ p: { x: p1.x + (p2.x - p1.x) * l, y: p1.y + (p2.y - p1.y) * l }, text: String(l), color: l === 0.5 ? P.str(d, "color", RED) : levelColor(l, k) })),
    );
    stroke(v, [p1, p2], rgba(GRAY, 0.8), 1, "Dashed");
  },
  hit(v, d, x, y) {
    const [o, p1, p2] = d.points.map((a) => pt(v, a));
    return Math.min(
      hitFan(v, o, levelsOf(d, PITCHFAN).map((l) => ({ x: p1.x + (p2.x - p1.x) * l, y: p1.y + (p2.y - p1.y) * l })), x, y),
      distSeg({ x, y }, p1, p2),
    );
  },
};

// ------------------------------------------------------------- circles / arcs

const CIRCLES = "0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618, 3.618, 4.236";

const fibCircles: ToolDef = {
  id: "fibcircles",
  name: "Fib circles",
  group: "fib",
  section: FIB,
  icon: "M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0M12 12m-6 0a6 6 0 1 0 12 0a6 6 0 1 0-12 0M12 12m-9 0a9 9 0 1 0 18 0a9 9 0 1 0-18 0",
  anchors: 2,
  props: baseProps(CIRCLES, 0),
  draw(v, d) {
    const c = pt(v, d.points[0]);
    const b = pt(v, d.points[1]);
    const r = dist(c, b);
    levelsOf(d, CIRCLES).forEach((l, k) => {
      ellipse(v, c.x, c.y, r * l, r * l, levelColor(l, k), W(d));
      if (P.bool(d, "labels", true)) label(v, String(l), c.x + r * l + 3, c.y, { color: levelColor(l, k), size: 10 });
    });
    stroke(v, [c, b], rgba(GRAY, 0.8), 1, "Dashed");
  },
  hit(v, d, x, y) {
    const c = pt(v, d.points[0]);
    const r = dist(c, pt(v, d.points[1]));
    return Math.min(...levelsOf(d, CIRCLES).map((l) => distEllipse({ x, y }, c.x, c.y, r * l, r * l)));
  },
};

const ARCS = "0.236, 0.382, 0.5, 0.618, 0.786, 1";

const speedArcs: ToolDef = {
  id: "fibspeedarcs",
  name: "Fib speed resistance arcs",
  group: "fib",
  section: FIB,
  icon: "M3 20a9 9 0 0 1 18 0M7 20a5 5 0 0 1 10 0",
  anchors: 2,
  props: [...baseProps(ARCS, 0), flag("full", "Full circles", false)],
  draw(v, d) {
    const c = pt(v, d.points[0]);
    const b = pt(v, d.points[1]);
    const r = dist(c, b);
    // Half circles on the side of the second point.
    const up = b.y < c.y;
    const [from, to] = P.bool(d, "full") ? [0, Math.PI * 2] : up ? [Math.PI, Math.PI * 2] : [0, Math.PI];
    levelsOf(d, ARCS).forEach((l, k) => {
      ellipse(v, c.x, c.y, r * l, r * l, levelColor(l, k), W(d), from, to);
      if (P.bool(d, "labels", true)) label(v, String(l), c.x, c.y + (up ? -1 : 1) * r * l, { color: levelColor(l, k), size: 10, align: "center", baseline: up ? "bottom" : "top" });
    });
    stroke(v, [c, b], rgba(GRAY, 0.8), 1, "Dashed");
  },
  hit(v, d, x, y) {
    const c = pt(v, d.points[0]);
    const r = dist(c, pt(v, d.points[1]));
    return Math.min(...levelsOf(d, ARCS).map((l) => distEllipse({ x, y }, c.x, c.y, r * l, r * l)));
  },
};

const fibSpiral: ToolDef = {
  id: "fibspiral",
  name: "Fib spiral",
  group: "fib",
  section: FIB,
  icon: "M12 12a2 2 0 0 1 2 2 4 4 0 0 1-4 4 6 6 0 0 1-6-6 8 8 0 0 1 8-8 10 10 0 0 1 10 10",
  anchors: 2,
  props: [col("color", "Color", BLUE), { id: "width", label: "Line width", type: "int", default: 1, min: 1, max: 4 }, flag("ccw", "Counter-clockwise", false)],
  draw(v, d) {
    const c = pt(v, d.points[0]);
    const b = pt(v, d.points[1]);
    const R = dist(c, b);
    if (R < 1) return;
    const th0 = Math.atan2(b.y - c.y, b.x - c.x);
    const dir = P.bool(d, "ccw") ? -1 : 1;
    const phi = (1 + Math.sqrt(5)) / 2;
    const pts: Pt[] = [];
    // Golden spiral: radius grows by phi every quarter turn.
    for (let th = -8 * Math.PI; th <= 4 * Math.PI; th += Math.PI / 60) {
      const r = R * Math.pow(phi, (th * 2) / Math.PI);
      if (r > 6000) break;
      if (r < 0.5) continue;
      pts.push({ x: c.x + r * Math.cos(th0 + dir * th), y: c.y + r * Math.sin(th0 + dir * th) });
    }
    stroke(v, pts, P.str(d, "color", BLUE), W(d));
    stroke(v, [c, b], rgba(GRAY, 0.8), 1, "Dashed");
  },
  hit(v, d, x, y) {
    const c = pt(v, d.points[0]);
    const b = pt(v, d.points[1]);
    const R = dist(c, b);
    const th0 = Math.atan2(b.y - c.y, b.x - c.x);
    const dir = P.bool(d, "ccw") ? -1 : 1;
    const phi = (1 + Math.sqrt(5)) / 2;
    let best = distSeg({ x, y }, c, b);
    let prev: Pt | null = null;
    for (let th = -8 * Math.PI; th <= 4 * Math.PI; th += Math.PI / 30) {
      const r = R * Math.pow(phi, (th * 2) / Math.PI);
      if (r > 6000) break;
      const p = { x: c.x + r * Math.cos(th0 + dir * th), y: c.y + r * Math.sin(th0 + dir * th) };
      if (prev) best = Math.min(best, distSeg({ x, y }, prev, p));
      prev = p;
    }
    return best;
  },
};

const WEDGE = "0.236, 0.382, 0.5, 0.618, 0.786, 1";
const fibWedge: ToolDef = {
  id: "fibwedge",
  name: "Fib wedge",
  group: "fib",
  section: FIB,
  icon: "M3 20L21 6M3 20L21 18M15 9a12 12 0 0 1 0 9",
  anchors: 3,
  props: baseProps(WEDGE, 8),
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
  },
  draw(v, d) {
    const [o, a, b] = d.points.map((q) => pt(v, q));
    const R = dist(o, a);
    const t1 = Math.atan2(a.y - o.y, a.x - o.x);
    let t2 = Math.atan2(b.y - o.y, b.x - o.x);
    // Shortest way round from ray 1 to ray 2.
    while (t2 - t1 > Math.PI) t2 -= Math.PI * 2;
    while (t2 - t1 < -Math.PI) t2 += Math.PI * 2;
    const [s, e] = t1 < t2 ? [t1, t2] : [t2, t1];
    const lv = levelsOf(d, WEDGE);
    const op = opacity(d);
    const ctx = v.ctx;
    lv.forEach((l, k) => {
      const c = levelColor(l, k);
      if (op > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(o.x, o.y, R * l, s, e);
        if (k > 0) ctx.arc(o.x, o.y, R * lv[k - 1], e, s, true);
        else ctx.lineTo(o.x, o.y);
        ctx.closePath();
        ctx.fillStyle = rgba(c, op);
        ctx.fill();
        ctx.restore();
      }
      ellipse(v, o.x, o.y, R * l, R * l, c, W(d), s, e);
      if (P.bool(d, "labels", true)) label(v, String(l), o.x + R * l * Math.cos(e) + 4, o.y + R * l * Math.sin(e), { color: c, size: 10 });
    });
    const far = R * Math.max(1, ...lv);
    stroke(v, [o, { x: o.x + far * Math.cos(t1), y: o.y + far * Math.sin(t1) }], GRAY, 1);
    stroke(v, [o, { x: o.x + far * Math.cos(t2), y: o.y + far * Math.sin(t2) }], GRAY, 1);
  },
  hit(v, d, x, y) {
    const [o, a, b] = d.points.map((q) => pt(v, q));
    const R = dist(o, a);
    return Math.min(distSeg({ x, y }, o, a), distSeg({ x, y }, o, b), ...levelsOf(d, WEDGE).map((l) => distEllipse({ x, y }, o.x, o.y, R * l, R * l)));
  },
};

// ------------------------------------------------------------------- gann

const GANN_LEVELS = "0, 0.25, 0.382, 0.5, 0.618, 0.75, 1";
const GANN_COLORS = ["#787B86", "#FF9800", "#00BCD4", "#4CAF50", "#089981", "#2962FF", "#787B86"];

function gannBoxDraw(v: View, d: Drawing, a: Pt, b: Pt): void {
  const lv = levelsOf(d, GANN_LEVELS);
  const op = opacity(d);
  const xs = lv.map((l) => a.x + (b.x - a.x) * l);
  const ys = lv.map((l) => a.y + (b.y - a.y) * l);
  if (op > 0) {
    for (let k = 1; k < lv.length; k++) {
      fillPoly(v, [{ x: xs[k - 1], y: a.y }, { x: xs[k], y: a.y }, { x: xs[k], y: b.y }, { x: xs[k - 1], y: b.y }], rgba(GANN_COLORS[k % GANN_COLORS.length], op / 2));
      fillPoly(v, [{ x: a.x, y: ys[k - 1] }, { x: b.x, y: ys[k - 1] }, { x: b.x, y: ys[k] }, { x: a.x, y: ys[k] }], rgba(GANN_COLORS[k % GANN_COLORS.length], op / 2));
    }
  }
  lv.forEach((l, k) => {
    const c = GANN_COLORS[k % GANN_COLORS.length];
    stroke(v, [{ x: xs[k], y: a.y }, { x: xs[k], y: b.y }], c, W(d));
    stroke(v, [{ x: a.x, y: ys[k] }, { x: b.x, y: ys[k] }], c, W(d));
    if (P.bool(d, "labels", true)) {
      label(v, String(l), xs[k], Math.max(a.y, b.y) + 4, { color: c, size: 10, align: "center", baseline: "top" });
      label(v, String(l), Math.min(a.x, b.x) - 4, ys[k], { color: c, size: 10, align: "right" });
    }
  });
}

function hitBox(a: Pt, b: Pt, x: number, y: number): number {
  const x1 = Math.min(a.x, b.x);
  const x2 = Math.max(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const y2 = Math.max(a.y, b.y);
  if (x >= x1 && x <= x2 && y >= y1 && y <= y2) return 0;
  return Math.min(distSeg({ x, y }, { x: x1, y: y1 }, { x: x2, y: y1 }), distSeg({ x, y }, { x: x2, y: y1 }, { x: x2, y: y2 }), distSeg({ x, y }, { x: x2, y: y2 }, { x: x1, y: y2 }), distSeg({ x, y }, { x: x1, y: y2 }, { x: x1, y: y1 }));
}

const gannBox: ToolDef = {
  id: "gannbox",
  name: "Gann box",
  group: "fib",
  section: GANN,
  icon: "M3 3h18v18H3zM3 9h18M3 15h18M9 3v18M15 3v18",
  anchors: 2,
  props: baseProps(GANN_LEVELS, 10),
  draw: (v, d) => gannBoxDraw(v, d, pt(v, d.points[0]), pt(v, d.points[1])),
  hit: (v, d, x, y) => hitBox(pt(v, d.points[0]), pt(v, d.points[1]), x, y),
};

/** Gann square: grid, fan from the first corner, and arcs. */
function gannSquareDraw(v: View, d: Drawing, a: Pt, b: Pt): void {
  gannBoxDraw(v, d, a, b);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  for (const [tx, ty, c] of [
    [1, 1, RED],
    [1, 0.5, BLUE],
    [0.5, 1, BLUE],
    [1, 0.25, GRAY],
    [0.25, 1, GRAY],
  ] as [number, number, string][])
    stroke(v, [a, { x: a.x + dx * tx, y: a.y + dy * ty }], c, 1);
  for (const k of [0.5, 1]) {
    const up = dy < 0;
    const right = dx > 0;
    const from = up ? (right ? -Math.PI / 2 : Math.PI) : right ? 0 : Math.PI / 2;
    ellipse(v, a.x, a.y, Math.abs(dx) * k, Math.abs(dy) * k, rgba("#9C27B0", 0.8), 1, from, from + Math.PI / 2);
  }
}

/** Fixed square: height follows the width at a set price per bar. */
function fixedCorner(v: View, d: Drawing): Pt {
  const [p0, p1] = d.points;
  const bars = v.index(p1.t) - v.index(p0.t);
  const ppb = P.num(d, "pricePerBar", 1);
  const sign = p1.p >= p0.p ? 1 : -1;
  return { x: v.x(p1.t), y: v.y(p0.p + sign * Math.abs(bars) * ppb) };
}

const gannSquareFixed: ToolDef = {
  id: "gannsquarefixed",
  name: "Gann square fixed",
  group: "fib",
  section: GANN,
  icon: "M4 4h16v16H4zM4 20L20 4M4 12h16M12 4v16",
  anchors: 2,
  props: [...baseProps(GANN_LEVELS, 6), { id: "pricePerBar", label: "Price per bar (scale)", type: "float", default: 1, step: 0.25 }],
  preview(d, placed, v) {
    if (placed === 1) {
      // Scale so the square looks square at the current zoom.
      const ppb = (v.p(v.top) - v.p(v.bottom)) / Math.max(1, (v.bottom - v.top) / v.barSpacing);
      d.props.pricePerBar = Math.max(v.spec.tickSize, Math.round(ppb / v.spec.tickSize) * v.spec.tickSize);
    }
  },
  draw: (v, d) => gannSquareDraw(v, d, pt(v, d.points[0]), fixedCorner(v, d)),
  hit: (v, d, x, y) => hitBox(pt(v, d.points[0]), fixedCorner(v, d), x, y),
  handles: (v, d) => [{ ...pt(v, d.points[0]), id: 0 }, { ...fixedCorner(v, d), id: 1 }],
};

const gannSquare: ToolDef = {
  id: "gannsquare",
  name: "Gann square",
  group: "fib",
  section: GANN,
  icon: "M4 4h16v16H4zM4 20L20 4M4 20L20 12M4 20L12 4",
  anchors: 2,
  props: baseProps(GANN_LEVELS, 6),
  draw: (v, d) => gannSquareDraw(v, d, pt(v, d.points[0]), pt(v, d.points[1])),
  hit: (v, d, x, y) => hitBox(pt(v, d.points[0]), pt(v, d.points[1]), x, y),
};

const GANN_FAN: [string, number][] = [
  ["8/1", 8],
  ["4/1", 4],
  ["3/1", 3],
  ["2/1", 2],
  ["1/1", 1],
  ["1/2", 1 / 2],
  ["1/3", 1 / 3],
  ["1/4", 1 / 4],
  ["1/8", 1 / 8],
];
const FAN_COLORS = ["#FF9800", "#4CAF50", "#089981", "#00BCD4", "#2962FF", "#00BCD4", "#089981", "#4CAF50", "#FF9800"];

function gannFanTargets(v: View, d: Drawing) {
  const a = pt(v, d.points[0]);
  const b = pt(v, d.points[1]);
  return { a, t: GANN_FAN.map(([text, k], i) => ({ p: { x: a.x + (b.x - a.x), y: a.y + (b.y - a.y) * k }, text, color: FAN_COLORS[i] })) };
}

const gannFan: ToolDef = {
  id: "gannfan",
  name: "Gann fan",
  group: "fib",
  section: GANN,
  icon: "M3 21L9 3M3 21L15 3M3 21L21 3M3 21L21 9M3 21L21 15",
  anchors: 2,
  props: [flag("labels", "Labels", true), flag("fill", "Background", true), int("fillOpacity", "Background opacity (%)", 8, 0, 100), { id: "width", label: "Line width", type: "int", default: 1, min: 1, max: 4 }],
  draw(v, d) {
    const { a, t } = gannFanTargets(v, d);
    fan(v, d, a, t);
  },
  hit(v, d, x, y) {
    const { a, t } = gannFanTargets(v, d);
    return hitFan(
      v,
      a,
      t.map((q) => q.p),
      x,
      y,
    );
  },
};

export const FIB2: ToolDef[] = [fibChannel, fibTimeZone, speedFan, trendFibTime, fibCircles, fibSpiral, speedArcs, fibWedge, pitchfan, gannBox, gannSquareFixed, gannSquare, gannFan];
