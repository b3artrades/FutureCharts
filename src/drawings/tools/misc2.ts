/** Forecasting extras, brushes, arrows, shapes, text and notes, and icons. */
import { P, type Pt, distEllipse, distSeg, ellipse, fillPoly, fmtDuration, label, pt, rgba, stroke } from "../geom";
import type { Anchor, Drawing, ToolDef, View } from "../types";
import { drawingState } from "../state";
import { BLUE, GREEN, RED, col, flag, int, lineProps, sel, strokeLine, txt } from "./common";

const ORANGE = "#FF9800";
const PURPLE = "#9C27B0";
const FG = "#D1D4DC";

const color = (d: Drawing, def = BLUE) => P.str(d, "color", def);
const W = (d: Drawing, def = 2) => P.num(d, "width", def);
const pts = (v: View, d: Drawing) => d.points.map((a) => pt(v, a));
const hitPoly = (p: Pt[], x: number, y: number, closed = false) => {
  let best = Infinity;
  for (let k = 1; k < p.length; k++) best = Math.min(best, distSeg({ x, y }, p[k - 1], p[k]));
  if (closed && p.length > 2) best = Math.min(best, distSeg({ x, y }, p[p.length - 1], p[0]));
  return best;
};
const inPoly = (p: Pt[], x: number, y: number) => {
  let inside = false;
  for (let i = 0, j = p.length - 1; i < p.length; j = i++) {
    if (p[i].y > y !== p[j].y > y && x < ((p[j].x - p[i].x) * (y - p[i].y)) / (p[j].y - p[i].y) + p[i].x) inside = !inside;
  }
  return inside;
};
const fillProps = (c: string, op = 20) => [flag("fill", "Background", true), col("fillColor", "Background color", c), int("fillOpacity", "Background opacity (%)", op, 0, 100)];
const fillOf = (d: Drawing, c: string, op = 20) => (P.bool(d, "fill", true) ? rgba(P.str(d, "fillColor", c), P.num(d, "fillOpacity", op) / 100) : null);
const textProps = (def: string) => [{ id: "text", label: "Text", type: "textarea" as const, default: def }, col("textColor", "Text color", FG), int("size", "Font size", 13, 8, 48)];

/** Smooth path through points (quadratic midpoints). */
function smoothPath(ctx: CanvasRenderingContext2D, p: Pt[]): void {
  ctx.moveTo(p[0].x, p[0].y);
  for (let k = 1; k < p.length - 1; k++) {
    const m = { x: (p[k].x + p[k + 1].x) / 2, y: (p[k].y + p[k + 1].y) / 2 };
    ctx.quadraticCurveTo(p[k].x, p[k].y, m.x, m.y);
  }
  const last = p[p.length - 1];
  ctx.lineTo(last.x, last.y);
}

function arrowHead(v: View, from: Pt, to: Pt, c: string, size = 10, width = 2): void {
  const ang = Math.atan2(to.y - from.y, to.x - from.x);
  stroke(
    v,
    [
      { x: to.x - size * Math.cos(ang - 0.45), y: to.y - size * Math.sin(ang - 0.45) },
      to,
      { x: to.x - size * Math.cos(ang + 0.45), y: to.y - size * Math.sin(ang + 0.45) },
    ],
    c,
    width,
  );
}


// ============================================================ forecasting

const positionForecast: ToolDef = {
  id: "positionforecast",
  name: "Position forecast",
  group: "forecast",
  section: "Forecasting",
  icon: "M4 18l6-6 4 3 6-8M16 7h4v4",
  anchors: 2,
  props: [col("color", "Color", BLUE), col("success", "Success color", GREEN), col("failure", "Failure color", RED)],
  draw(v, d) {
    const [a, b] = d.points;
    const pa = pt(v, a);
    const pb = pt(v, b);
    const c = color(d);
    stroke(v, [pa, pb], c, 2, "Dashed");
    arrowHead(v, pa, pb, c);
    ellipse(v, pa.x, pa.y, 4, 4, c, 2, 0, Math.PI * 2, "#131722");
    // Outcome once the forecast window has data: did price reach the target before its time?
    const i0 = Math.round(v.index(a.t));
    const i1 = Math.round(v.index(b.t));
    const last = v.bars.length - 1;
    let status = "In progress";
    let sc = c;
    if (i1 > i0 && i0 < last) {
      let reached = false;
      for (let i = Math.max(0, i0 + 1); i <= Math.min(i1, last); i++) {
        if (b.p >= a.p ? v.bars.high[i] >= b.p : v.bars.low[i] <= b.p) {
          reached = true;
          break;
        }
      }
      if (reached) {
        status = "Success";
        sc = P.str(d, "success", GREEN);
      } else if (i1 <= last) {
        status = "Failure";
        sc = P.str(d, "failure", RED);
      }
    }
    const dp = b.p - a.p;
    const text = `${status}\n${dp >= 0 ? "+" : ""}${v.fmtPrice(dp)} (${((dp / a.p) * 100).toFixed(2)}%) ${Math.round(dp / v.spec.tickSize)} ticks\n${Math.round(v.index(b.t) - v.index(a.t))} bars, ${fmtDuration(b.t - a.t)}`;
    label(v, text, pb.x + 8, pb.y, { bg: sc, color: "#fff", size: 11 });
  },
  hit: (v, d, x, y) => distSeg({ x, y }, pt(v, d.points[0]), pt(v, d.points[1])),
};

const barsPattern: ToolDef = {
  id: "barspattern",
  name: "Bars pattern",
  group: "forecast",
  section: "Forecasting",
  icon: "M5 6v12M4 9h2v6H4zM10 4v14M9 7h2v8H9zM15 3v4M17 9v10M16 12h2v5h-2z",
  anchors: 3,
  props: [sel("mode", "Draw as", "Bars", ["Bars", "Candles", "Line"]), col("color", "Color", BLUE), int("opacity", "Opacity (%)", 60, 5, 100), flag("mirror", "Mirrored (reverse time)", false), flag("flip", "Flipped (invert price)", false)],
  preview(d, placed) {
    if (placed < 3 && d.points[2]) d.points[2] = { ...d.points[1] };
  },
  draw(v, d) {
    const [a, b, c] = d.points;
    const i0 = Math.max(0, Math.round(Math.min(v.index(a.t), v.index(b.t))));
    const i1 = Math.min(v.bars.length - 1, Math.round(Math.max(v.index(a.t), v.index(b.t))));
    const s = v.bars;
    // Source range marker.
    const x0 = v.x(s.time[i0]);
    const x1 = v.x(s.time[i1]);
    stroke(v, [{ x: x0, y: v.bottom - 6 }, { x: x1, y: v.bottom - 6 }], rgba(color(d), 0.6), 2);
    if (i1 <= i0) return;
    const start = Math.round(v.index(c.t));
    const base = s.open[i0];
    const shift = c.p - base;
    const flip = P.bool(d, "flip");
    const mirror = P.bool(d, "mirror");
    const tx = (p: number) => (flip ? base - (p - base) : p) + shift;
    const col = rgba(color(d), P.num(d, "opacity", 60) / 100);
    const n = i1 - i0;
    const mode = P.str(d, "mode", "Bars");
    const line: Pt[] = [];
    for (let k = 0; k <= n; k++) {
      const i = mirror ? i1 - k : i0 + k;
      const x = v.x(v.time(start + k));
      let o = tx(s.open[i]);
      let cl = tx(s.close[i]);
      if (mirror) [o, cl] = [cl, o];
      const hi = Math.max(tx(s.high[i]), tx(s.low[i]));
      const lo = Math.min(tx(s.high[i]), tx(s.low[i]));
      if (mode === "Line") {
        line.push({ x, y: v.y(cl) });
        continue;
      }
      stroke(v, [{ x, y: v.y(hi) }, { x, y: v.y(lo) }], col, 1);
      const w = Math.max(1, v.barSpacing * 0.35);
      if (mode === "Candles") fillPoly(v, [{ x: x - w, y: v.y(o) }, { x: x + w, y: v.y(o) }, { x: x + w, y: v.y(cl) }, { x: x - w, y: v.y(cl) }], col);
      else {
        stroke(v, [{ x: x - w, y: v.y(o) }, { x, y: v.y(o) }], col, 1);
        stroke(v, [{ x, y: v.y(cl) }, { x: x + w, y: v.y(cl) }], col, 1);
      }
    }
    if (line.length) stroke(v, line, col, 2);
  },
  hit(v, d, x, y) {
    const [a, b, c] = d.points;
    const n = Math.abs(Math.round(v.index(b.t)) - Math.round(v.index(a.t)));
    const xs = v.x(c.t);
    const xe = v.x(v.time(Math.round(v.index(c.t)) + n));
    return x >= Math.min(xs, xe) - 4 && x <= Math.max(xs, xe) + 4 && Math.abs(y - v.y(c.p)) < 120 ? 3 : Math.min(distSeg({ x, y }, pt(v, a), pt(v, b)));
  },
};

/** Deterministic noise so ghost candles don't change from frame to frame. */
const noise = (k: number) => {
  const s = Math.sin(k * 12.9898) * 43758.5453;
  return s - Math.floor(s);
};

const ghostFeed: ToolDef = {
  id: "ghostfeed",
  name: "Ghost feed",
  group: "forecast",
  section: "Forecasting",
  icon: "M4 18v-6M7 14v-6M10 12V6M13 9V4M16 11V7M19 8V3",
  anchors: 0,
  props: [col("up", "Up color", GREEN), col("down", "Down color", RED), int("opacity", "Opacity (%)", 50, 5, 100), int("wicks", "Wick size (% of body)", 60, 0, 300), int("barsPerLeg", "Bars per leg (0 = by distance)", 0, 0, 200)],
  draw(v, d) {
    const op = P.num(d, "opacity", 50) / 100;
    const wick = P.num(d, "wicks", 60) / 100;
    const fixed = P.num(d, "barsPerLeg", 0);
    let seed = 0;
    for (let k = 1; k < d.points.length; k++) {
      const a = d.points[k - 1];
      const b = d.points[k];
      const ia = Math.round(v.index(a.t));
      const ib = Math.round(v.index(b.t));
      const bars = Math.max(1, fixed || Math.abs(ib - ia));
      const step = (b.p - a.p) / bars;
      let prev = a.p;
      for (let j = 1; j <= bars; j++) {
        seed++;
        const target = a.p + step * j;
        const jitter = (noise(seed) - 0.5) * Math.abs(step) * 1.2;
        const close = j === bars ? b.p : target + jitter;
        const open = prev;
        const body = Math.abs(close - open) || Math.abs(step) * 0.3;
        const hi = Math.max(open, close) + body * wick * noise(seed + 0.3);
        const lo = Math.min(open, close) - body * wick * noise(seed + 0.7);
        const idx = ia + ((ib - ia) * j) / bars;
        const x = v.x(v.time(idx));
        const c = rgba(close >= open ? P.str(d, "up", GREEN) : P.str(d, "down", RED), op);
        stroke(v, [{ x, y: v.y(hi) }, { x, y: v.y(lo) }], c, 1);
        const w = Math.max(1, v.barSpacing * 0.35);
        fillPoly(v, [{ x: x - w, y: v.y(open) }, { x: x + w, y: v.y(open) }, { x: x + w, y: v.y(close) }, { x: x - w, y: v.y(close) }], c);
        prev = close;
      }
    }
  },
  hit: (v, d, x, y) => hitPoly(pts(v, d), x, y),
};

const sector: ToolDef = {
  id: "sector",
  name: "Sector",
  group: "forecast",
  section: "Forecasting",
  icon: "M4 20V6a14 14 0 0 1 14 14z",
  anchors: 3,
  props: [...lineProps(BLUE, 1), ...fillProps(BLUE, 15)],
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
  },
  draw(v, d) {
    const [c, a, b] = pts(v, d);
    const r = Math.hypot(a.x - c.x, a.y - c.y);
    const t1 = Math.atan2(a.y - c.y, a.x - c.x);
    const t2 = Math.atan2(b.y - c.y, b.x - c.x);
    const ctx = v.ctx;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(c.x, c.y);
    ctx.arc(c.x, c.y, r, t1, t2);
    ctx.closePath();
    const f = fillOf(d, BLUE, 15);
    if (f) {
      ctx.fillStyle = f;
      ctx.fill();
    }
    ctx.restore();
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(c.x, c.y);
    ctx.arc(c.x, c.y, r, t1, t2);
    ctx.closePath();
    ctx.strokeStyle = color(d);
    ctx.lineWidth = W(d, 1);
    ctx.stroke();
    ctx.restore();
  },
  hit(v, d, x, y) {
    const [c, a, b] = pts(v, d);
    const r = Math.hypot(a.x - c.x, a.y - c.y);
    return Math.min(distSeg({ x, y }, c, a), distSeg({ x, y }, c, { x: c.x + r * Math.cos(Math.atan2(b.y - c.y, b.x - c.x)), y: c.y + r * Math.sin(Math.atan2(b.y - c.y, b.x - c.x)) }), distEllipse({ x, y }, c.x, c.y, r, r));
  },
};

// ================================================================= brushes

function brush(id: string, name: string, icon: string, c: string, width: number, alpha: number): ToolDef {
  return {
    id,
    name,
    group: "shapes",
    section: "Brushes",
    icon,
    anchors: 1,
    freehand: true,
    props: [col("color", "Color", c), int("width", "Width", width, 1, 40), int("opacity", "Opacity (%)", Math.round(alpha * 100), 5, 100)],
    draw(v, d) {
      const p = pts(v, d);
      if (p.length < 2) return;
      const ctx = v.ctx;
      ctx.save();
      ctx.strokeStyle = rgba(color(d, c), P.num(d, "opacity", alpha * 100) / 100);
      ctx.lineWidth = W(d, width);
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.beginPath();
      smoothPath(ctx, p);
      ctx.stroke();
      ctx.restore();
    },
    hit: (v, d, x, y) => hitPoly(pts(v, d), x, y) - W(d, width) / 2,
    handles: (v, d) => {
      const p = pts(v, d);
      return p.length ? [{ ...p[0], id: -1 }, { ...p[p.length - 1], id: -2 }] : [];
    },
  };
}

// ================================================================== arrows

const arrowMarker: ToolDef = {
  id: "arrowmarker",
  name: "Arrow marker",
  group: "shapes",
  section: "Arrows",
  icon: "M4 20L14 10M10 6h8v8z",
  anchors: 2,
  props: [col("color", "Color", BLUE), txt("text", "Text", ""), col("textColor", "Text color", FG)],
  draw(v, d) {
    const [a, b] = pts(v, d);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    if (len < 2) return;
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    const head = Math.min(len * 0.45, 26);
    const wide = head * 0.5;
    const shaft = wide * 0.35;
    const at = (along: number, side: number): Pt => ({ x: a.x + along * Math.cos(ang) - side * Math.sin(ang), y: a.y + along * Math.sin(ang) + side * Math.cos(ang) });
    fillPoly(v, [at(0, -shaft * 0.4), at(len - head, -shaft), at(len - head, -wide), at(len, 0), at(len - head, wide), at(len - head, shaft), at(0, shaft * 0.4)], color(d));
    const t = P.str(d, "text");
    if (t) label(v, t, a.x, a.y + (b.y > a.y ? -8 : 8), { color: P.str(d, "textColor", FG), align: "center", baseline: b.y > a.y ? "bottom" : "top" });
  },
  hit: (v, d, x, y) => distSeg({ x, y }, pt(v, d.points[0]), pt(v, d.points[1])) - 4,
};

const arrowLine: ToolDef = {
  id: "arrow",
  name: "Arrow",
  group: "shapes",
  section: "Arrows",
  icon: "M4 20L19 5M12 5h7v7",
  anchors: 2,
  props: [...lineProps(BLUE, 2), txt("text", "Text", "")],
  draw(v, d) {
    const [a, b] = pts(v, d);
    strokeLine(v, d, [a, b]);
    arrowHead(v, a, b, color(d), 8 + W(d) * 2, W(d));
    const t = P.str(d, "text");
    if (t) label(v, t, (a.x + b.x) / 2, (a.y + b.y) / 2 - 8, { color: color(d), align: "center", baseline: "bottom" });
  },
  hit: (v, d, x, y) => distSeg({ x, y }, pt(v, d.points[0]), pt(v, d.points[1])),
};

function arrowMark(id: string, name: string, up: boolean): ToolDef {
  return {
    id,
    name,
    group: "shapes",
    section: "Arrows",
    icon: up ? "M12 4l7 8h-4v8H9v-8H5z" : "M12 20l7-8h-4V4H9v8H5z",
    anchors: 1,
    props: [col("color", "Color", up ? GREEN : RED), int("size", "Size", 14, 6, 60), txt("text", "Text", "")],
    draw(v, d) {
      const p = pt(v, d.points[0]);
      const s = P.num(d, "size", 14);
      const dir = up ? 1 : -1;
      // Tip at the anchor, body below (up arrow) or above (down arrow).
      const tip = p;
      fillPoly(
        v,
        [
          tip,
          { x: tip.x + s * 0.6, y: tip.y + dir * s * 0.7 },
          { x: tip.x + s * 0.22, y: tip.y + dir * s * 0.7 },
          { x: tip.x + s * 0.22, y: tip.y + dir * s * 1.5 },
          { x: tip.x - s * 0.22, y: tip.y + dir * s * 1.5 },
          { x: tip.x - s * 0.22, y: tip.y + dir * s * 0.7 },
          { x: tip.x - s * 0.6, y: tip.y + dir * s * 0.7 },
        ],
        color(d, up ? GREEN : RED),
      );
      const t = P.str(d, "text");
      if (t) label(v, t, tip.x, tip.y + dir * (s * 1.5 + 4), { color: color(d, up ? GREEN : RED), align: "center", baseline: up ? "top" : "bottom" });
    },
    hit(v, d, x, y) {
      const p = pt(v, d.points[0]);
      const s = P.num(d, "size", 14);
      const yy = up ? y - p.y : p.y - y;
      return Math.abs(x - p.x) <= s * 0.6 && yy >= -2 && yy <= s * 1.5 ? 0 : Infinity;
    },
  };
}

// ================================================================== shapes

const SHAPE_PROPS = [...lineProps(PURPLE, 1), ...fillProps(PURPLE, 20)];
const shapeFill = (d: Drawing) => fillOf(d, PURPLE, 20);

/** Rotated rectangle: first two points are one side, the third sets the width. */
function rotRect(v: View, d: Drawing): Pt[] {
  const [a, b, c] = pts(v, d);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len = Math.hypot(dx, dy) || 1;
  const nx = -dy / len;
  const ny = dx / len;
  const w = (c.x - b.x) * nx + (c.y - b.y) * ny;
  return [a, b, { x: b.x + nx * w, y: b.y + ny * w }, { x: a.x + nx * w, y: a.y + ny * w }];
}

const rotatedRect: ToolDef = {
  id: "rotatedrect",
  name: "Rotated rectangle",
  group: "shapes",
  section: "Shapes",
  icon: "M4 15L13 4l7 6-9 11z",
  anchors: 3,
  props: SHAPE_PROPS,
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
  },
  draw(v, d) {
    const q = rotRect(v, d);
    const f = shapeFill(d);
    if (f) fillPoly(v, q, f);
    strokeLine(v, d, [...q, q[0]], color(d, PURPLE));
  },
  hit(v, d, x, y) {
    const q = rotRect(v, d);
    return shapeFill(d) && inPoly(q, x, y) ? 0 : hitPoly(q, x, y, true);
  },
};

function polyTool(id: string, name: string, icon: string, closeOnFirst: boolean): ToolDef {
  return {
    id,
    name,
    group: "shapes",
    section: "Shapes",
    icon,
    anchors: 0,
    closeOnFirst,
    props: closeOnFirst ? SHAPE_PROPS : [...lineProps(BLUE, 2), flag("arrow", "Arrow at the end", true)],
    draw(v, d) {
      const p = pts(v, d);
      const closed = closeOnFirst && P.bool(d, "closed");
      if (closed) {
        const f = shapeFill(d);
        if (f) fillPoly(v, p, f);
      }
      strokeLine(v, d, closed ? [...p, p[0]] : p, color(d, closeOnFirst ? PURPLE : BLUE));
      if (!closeOnFirst && P.bool(d, "arrow", true) && p.length >= 2) arrowHead(v, p[p.length - 2], p[p.length - 1], color(d), 8 + W(d) * 2, W(d));
    },
    hit(v, d, x, y) {
      const p = pts(v, d);
      const closed = closeOnFirst && P.bool(d, "closed");
      if (closed && shapeFill(d) && inPoly(p, x, y)) return 0;
      return hitPoly(p, x, y, closed);
    },
  };
}

const circle: ToolDef = {
  id: "circle",
  name: "Circle",
  group: "shapes",
  section: "Shapes",
  icon: "M12 4a8 8 0 1 0 0 16a8 8 0 1 0 0-16",
  anchors: 2,
  props: SHAPE_PROPS,
  draw(v, d) {
    const [c, e] = pts(v, d);
    const r = Math.hypot(e.x - c.x, e.y - c.y);
    ellipse(v, c.x, c.y, r, r, color(d, PURPLE), W(d, 1), 0, Math.PI * 2, shapeFill(d) ?? undefined);
  },
  hit(v, d, x, y) {
    const [c, e] = pts(v, d);
    const r = Math.hypot(e.x - c.x, e.y - c.y);
    return shapeFill(d) && Math.hypot(x - c.x, y - c.y) <= r ? 0 : distEllipse({ x, y }, c.x, c.y, r, r);
  },
};

const ellipseTool: ToolDef = {
  id: "ellipse",
  name: "Ellipse",
  group: "shapes",
  section: "Shapes",
  icon: "M12 6c5 0 9 2.7 9 6s-4 6-9 6-9-2.7-9-6 4-6 9-6",
  anchors: 2,
  props: SHAPE_PROPS,
  draw(v, d) {
    const [a, b] = pts(v, d);
    ellipse(v, (a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, color(d, PURPLE), W(d, 1), 0, Math.PI * 2, shapeFill(d) ?? undefined);
  },
  hit(v, d, x, y) {
    const [a, b] = pts(v, d);
    const cx = (a.x + b.x) / 2;
    const cy = (a.y + b.y) / 2;
    const rx = Math.abs(b.x - a.x) / 2;
    const ry = Math.abs(b.y - a.y) / 2;
    if (shapeFill(d) && rx > 0 && ry > 0 && ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1) return 0;
    return distEllipse({ x, y }, cx, cy, rx, ry);
  },
};

const triangle: ToolDef = {
  id: "triangle",
  name: "Triangle",
  group: "shapes",
  section: "Shapes",
  icon: "M12 4l9 16H3z",
  anchors: 3,
  props: SHAPE_PROPS,
  draw(v, d) {
    const p = pts(v, d);
    const f = shapeFill(d);
    if (f) fillPoly(v, p, f);
    strokeLine(v, d, [...p, p[0]], color(d, PURPLE));
  },
  hit(v, d, x, y) {
    const p = pts(v, d);
    return shapeFill(d) && inPoly(p, x, y) ? 0 : hitPoly(p, x, y, true);
  },
};

/** Quadratic curve from a to b passing through m (its control point is derived). */
function quadThrough(a: Pt, m: Pt, b: Pt, n = 40): Pt[] {
  const c = { x: 2 * m.x - (a.x + b.x) / 2, y: 2 * m.y - (a.y + b.y) / 2 };
  return Array.from({ length: n + 1 }, (_, k) => {
    const t = k / n;
    const u = 1 - t;
    return { x: u * u * a.x + 2 * u * t * c.x + t * t * b.x, y: u * u * a.y + 2 * u * t * c.y + t * t * b.y };
  });
}

const arc: ToolDef = {
  id: "arc",
  name: "Arc",
  group: "shapes",
  section: "Shapes",
  icon: "M4 18C6 6 18 6 20 18M4 18h16",
  anchors: 3,
  props: SHAPE_PROPS,
  preview(d, placed) {
    if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
  },
  draw(v, d) {
    const [a, b, m] = pts(v, d);
    const curve = quadThrough(a, m, b);
    const f = shapeFill(d);
    if (f) fillPoly(v, curve, f);
    strokeLine(v, d, curve, color(d, PURPLE));
  },
  hit(v, d, x, y) {
    const [a, b, m] = pts(v, d);
    const curve = quadThrough(a, m, b);
    return shapeFill(d) && inPoly(curve, x, y) ? 0 : hitPoly(curve, x, y, true);
  },
};

/** Curve: two clicks, then drag the middle handle to bend it. */
const curve: ToolDef = {
  id: "curve",
  name: "Curve",
  group: "shapes",
  section: "Shapes",
  icon: "M4 18C8 4 16 4 20 18",
  anchors: 2,
  props: [...lineProps(BLUE, 2)],
  preview(d, placed, v) {
    if (placed >= 2 && d.points.length === 2) {
      const [a, b] = d.points;
      const span = Math.abs(v.p(v.top) - v.p(v.bottom)) * 0.08;
      d.points.push({ t: v.time((v.index(a.t) + v.index(b.t)) / 2), p: (a.p + b.p) / 2 + span });
    }
  },
  draw(v, d) {
    const p = pts(v, d);
    strokeLine(v, d, p.length === 3 ? quadThrough(p[0], p[2], p[1]) : p);
  },
  hit(v, d, x, y) {
    const p = pts(v, d);
    return hitPoly(p.length === 3 ? quadThrough(p[0], p[2], p[1]) : p, x, y);
  },
};

/** Double curve: an S shape with two bend handles. */
function sCurve(p: Pt[]): Pt[] {
  if (p.length < 4) return p;
  const [a, b, c1, c2] = p;
  const out: Pt[] = [];
  for (let k = 0; k <= 60; k++) {
    const t = k / 60;
    const u = 1 - t;
    out.push({
      x: u * u * u * a.x + 3 * u * u * t * c1.x + 3 * u * t * t * c2.x + t * t * t * b.x,
      y: u * u * u * a.y + 3 * u * u * t * c1.y + 3 * u * t * t * c2.y + t * t * t * b.y,
    });
  }
  return out;
}

const doubleCurve: ToolDef = {
  id: "doublecurve",
  name: "Double curve",
  group: "shapes",
  section: "Shapes",
  icon: "M3 18C7 2 11 12 12 12s5 10 9-6",
  anchors: 2,
  props: [...lineProps(BLUE, 2)],
  preview(d, placed, v) {
    if (placed >= 2 && d.points.length === 2) {
      const [a, b] = d.points;
      const ia = v.index(a.t);
      const ib = v.index(b.t);
      const span = Math.abs(v.p(v.top) - v.p(v.bottom)) * 0.12;
      d.points.push({ t: v.time(ia + (ib - ia) / 3), p: a.p + (b.p - a.p) / 3 + span }, { t: v.time(ia + ((ib - ia) * 2) / 3), p: a.p + ((b.p - a.p) * 2) / 3 - span });
    }
  },
  draw: (v, d) => strokeLine(v, d, sCurve(pts(v, d))),
  hit: (v, d, x, y) => hitPoly(sCurve(pts(v, d)), x, y),
};

// ========================================================== text and notes

const TXT = "Text and notes";

/** A text box; returns its rectangle. */
function box(v: View, d: Drawing, text: string, x: number, y: number, bg: string, align: CanvasTextAlign = "left", baseline: CanvasTextBaseline = "bottom") {
  return label(v, text, x, y, { bg, color: P.str(d, "textColor", FG), size: P.num(d, "size", 13), align, baseline, pad: 8 });
}

function boxRect(v: View, d: Drawing, text: string, x: number, y: number, align: CanvasTextAlign = "left", baseline: CanvasTextBaseline = "bottom") {
  const size = P.num(d, "size", 13);
  const ctx = v.ctx;
  ctx.save();
  ctx.font = `${size}px ${v.font}`;
  const lines = text.split("\n");
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 16;
  ctx.restore();
  const h = lines.length * (size + 4) + 8;
  const bx = align === "center" ? x - w / 2 : align === "right" ? x - w : x;
  const by = baseline === "middle" ? y - h / 2 : baseline === "bottom" ? y - h : y;
  return { x: bx, y: by, w, h };
}
const inRect = (r: { x: number; y: number; w: number; h: number }, x: number, y: number) => x >= r.x - 2 && x <= r.x + r.w + 2 && y >= r.y - 2 && y <= r.y + r.h + 2;

/** Marker icon plus a text bubble shown when hovered or selected (note, pin). */
function markerNote(id: string, name: string, icon: string, drawMarker: (v: View, p: Pt, c: string) => void, defText: string): ToolDef {
  return {
    id,
    name,
    group: "text",
    section: TXT,
    icon,
    anchors: 1,
    editOnCreate: true,
    props: [col("color", "Marker color", ORANGE), ...textProps(defText), col("bgColor", "Bubble color", "#2A2E39"), flag("always", "Always show text", false)],
    draw(v, d, s) {
      const p = pt(v, d.points[0]);
      drawMarker(v, p, color(d, ORANGE));
      if (s.hovered || s.selected || s.creating || P.bool(d, "always")) box(v, d, P.str(d, "text", defText), p.x + 12, p.y - 14, P.str(d, "bgColor", "#2A2E39"));
    },
    hit(v, d, x, y) {
      const p = pt(v, d.points[0]);
      return Math.hypot(x - p.x, y - (p.y - 10)) <= 12 ? 0 : Infinity;
    },
  };
}

const note = markerNote(
  "note",
  "Note",
  "M5 4h14v11l-5 5H5zM14 20v-5h5",
  (v, p, c) => {
    fillPoly(v, [{ x: p.x - 8, y: p.y - 20 }, { x: p.x + 8, y: p.y - 20 }, { x: p.x + 8, y: p.y - 8 }, { x: p.x + 4, y: p.y - 4 }, { x: p.x - 8, y: p.y - 4 }], c);
    stroke(v, [{ x: p.x - 4, y: p.y - 15 }, { x: p.x + 4, y: p.y - 15 }], "#fff", 1);
    stroke(v, [{ x: p.x - 4, y: p.y - 11 }, { x: p.x + 2, y: p.y - 11 }], "#fff", 1);
  },
  "Note",
);

const pin = markerNote(
  "pin",
  "Pin",
  "M12 21s-6-6.5-6-11a6 6 0 0 1 12 0c0 4.5-6 11-6 11zM12 8a2 2 0 1 0 0 4 2 2 0 0 0 0-4",
  (v, p, c) => {
    const ctx = v.ctx;
    ctx.save();
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(p.x, p.y - 16, 7, Math.PI * 0.85, Math.PI * 2.15);
    ctx.lineTo(p.x, p.y);
    ctx.closePath();
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.beginPath();
    ctx.arc(p.x, p.y - 16, 2.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  },
  "Pin",
);

const priceNote: ToolDef = {
  id: "pricenote",
  name: "Price note",
  group: "text",
  section: TXT,
  icon: "M4 18l6-6M10 6h10v6H10z",
  anchors: 2,
  props: [col("color", "Color", BLUE), txt("text", "Text (optional)", ""), col("textColor", "Text color", "#fff"), int("size", "Font size", 12, 8, 48)],
  draw(v, d) {
    const [a, b] = pts(v, d);
    const c = color(d);
    stroke(v, [a, b], c, 1);
    ellipse(v, a.x, a.y, 3, 3, c, 1, 0, Math.PI * 2, c);
    const t = P.str(d, "text");
    label(v, `${v.fmtPrice(d.points[0].p)}${t ? `  ${t}` : ""}`, b.x, b.y, { bg: c, color: P.str(d, "textColor", "#fff"), size: P.num(d, "size", 12), align: b.x >= a.x ? "left" : "right", pad: 6 });
  },
  hit(v, d, x, y) {
    const [a, b] = pts(v, d);
    return Math.min(distSeg({ x, y }, a, b), inRect(boxRect(v, d, v.fmtPrice(d.points[0].p) + P.str(d, "text"), b.x, b.y, b.x >= a.x ? "left" : "right", "middle"), x, y) ? 0 : Infinity);
  },
};

const tableTool: ToolDef = {
  id: "table",
  name: "Table",
  group: "text",
  section: TXT,
  icon: "M3 5h18v14H3zM3 10h18M3 14.5h18M9 5v14M15 5v14",
  anchors: 1,
  editOnCreate: true,
  props: [
    { id: "cells", label: "Cells: one row per line, columns separated by |", type: "textarea", default: "Level | Price\nPDH | \nPDL | " },
    flag("header", "First row is a header", true),
    col("textColor", "Text color", FG),
    col("bgColor", "Background", "#1E222D"),
    col("headerColor", "Header background", "#2962FF"),
    col("borderColor", "Border", "#434651"),
    int("size", "Font size", 12, 8, 32),
  ],
  draw(v, d) {
    const geo = tableGeometry(v, d);
    const ctx = v.ctx;
    const p = pt(v, d.points[0]);
    ctx.save();
    ctx.font = `${P.num(d, "size", 12)}px ${v.font}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    geo.rows.forEach((row, r) => {
      const y = p.y + r * geo.rh;
      ctx.fillStyle = r === 0 && P.bool(d, "header", true) ? P.str(d, "headerColor", BLUE) : P.str(d, "bgColor", "#1E222D");
      ctx.fillRect(p.x, y, geo.w, geo.rh);
      let x = p.x;
      row.forEach((cell, k) => {
        ctx.fillStyle = P.str(d, "textColor", FG);
        ctx.fillText(cell, x + 6, y + geo.rh / 2);
        x += geo.cw[k];
      });
    });
    ctx.strokeStyle = P.str(d, "borderColor", "#434651");
    ctx.lineWidth = 1;
    ctx.strokeRect(p.x, p.y, geo.w, geo.h);
    for (let r = 1; r < geo.rows.length; r++) {
      ctx.beginPath();
      ctx.moveTo(p.x, p.y + r * geo.rh);
      ctx.lineTo(p.x + geo.w, p.y + r * geo.rh);
      ctx.stroke();
    }
    let x = p.x;
    for (let k = 0; k < geo.cw.length - 1; k++) {
      x += geo.cw[k];
      ctx.beginPath();
      ctx.moveTo(x, p.y);
      ctx.lineTo(x, p.y + geo.h);
      ctx.stroke();
    }
    ctx.restore();
  },
  hit(v, d, x, y) {
    const geo = tableGeometry(v, d);
    const p = pt(v, d.points[0]);
    return inRect({ x: p.x, y: p.y, w: geo.w, h: geo.h }, x, y) ? 0 : Infinity;
  },
};

function tableGeometry(v: View, d: Drawing) {
  const rows = P.str(d, "cells", "")
    .split("\n")
    .map((l) => l.split("|").map((c) => c.trim()));
  const cols = Math.max(1, ...rows.map((r) => r.length));
  const size = P.num(d, "size", 12);
  const ctx = v.ctx;
  ctx.save();
  ctx.font = `${size}px ${v.font}`;
  const cw = Array.from({ length: cols }, (_, k) => Math.max(40, ...rows.map((r) => ctx.measureText(r[k] ?? "").width + 12)));
  ctx.restore();
  const rh = size + 10;
  return { rows, cw, rh, w: cw.reduce((a, b) => a + b, 0), h: rows.length * rh };
}

const callout: ToolDef = {
  id: "callout",
  name: "Callout",
  group: "text",
  section: TXT,
  icon: "M4 4h16v10H10l-6 6V14z",
  anchors: 2,
  editOnCreate: true,
  props: [...textProps("Callout"), col("bgColor", "Background", BLUE)],
  draw(v, d) {
    const [a, b] = pts(v, d);
    const text = P.str(d, "text", "Callout");
    const r = boxRect(v, d, text, b.x, b.y, "center", "middle");
    const bg = P.str(d, "bgColor", BLUE);
    // Pointer from the box to the anchor.
    const cx = Math.max(r.x + 8, Math.min(r.x + r.w - 8, a.x));
    const edgeY = a.y < r.y ? r.y : r.y + r.h;
    fillPoly(v, [{ x: cx - 7, y: edgeY }, a, { x: cx + 7, y: edgeY }], bg);
    box(v, d, text, b.x, b.y, bg, "center", "middle");
  },
  hit(v, d, x, y) {
    const [a, b] = pts(v, d);
    return inRect(boxRect(v, d, P.str(d, "text", "Callout"), b.x, b.y, "center", "middle"), x, y) ? 0 : distSeg({ x, y }, a, b);
  },
};

const comment: ToolDef = {
  id: "comment",
  name: "Comment",
  group: "text",
  section: TXT,
  icon: "M4 5h16v11H9l-5 4z",
  anchors: 1,
  editOnCreate: true,
  props: [...textProps("Comment"), col("bgColor", "Background", "#2A2E39")],
  draw(v, d) {
    const p = pt(v, d.points[0]);
    const text = P.str(d, "text", "Comment");
    const r = boxRect(v, d, text, p.x, p.y - 10, "left", "bottom");
    const bg = P.str(d, "bgColor", "#2A2E39");
    fillPoly(v, [p, { x: p.x + 4, y: r.y + r.h }, { x: p.x + 16, y: r.y + r.h }], bg);
    box(v, d, text, p.x, p.y - 10, bg);
  },
  hit(v, d, x, y) {
    const p = pt(v, d.points[0]);
    return inRect(boxRect(v, d, P.str(d, "text", "Comment"), p.x, p.y - 10), x, y) ? 0 : Math.hypot(x - p.x, y - p.y) <= 6 ? 0 : Infinity;
  },
};

const priceLabel: ToolDef = {
  id: "pricelabel",
  name: "Price label",
  group: "text",
  section: TXT,
  icon: "M4 6h16v9h-6l-2 3-2-3H4z",
  anchors: 1,
  props: [col("color", "Color", BLUE), col("textColor", "Text color", "#fff"), int("size", "Font size", 12, 8, 32)],
  draw(v, d) {
    const p = pt(v, d.points[0]);
    const text = v.fmtPrice(d.points[0].p);
    const r = boxRect(v, d, text, p.x, p.y - 8, "center", "bottom");
    fillPoly(v, [p, { x: p.x - 6, y: r.y + r.h }, { x: p.x + 6, y: r.y + r.h }], color(d));
    label(v, text, p.x, p.y - 8, { bg: color(d), color: P.str(d, "textColor", "#fff"), size: P.num(d, "size", 12), align: "center", baseline: "bottom", pad: 8 });
  },
  hit(v, d, x, y) {
    const p = pt(v, d.points[0]);
    return inRect(boxRect(v, d, v.fmtPrice(d.points[0].p), p.x, p.y - 8, "center", "bottom"), x, y) ? 0 : Infinity;
  },
  axisPrices: (d) => [d.points[0].p],
};

/** Signpost: a label on a pole that stands on the bar's high (or hangs from its low). */
const signpost: ToolDef = {
  id: "signpost",
  name: "Signpost",
  group: "text",
  section: TXT,
  icon: "M12 22V8M6 3h12l2 3-2 3H6z",
  anchors: 1,
  editOnCreate: true,
  props: [...textProps("Signpost"), col("color", "Color", BLUE)],
  draw(v, d) {
    const a = d.points[0];
    const i = Math.max(0, Math.min(v.bars.length - 1, Math.round(v.index(a.t))));
    const x = v.x(a.t);
    const above = a.p >= (v.bars.high[i] + v.bars.low[i]) / 2;
    const base = v.y(above ? v.bars.high[i] : v.bars.low[i]);
    const y = v.y(a.p);
    stroke(v, [{ x, y: base }, { x, y }], color(d), 1);
    ellipse(v, x, base, 3, 3, color(d), 1, 0, Math.PI * 2, color(d));
    label(v, P.str(d, "text", "Signpost"), x, y, { bg: color(d), color: P.str(d, "textColor", "#fff"), size: P.num(d, "size", 13), align: "center", baseline: above ? "bottom" : "top", pad: 8 });
  },
  hit(v, d, x, y) {
    const a = d.points[0];
    const i = Math.max(0, Math.min(v.bars.length - 1, Math.round(v.index(a.t))));
    const above = a.p >= (v.bars.high[i] + v.bars.low[i]) / 2;
    const px = v.x(a.t);
    const r = boxRect(v, d, P.str(d, "text", "Signpost"), px, v.y(a.p), "center", above ? "bottom" : "top");
    return inRect(r, x, y) ? 0 : distSeg({ x, y }, { x: px, y: v.y(a.p) }, { x: px, y: v.y(above ? v.bars.high[i] : v.bars.low[i]) });
  },
};

const flagMark: ToolDef = {
  id: "flagmark",
  name: "Flag mark",
  group: "text",
  section: TXT,
  icon: "M5 21V4M5 4h12l-3 4 3 4H5",
  anchors: 1,
  props: [col("color", "Color", RED), int("size", "Size", 16, 8, 60)],
  draw(v, d) {
    const p = pt(v, d.points[0]);
    const s = P.num(d, "size", 16);
    stroke(v, [p, { x: p.x, y: p.y - s * 1.4 }], color(d, RED), 2);
    fillPoly(v, [{ x: p.x, y: p.y - s * 1.4 }, { x: p.x + s, y: p.y - s * 1.4 }, { x: p.x + s * 0.7, y: p.y - s * 1.05 }, { x: p.x + s, y: p.y - s * 0.7 }, { x: p.x, y: p.y - s * 0.7 }], color(d, RED));
  },
  hit(v, d, x, y) {
    const p = pt(v, d.points[0]);
    const s = P.num(d, "size", 16);
    return x >= p.x - 3 && x <= p.x + s && y >= p.y - s * 1.4 && y <= p.y + 2 ? 0 : Infinity;
  },
};

// ================================================================== icons

const icon: ToolDef = {
  id: "icon",
  name: "Icon",
  group: "icons",
  section: "Icons",
  icon: "M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.5-7 10-7 10z",
  anchors: 1,
  props: [txt("glyph", "Icon", "★"), col("color", "Color (symbols only)", "#2962FF"), int("size", "Size", 28, 10, 120)],
  initProps(props) {
    // The icon picked in the toolbar's icon panel.
    props.glyph = drawingState.icon;
  },
  draw(v, d) {
    const p = pt(v, d.points[0]);
    const s = P.num(d, "size", 28);
    const ctx = v.ctx;
    ctx.save();
    ctx.font = `${s}px "Segoe UI Symbol", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", ${v.font}`;
    ctx.fillStyle = color(d, "#2962FF");
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(P.str(d, "glyph", "★"), p.x, p.y);
    ctx.restore();
  },
  hit(v, d, x, y) {
    const p = pt(v, d.points[0]);
    return Math.abs(x - p.x) <= P.num(d, "size", 28) * 0.6 && Math.abs(y - p.y) <= P.num(d, "size", 28) * 0.6 ? 0 : Infinity;
  },
};

export const MISC2: ToolDef[] = [
  positionForecast,
  barsPattern,
  ghostFeed,
  sector,
  brush("brush", "Brush", "M4 20c2 0 3-1 3-3 0-1.7 1.3-3 3-3l9-9-3-3-9 9", "#2962FF", 2, 1),
  brush("highlighter", "Highlighter", "M5 19l4-1 10-10-3-3L6 15zM14 6l3 3M4 21h7", "#FFEB3B", 14, 0.35),
  arrowMarker,
  arrowLine,
  arrowMark("arrowup", "Arrow mark up", true),
  arrowMark("arrowdown", "Arrow mark down", false),
  rotatedRect,
  polyTool("path", "Path", "M3 18l5-9 5 6 7-11M17 4h3v3", false),
  circle,
  ellipseTool,
  polyTool("polyline", "Polyline", "M4 18L8 6l6 4 6-4-2 12z", true),
  triangle,
  arc,
  curve,
  doubleCurve,
  note,
  priceNote,
  pin,
  tableTool,
  callout,
  comment,
  priceLabel,
  signpost,
  flagMark,
  icon,
];

export type { Anchor };
