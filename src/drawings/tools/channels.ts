/** Channels and pitchforks. */
import { P, type Pt, distSeg, extend, fillPoly, label, pt, rgba, stroke } from "../geom";
import type { Anchor, Drawing, Handle, ToolDef, View } from "../types";
import { BLUE, GRAY, RED, col, extendProps, fillProps, flag, flt, hitSeg, lineColor, lineProps, lineWidth, priceOnLine, segment, strokeLine } from "./common";

const GROUP = "lines";

function fillColor(d: Drawing, def: string): string | null {
  if (!P.bool(d, "fill", true)) return null;
  return rgba(P.str(d, "fillColor", def), P.num(d, "fillOpacity", 15) / 100);
}

/** Parallel lines A (p0-p1) and B (same slope, through p2), extended per flags. */
function parallel(v: View, d: Drawing) {
  const [a0, a1, c] = d.points;
  const off = c ? c.p - priceOnLine(v, a0, a1, c.t) : 0;
  const b0 = { t: a0.t, p: a0.p + off };
  const b1 = { t: a1.t, p: a1.p + off };
  const m0 = { t: a0.t, p: a0.p + off / 2 };
  const m1 = { t: a1.t, p: a1.p + off / 2 };
  return { A: segment(v, d, a0, a1), B: segment(v, d, b0, b1), M: segment(v, d, m0, m1), b0, b1 };
}

const ICON = {
  parallel: "M3 15L15 3M9 21L21 9M3 15h.01M15 3h.01M21 9h.01",
  regression: "M3 16L21 8M3 11L21 3M3 21L21 13",
  flat: "M3 6h18M3 20L21 12",
  disjoint: "M3 6l18 6M3 20l18-6",
  pitchfork: "M3 20L10 12M10 12L21 8M7 5l14 1M13 19l8-1M7 5L13 19",
};

const parallelChannel: ToolDef = {
  id: "parallelchannel",
  name: "Parallel channel",
  group: GROUP,
  section: "Channels",
  icon: ICON.parallel,
  anchors: 3,
  props: [...lineProps(BLUE, 2), flag("middle", "Middle line", true), ...fillProps(BLUE, 12), ...extendProps(false, false)],
  preview(d, placed, v) {
    // While placing the first line, keep the channel collapsed onto it.
    if (placed < 2 && d.points[2]) d.points[2] = { t: d.points[1].t, p: priceOnLine(v, d.points[0], d.points[1], d.points[1].t) };
  },
  draw(v, d) {
    const { A, B, M } = parallel(v, d);
    const fc = fillColor(d, BLUE);
    if (fc) fillPoly(v, [A[0], A[1], B[1], B[0]], fc);
    strokeLine(v, d, A);
    strokeLine(v, d, B);
    if (P.bool(d, "middle", true)) stroke(v, M, lineColor(d), 1, "Dashed");
  },
  hit(v, d, x, y) {
    const { A, B, M } = parallel(v, d);
    return Math.min(hitSeg(x, y, A), hitSeg(x, y, B), hitSeg(x, y, M));
  },
  handles(v, d) {
    const { b0, b1 } = parallel(v, d);
    return [
      { ...pt(v, d.points[0]), id: 0 },
      { ...pt(v, d.points[1]), id: 1 },
      { ...pt(v, b0), id: 2 },
      { ...pt(v, b1), id: 3 },
    ];
  },
  moveHandle(d, id, a) {
    if (id < 2) d.points[id] = a;
    else d.points[2] = { t: id === 2 ? d.points[0].t : d.points[1].t, p: a.p };
  },
};

/** Linear regression of closes between the two anchor times. */
function regression(v: View, d: Drawing) {
  const i0 = Math.round(v.index(d.points[0].t));
  const i1 = Math.round(v.index(d.points[1].t));
  const a = Math.max(0, Math.min(i0, i1));
  const b = Math.min(v.bars.length - 1, Math.max(i0, i1));
  if (b - a < 1) return null;
  const n = b - a + 1;
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let k = 0; k < n; k++) {
    const yv = v.bars.close[a + k];
    sx += k;
    sy += yv;
    sxx += k * k;
    sxy += k * yv;
    syy += yv * yv;
  }
  const den = n * sxx - sx * sx;
  const slope = den ? (n * sxy - sx * sy) / den : 0;
  const icpt = (sy - slope * sx) / n;
  let ss = 0;
  for (let k = 0; k < n; k++) ss += (v.bars.close[a + k] - (icpt + slope * k)) ** 2;
  const dev = Math.sqrt(ss / (n - 1));
  const vy = n * syy - sy * sy;
  const r = den > 0 && vy > 0 ? (n * sxy - sx * sy) / Math.sqrt(den * vy) : 0;
  const at = (k: number, off: number): Anchor => ({ t: v.time(a + k), p: icpt + slope * k + off });
  return { a, b, dev, r, line: (off: number): [Anchor, Anchor] => [at(0, off), at(n - 1, off)] };
}

const regressionTrend: ToolDef = {
  id: "regression",
  name: "Regression trend",
  group: GROUP,
  section: "Channels",
  icon: ICON.regression,
  anchors: 2,
  props: [
    col("color", "Base line color", RED),
    col("bandColor", "Band color", BLUE),
    { id: "width", label: "Line width", type: "int", default: 1, min: 1, max: 4 },
    flt("upper", "Upper deviation", 2),
    flt("lower", "Lower deviation", 2),
    flag("pearson", "Pearson's R", true),
    ...fillProps(BLUE, 10),
    ...extendProps(false, false),
  ],
  draw(v, d) {
    const g = regression(v, d);
    if (!g) {
      strokeLine(v, d, [pt(v, d.points[0]), pt(v, d.points[1])]);
      return;
    }
    const up = segment(v, d, ...g.line(g.dev * P.num(d, "upper", 2)));
    const mid = segment(v, d, ...g.line(0));
    const dn = segment(v, d, ...g.line(-g.dev * P.num(d, "lower", 2)));
    const fc = fillColor(d, P.str(d, "bandColor", BLUE));
    if (fc) fillPoly(v, [up[0], up[1], dn[1], dn[0]], fc);
    const band = P.str(d, "bandColor", BLUE);
    stroke(v, up, band, lineWidth(d));
    stroke(v, dn, band, lineWidth(d));
    stroke(v, mid, lineColor(d), lineWidth(d), "Dashed");
    if (P.bool(d, "pearson", true)) label(v, `R ${g.r.toFixed(3)}`, dn[0].x, dn[0].y + 12, { color: GRAY, size: 11 });
  },
  hit(v, d, x, y) {
    const g = regression(v, d);
    if (!g) return distSeg({ x, y }, pt(v, d.points[0]), pt(v, d.points[1]));
    return Math.min(
      hitSeg(x, y, segment(v, d, ...g.line(g.dev * P.num(d, "upper", 2)))),
      hitSeg(x, y, segment(v, d, ...g.line(0))),
      hitSeg(x, y, segment(v, d, ...g.line(-g.dev * P.num(d, "lower", 2)))),
    );
  },
  handles(v, d) {
    const g = regression(v, d);
    if (!g) return d.points.map((a, id) => ({ ...pt(v, a), id }));
    const [m0, m1] = g.line(0);
    const first = v.index(d.points[0].t) <= v.index(d.points[1].t);
    return [
      { ...pt(v, first ? m0 : m1), id: 0 },
      { ...pt(v, first ? m1 : m0), id: 1 },
    ];
  },
};

const flatTop: ToolDef = {
  id: "flatchannel",
  name: "Flat top/bottom",
  group: GROUP,
  section: "Channels",
  icon: ICON.flat,
  anchors: 3,
  props: [...lineProps(BLUE, 2), ...fillProps(BLUE, 12), ...extendProps(false, false)],
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { t: d.points[1].t, p: d.points[1].p };
  },
  draw(v, d) {
    const [a0, a1, c] = d.points;
    const A = segment(v, d, a0, a1);
    const F = segment(v, d, { t: a0.t, p: c.p }, { t: a1.t, p: c.p });
    const fc = fillColor(d, BLUE);
    if (fc) fillPoly(v, [A[0], A[1], F[1], F[0]], fc);
    strokeLine(v, d, A);
    strokeLine(v, d, F);
  },
  hit(v, d, x, y) {
    const [a0, a1, c] = d.points;
    return Math.min(hitSeg(x, y, segment(v, d, a0, a1)), hitSeg(x, y, segment(v, d, { t: a0.t, p: c.p }, { t: a1.t, p: c.p })));
  },
  handles(v, d) {
    const [a0, a1, c] = d.points;
    return [
      { ...pt(v, a0), id: 0 },
      { ...pt(v, a1), id: 1 },
      { x: v.x(a0.t), y: v.y(c.p), id: 2 },
      { x: v.x(a1.t), y: v.y(c.p), id: 3 },
    ];
  },
  moveHandle(d, id, a) {
    if (id < 2) d.points[id] = a;
    else d.points[2] = { t: d.points[2].t, p: a.p };
  },
};

const disjoint: ToolDef = {
  id: "disjointchannel",
  name: "Disjoint channel",
  group: GROUP,
  section: "Channels",
  icon: ICON.disjoint,
  anchors: 3,
  props: [...lineProps(BLUE, 2), ...fillProps(BLUE, 12), ...extendProps(false, false)],
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { t: d.points[0].t, p: d.points[0].p };
  },
  draw(v, d) {
    const [a0, a1, c] = d.points;
    const A = segment(v, d, a0, a1);
    const B = segment(v, d, { t: a0.t, p: c.p }, { t: a1.t, p: c.p - (a1.p - a0.p) });
    const fc = fillColor(d, BLUE);
    if (fc) fillPoly(v, [A[0], A[1], B[1], B[0]], fc);
    strokeLine(v, d, A);
    strokeLine(v, d, B);
  },
  hit(v, d, x, y) {
    const [a0, a1, c] = d.points;
    return Math.min(hitSeg(x, y, segment(v, d, a0, a1)), hitSeg(x, y, segment(v, d, { t: a0.t, p: c.p }, { t: a1.t, p: c.p - (a1.p - a0.p) })));
  },
  handles(v, d) {
    const [a0, a1, c] = d.points;
    return [
      { ...pt(v, a0), id: 0 },
      { ...pt(v, a1), id: 1 },
      { x: v.x(a0.t), y: v.y(c.p), id: 2 },
      { x: v.x(a1.t), y: v.y(c.p - (a1.p - a0.p)), id: 3 },
    ];
  },
  moveHandle(d, id, a) {
    if (id < 2) d.points[id] = a;
    else if (id === 2) d.points[2] = { t: d.points[0].t, p: a.p };
    else d.points[2] = { t: d.points[0].t, p: a.p + (d.points[1].p - d.points[0].p) };
  },
};

// ---------------------------------------------------------------- pitchforks

type ForkType = "original" | "schiff" | "modschiff" | "inside";

const LEVELS = [0.25, 0.382, 0.5, 0.618, 0.75, 1, 1.5, 1.75, 2];
const LEVEL_COLORS: Record<number, string> = { 0.25: "#FFB74D", 0.382: "#81C784", 0.5: "#4DD0E1", 0.618: "#089981", 0.75: "#2962FF", 1: "#2962FF", 1.5: "#9C27B0", 1.75: "#E91E63", 2: "#F23645" };

function forkGeometry(v: View, d: Drawing, type: ForkType) {
  const [p0, p1, p2] = d.points;
  const i0 = v.index(p0.t);
  const i1 = v.index(p1.t);
  const i2 = v.index(p2.t);
  let oi = i0;
  let op = p0.p;
  if (type === "schiff") op = (p0.p + p1.p) / 2;
  if (type === "modschiff" || type === "inside") {
    oi = (i0 + i1) / 2;
    op = (p0.p + p1.p) / 2;
  }
  const mi = (i1 + i2) / 2;
  const mp = (p1.p + p2.p) / 2;
  const slope = mi === oi ? 0 : (mp - op) / (mi - oi);
  const at = (i: number) => op + slope * (i - oi);
  // Offset of P1 from the median, measured at P1's bar; levels scale it.
  const off1 = p1.p - at(i1);
  return { oi, op, mi, mp, slope, at, off1, i1, i2 };
}

/** A pitchfork line as two far-apart pixel points (start at `i`, toward the right). */
function forkLine(v: View, g: ReturnType<typeof forkGeometry>, i: number, off: number, extendLeft: boolean): [Pt, Pt] {
  const a = { x: v.x(v.time(i)), y: v.y(g.at(i) + off) };
  const j = i + 1;
  const b = { x: v.x(v.time(j)), y: v.y(g.at(j) + off) };
  return extend(v, a, b, extendLeft, true);
}

function pitchfork(id: string, name: string, type: ForkType): ToolDef {
  return {
    id,
    name,
    group: GROUP,
    section: "Pitchforks",
    icon: ICON.pitchfork,
    anchors: 3,
    props: [
      col("color", "Median color", RED),
      { id: "width", label: "Line width", type: "int", default: 2, min: 1, max: 4 },
      { id: "style", label: "Line style", type: "select", default: "Solid", options: ["Solid", "Dashed", "Dotted"] },
      ...LEVELS.map((l) => flag(`lvl${l}`, `Level ${l}`, l === 0.5 || l === 1)),
      flag("fill", "Background", true),
      { id: "fillOpacity", label: "Background opacity (%)", type: "int", default: 10, min: 0, max: 100 },
      flag("extendLeft", "Extend lines left", false),
    ],
    preview(d, placed) {
      if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
    },
    draw(v, d) {
      const g = forkGeometry(v, d, type);
      const levels = LEVELS.filter((l) => P.bool(d, `lvl${l}`, l === 0.5 || l === 1));
      const extL = P.bool(d, "extendLeft");
      const start = Math.min(g.i1, g.i2);
      const opacity = P.num(d, "fillOpacity", 10) / 100;
      // Fills between consecutive levels on both sides.
      if (P.bool(d, "fill", true) && levels.length) {
        let prev = 0;
        for (const l of levels) {
          for (const s of [1, -1]) {
            const a = forkLine(v, g, start, s * prev * g.off1, extL);
            const b = forkLine(v, g, start, s * l * g.off1, extL);
            fillPoly(v, [a[0], a[1], b[1], b[0]], rgba(LEVEL_COLORS[l], opacity));
          }
          prev = l;
        }
      }
      for (const l of levels) {
        for (const s of [1, -1]) stroke(v, forkLine(v, g, start, s * l * g.off1, extL), LEVEL_COLORS[l], 1);
      }
      stroke(v, forkLine(v, g, g.oi, 0, extL), lineColor(d), lineWidth(d), d.props.style);
      // Construction lines: P1-P2, and the origin to the median start.
      stroke(v, [pt(v, d.points[1]), pt(v, d.points[2])], rgba(GRAY, 0.8), 1, "Dashed");
      if (type !== "original") stroke(v, [pt(v, d.points[0]), { x: v.x(v.time(g.oi)), y: v.y(g.op) }], rgba(GRAY, 0.8), 1, "Dashed");
    },
    hit(v, d, x, y) {
      const g = forkGeometry(v, d, type);
      const start = Math.min(g.i1, g.i2);
      let best = hitSeg(x, y, forkLine(v, g, g.oi, 0, false));
      for (const l of LEVELS.filter((lv) => P.bool(d, `lvl${lv}`, lv === 0.5 || lv === 1))) {
        for (const s of [1, -1]) best = Math.min(best, hitSeg(x, y, forkLine(v, g, start, s * l * g.off1, false)));
      }
      return Math.min(best, distSeg({ x, y }, pt(v, d.points[1]), pt(v, d.points[2])));
    },
  };
}

export const CHANNELS: ToolDef[] = [
  parallelChannel,
  regressionTrend,
  flatTop,
  disjoint,
  pitchfork("pitchfork", "Pitchfork", "original"),
  pitchfork("schiffpitchfork", "Schiff pitchfork", "schiff"),
  pitchfork("modschiffpitchfork", "Modified Schiff pitchfork", "modschiff"),
  pitchfork("insidepitchfork", "Inside pitchfork", "inside"),
];

export type { Handle };
