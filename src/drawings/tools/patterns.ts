/** Chart patterns, Elliott waves and cycles. */
import { P, type Pt, distEllipse, distSeg, ellipse, extend, fillPoly, label, peakSide, pt, rgba, stroke } from "../geom";
import type { Drawing, ToolDef, View } from "../types";
import { BLUE, GRAY, col, flag, int, sel } from "./common";

const PAT = "Chart patterns";
const EW = "Elliott waves";
const CYC = "Cycles";

const color = (d: Drawing, def = BLUE) => P.str(d, "color", def);
const W = (d: Drawing) => P.num(d, "width", 2);
const pts = (v: View, d: Drawing) => d.points.map((a) => pt(v, a));
const hitPoly = (p: Pt[], x: number, y: number) => {
  let best = Infinity;
  for (let k = 1; k < p.length; k++) best = Math.min(best, distSeg({ x, y }, p[k - 1], p[k]));
  return best;
};
const mid = (a: Pt, b: Pt): Pt => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** Labels each point above / below depending on whether it's a peak or a trough. */
function pointLabels(v: View, p: Pt[], names: string[], c: string, bg = true): void {
  names.forEach((n, i) => {
    if (!n || !p[i]) return;
    const above = peakSide(p, i) === "above";
    label(v, n, p[i].x, p[i].y + (above ? -8 : 8), { color: bg ? "#fff" : c, bg: bg ? c : undefined, align: "center", baseline: above ? "bottom" : "top", size: 11, pad: bg ? 4 : 0 });
  });
}

/** |price move of leg b| / |price move of leg a|, as text. */
const ratio = (a: [number, number], b: [number, number]) => {
  const r = Math.abs(b[1] - b[0]) / Math.abs(a[1] - a[0] || NaN);
  return isFinite(r) ? r.toFixed(3) : "—";
};

const patternProps = (c = BLUE) => [col("color", "Color", c), int("width", "Line width", 2, 1, 4), flag("fill", "Background", true), int("fillOpacity", "Background opacity (%)", 15, 0, 100), flag("labels", "Labels", true)];
const fill = (d: Drawing) => (P.bool(d, "fill", true) ? rgba(color(d), P.num(d, "fillOpacity", 15) / 100) : null);

interface RatioLine {
  from: number;
  to: number;
  /** Price legs (point indexes) compared: |legB| / |legA|. */
  legA: [number, number];
  legB: [number, number];
}

/** Polyline patterns: points, labels, optional filled triangles and dashed ratio lines. */
function pattern(id: string, name: string, icon: string, names: string[], opts: { triangles?: number[][]; ratios?: RatioLine[]; extra?: (v: View, d: Drawing, p: Pt[]) => void } = {}): ToolDef {
  return {
    id,
    name,
    group: "patterns",
    section: PAT,
    icon,
    anchors: names.length,
    props: patternProps(),
    draw(v, d) {
      const p = pts(v, d);
      const f = fill(d);
      if (f) for (const tri of opts.triangles ?? []) fillPoly(v, tri.map((i) => p[i]), f);
      opts.extra?.(v, d, p);
      stroke(v, p, color(d), W(d));
      if (P.bool(d, "labels", true)) {
        for (const r of opts.ratios ?? []) {
          stroke(v, [p[r.from], p[r.to]], rgba(color(d), 0.7), 1, "Dashed");
          const m = mid(p[r.from], p[r.to]);
          const price = (i: number) => d.points[i].p;
          label(v, ratio([price(r.legA[0]), price(r.legA[1])], [price(r.legB[0]), price(r.legB[1])]), m.x, m.y, { color: "#fff", bg: rgba(color(d), 0.85), align: "center", size: 10, pad: 3 });
        }
        pointLabels(v, p, names, color(d));
      }
    },
    hit: (v, d, x, y) => hitPoly(pts(v, d), x, y),
  };
}

/** Head and shoulders: neckline through the two troughs, filled humps. */
function headShouldersExtra(v: View, d: Drawing, p: Pt[]): void {
  if (p.length < 7) return;
  const [n1, n2] = extend(v, p[2], p[4], true, true);
  const neckAt = (x: number) => (Math.abs(n2.x - n1.x) < 1e-9 ? p[2].y : n1.y + ((n2.y - n1.y) * (x - n1.x)) / (n2.x - n1.x));
  const f = fill(d);
  if (f) for (const [a, b, c] of [[0, 1, 2], [2, 3, 4], [4, 5, 6]]) fillPoly(v, [{ x: p[a].x, y: neckAt(p[a].x) }, p[b], { x: p[c].x, y: neckAt(p[c].x) }], f);
  const left = Math.min(p[0].x, p[6].x);
  const right = Math.max(p[0].x, p[6].x);
  stroke(v, [{ x: left, y: neckAt(left) }, { x: right, y: neckAt(right) }], rgba(color(d), 0.8), 1, "Dashed");
}

function triangleExtra(v: View, d: Drawing, p: Pt[]): void {
  if (p.length < 4) return;
  const f = fill(d);
  if (f) fillPoly(v, [p[0], p[1], p[3], p[2]], f);
  stroke(v, extend(v, p[0], p[2], false, true), rgba(color(d), 0.7), 1, "Dashed");
  stroke(v, extend(v, p[1], p[3], false, true), rgba(color(d), 0.7), 1, "Dashed");
}

// --------------------------------------------------------------- elliott

const DEGREES = ["(1) (A)", "1 A", "i a", "① Ⓐ", "[1] [A]"];
const CIRCLED_NUM = ["⓪", "①", "②", "③", "④", "⑤"];
const CIRCLED_LET: Record<string, string> = { A: "Ⓐ", B: "Ⓑ", C: "Ⓒ", D: "Ⓓ", E: "Ⓔ", W: "Ⓦ", X: "Ⓧ", Y: "Ⓨ", Z: "Ⓩ" };
const ROMAN = ["0", "i", "ii", "iii", "iv", "v"];

function waveLabel(raw: string, degree: string): string {
  const isNum = /^\d$/.test(raw);
  switch (degree) {
    case "1 A":
      return raw;
    case "i a":
      return isNum ? ROMAN[Number(raw)] : raw.toLowerCase();
    case "① Ⓐ":
      return isNum ? CIRCLED_NUM[Number(raw)] : (CIRCLED_LET[raw] ?? raw);
    case "[1] [A]":
      return `[${raw}]`;
    default:
      return `(${raw})`;
  }
}

function elliott(id: string, name: string, names: string[], c: string): ToolDef {
  return {
    id,
    name,
    group: "patterns",
    section: EW,
    icon: "M3 18l4-8 3 4 5-10 3 6 3-3",
    anchors: names.length,
    props: [col("color", "Color", c), int("width", "Line width", 2, 1, 4), sel("degree", "Labels", DEGREES[0], DEGREES), flag("lines", "Show wave lines", true)],
    draw(v, d) {
      const p = pts(v, d);
      if (P.bool(d, "lines", true)) stroke(v, p, color(d, c), W(d));
      const degree = P.str(d, "degree", DEGREES[0]);
      pointLabels(
        v,
        p,
        names.map((n) => (n ? waveLabel(n, degree) : "")),
        color(d, c),
        false,
      );
    },
    hit: (v, d, x, y) => hitPoly(pts(v, d), x, y),
  };
}

// ----------------------------------------------------------------- cycles

const cycleProps = [col("color", "Color", BLUE), int("width", "Line width", 1, 1, 4)];

const cyclicXs = (v: View, d: Drawing) => {
  const x0 = v.x(d.points[0].t);
  const step = v.x(d.points[1].t) - x0;
  const out: number[] = [];
  if (Math.abs(step) < 2) return [x0];
  for (let x = x0, k = 0; k < 500 && (step > 0 ? x <= v.right + Math.abs(step) : x >= v.left - Math.abs(step)); x += step, k++) out.push(x);
  return out;
};

const cyclicLines: ToolDef = {
  id: "cycliclines",
  name: "Cyclic lines",
  group: "patterns",
  section: CYC,
  icon: "M4 3v18M9 3v18M14 3v18M19 3v18",
  anchors: 2,
  props: cycleProps,
  draw(v, d) {
    for (const x of cyclicXs(v, d)) stroke(v, [{ x, y: v.top }, { x, y: v.bottom }], color(d), W(d) || 1);
  },
  hit: (v, d, x) => Math.min(...cyclicXs(v, d).map((cx) => Math.abs(x - cx))),
};

const timeCycleArcs = (v: View, d: Drawing) => {
  const a = pt(v, d.points[0]);
  const b = pt(v, d.points[1]);
  const w = b.x - a.x;
  const h = Math.abs(b.y - a.y) || Math.abs(w) / 2;
  const up = b.y <= a.y;
  const centers: number[] = [];
  if (Math.abs(w) >= 2) for (let k = 0; k < 400; k++) {
    const cx = a.x + w * (k + 0.5);
    if (w > 0 ? cx - w / 2 > v.right : cx - w / 2 < v.left) break;
    centers.push(cx);
  }
  return { a, rx: Math.abs(w) / 2, ry: h, up, centers };
};

const timeCycles: ToolDef = {
  id: "timecycles",
  name: "Time cycles",
  group: "patterns",
  section: CYC,
  icon: "M2 18a5 5 0 0 1 10 0a5 5 0 0 1 10 0",
  anchors: 2,
  props: [...cycleProps, flag("fill", "Background", true), int("fillOpacity", "Background opacity (%)", 10, 0, 100)],
  draw(v, d) {
    const g = timeCycleArcs(v, d);
    const f = P.bool(d, "fill", true) ? rgba(color(d), P.num(d, "fillOpacity", 10) / 100) : undefined;
    for (const cx of g.centers) ellipse(v, cx, g.a.y, g.rx, g.ry, color(d), W(d) || 1, g.up ? Math.PI : 0, g.up ? Math.PI * 2 : Math.PI, f);
    stroke(v, [{ x: Math.min(g.a.x, g.centers.at(-1) ?? g.a.x), y: g.a.y }, { x: v.right, y: g.a.y }], rgba(GRAY, 0.5), 1, "Dashed");
  },
  hit(v, d, x, y) {
    const g = timeCycleArcs(v, d);
    return Math.min(...g.centers.map((cx) => ((g.up ? y <= g.a.y : y >= g.a.y) ? distEllipse({ x, y }, cx, g.a.y, g.rx, g.ry) : Infinity)));
  },
};

function sinePoints(v: View, d: Drawing): Pt[] {
  const a = pt(v, d.points[0]);
  const b = pt(v, d.points[1]);
  const half = b.x - a.x;
  if (Math.abs(half) < 2) return [a, b];
  const midY = (a.y + b.y) / 2;
  const amp = (a.y - b.y) / 2;
  const out: Pt[] = [];
  for (let x = v.left; x <= v.right; x += 2) out.push({ x, y: midY + amp * Math.cos((Math.PI * (x - a.x)) / half) });
  return out;
}

const sineLine: ToolDef = {
  id: "sineline",
  name: "Sine line",
  group: "patterns",
  section: CYC,
  icon: "M2 12c3-8 6-8 10 0s7 8 10 0",
  anchors: 2,
  props: cycleProps,
  draw: (v, d) => stroke(v, sinePoints(v, d), color(d), W(d) || 1),
  hit: (v, d, x, y) => hitPoly(sinePoints(v, d), x, y),
};

export const PATTERNS: ToolDef[] = [
  pattern("xabcd", "XABCD pattern", "M3 18L7 6l5 9 4-7 5 10M3 18l9-3M12 15l9 3", ["X", "A", "B", "C", "D"], {
    triangles: [
      [0, 1, 2],
      [2, 3, 4],
    ],
    ratios: [
      { from: 0, to: 2, legA: [0, 1], legB: [1, 2] },
      { from: 1, to: 3, legA: [1, 2], legB: [2, 3] },
      { from: 2, to: 4, legA: [2, 3], legB: [3, 4] },
      { from: 0, to: 4, legA: [0, 1], legB: [1, 4] },
    ],
  }),
  pattern("cypher", "Cypher pattern", "M3 18L7 6l5 9 4-9 5 12", ["X", "A", "B", "C", "D"], {
    triangles: [
      [0, 1, 2],
      [2, 3, 4],
    ],
    ratios: [
      { from: 0, to: 2, legA: [0, 1], legB: [1, 2] },
      { from: 0, to: 3, legA: [0, 1], legB: [0, 3] },
      { from: 2, to: 4, legA: [0, 3], legB: [3, 4] },
    ],
  }),
  pattern("headshoulders", "Head and shoulders", "M2 18l3-6 3 4 4-10 4 10 3-4 3 6", ["", "Left Shoulder", "", "Head", "", "Right Shoulder", ""], { extra: headShouldersExtra }),
  pattern("abcd", "ABCD pattern", "M3 18L9 6l5 8 7-10", ["A", "B", "C", "D"], {
    ratios: [
      { from: 0, to: 2, legA: [0, 1], legB: [1, 2] },
      { from: 1, to: 3, legA: [1, 2], legB: [2, 3] },
    ],
  }),
  pattern("trianglepattern", "Triangle pattern", "M3 5l6 14 5-10 4 7M3 5l18 8M9 19l12-6", ["A", "B", "C", "D"], { extra: triangleExtra }),
  pattern("threedrives", "Three drives pattern", "M2 20l3-6 3 3 4-8 3 3 4-9 3 3", ["", "1", "", "2", "", "3", ""], {
    ratios: [
      { from: 1, to: 3, legA: [1, 2], legB: [2, 3] },
      { from: 3, to: 5, legA: [3, 4], legB: [4, 5] },
    ],
  }),
  elliott("elliottimpulse", "Elliott impulse wave (1·2·3·4·5)", ["0", "1", "2", "3", "4", "5"], "#2962FF"),
  elliott("elliottcorrection", "Elliott correction wave (A·B·C)", ["0", "A", "B", "C"], "#F23645"),
  elliott("elliotttriangle", "Elliott triangle wave (A·B·C·D·E)", ["0", "A", "B", "C", "D", "E"], "#FF9800"),
  elliott("elliottdouble", "Elliott double combo wave (W·X·Y)", ["0", "W", "X", "Y"], "#4CAF50"),
  elliott("elliotttriple", "Elliott triple combo wave (W·X·Y·X·Z)", ["0", "W", "X", "Y", "X", "Z"], "#9C27B0"),
  cyclicLines,
  timeCycles,
  sineLine,
];
