/** Geometry and drawing helpers shared by the tools. */
import type { Anchor, Drawing, View } from "./types";

export interface Pt {
  x: number;
  y: number;
}

export const pt = (v: View, a: Anchor): Pt => ({ x: v.x(a.t), y: v.y(a.p) });

/** Distance from p to segment ab. */
export function distSeg(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

/** Extends segment ab to the view's left / right edges as asked (vertical lines extend up / down). */
export function extend(v: View, a: Pt, b: Pt, left: boolean, right: boolean): [Pt, Pt] {
  const dx = b.x - a.x;
  if (Math.abs(dx) < 1e-9) {
    if (!left && !right) return [a, b];
    const up = b.y < a.y;
    return [left ? { x: a.x, y: up ? v.bottom : v.top } : a, right ? { x: b.x, y: up ? v.top : v.bottom } : b];
  }
  const k = (b.y - a.y) / dx;
  const toward = (p: Pt, x: number): Pt => ({ x, y: p.y + k * (x - p.x) });
  const big = 1e5;
  let p1 = a;
  let p2 = b;
  if (left) p1 = toward(a, dx > 0 ? v.left - big : v.right + big);
  if (right) p2 = toward(b, dx > 0 ? v.right + big : v.left - big);
  return [clipPoint(p1, p2), clipPoint(p2, p1)];
}

/** Pulls far-away points in so canvas math stays precise. */
function clipPoint(p: Pt, other: Pt): Pt {
  const LIM = 1e5;
  if (Math.abs(p.x) < LIM && Math.abs(p.y) < LIM) return p;
  const s = Math.min(1, LIM / Math.max(Math.abs(p.x - other.x), Math.abs(p.y - other.y), 1));
  return { x: other.x + (p.x - other.x) * s, y: other.y + (p.y - other.y) * s };
}

export function lineStyleDash(style: unknown, w: number): number[] {
  if (style === "Dashed") return [6 + w * 2, 4 + w];
  if (style === "Dotted") return [w, 3 + w];
  return [];
}

/** Strokes a polyline in the drawing's line style. */
export function stroke(v: View, pts: Pt[], color: string, width: number, style?: unknown): void {
  const ctx = v.ctx;
  ctx.save();
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.setLineDash(lineStyleDash(style, width));
  ctx.lineJoin = "round";
  ctx.lineCap = "butt";
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.stroke();
  ctx.restore();
}

export function fillPoly(v: View, pts: Pt[], color: string): void {
  const ctx = v.ctx;
  ctx.fillStyle = color;
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
  ctx.fill();
}

/** rgba() from #rrggbb (or passes other formats through). */
export function rgba(hex: string, a: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${n >> 16}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}

export interface LabelOpts {
  color?: string;
  bg?: string;
  align?: CanvasTextAlign;
  baseline?: CanvasTextBaseline;
  size?: number;
  bold?: boolean;
  pad?: number;
}

/** Text with an optional background box; supports "\n". Returns the box. */
export function label(v: View, text: string, x: number, y: number, o: LabelOpts = {}): { x: number; y: number; w: number; h: number } {
  const ctx = v.ctx;
  const size = o.size ?? 12;
  ctx.save();
  ctx.font = `${o.bold ? "600 " : ""}${size}px ${v.font}`;
  const lines = text.split("\n");
  const lh = size + 4;
  const pad = o.pad ?? (o.bg ? 6 : 0);
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + pad * 2;
  const h = lines.length * lh + (o.bg ? pad : 0);
  const align = o.align ?? "left";
  const baseline = o.baseline ?? "middle";
  const bx = align === "center" ? x - w / 2 : align === "right" ? x - w : x;
  const by = baseline === "middle" ? y - h / 2 : baseline === "bottom" ? y - h : y;
  if (o.bg) {
    ctx.fillStyle = o.bg;
    ctx.beginPath();
    ctx.roundRect(bx, by, w, h, 3);
    ctx.fill();
  }
  ctx.fillStyle = o.color ?? "#D1D4DC";
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  lines.forEach((l, k) => ctx.fillText(l, bx + pad, by + (o.bg ? pad / 2 : 0) + lh * k + lh / 2));
  ctx.restore();
  return { x: bx, y: by, w, h };
}

/** Typed prop getters with defaults. */
export const P = {
  str: (d: Drawing, k: string, def = "") => (d.props[k] === undefined ? def : String(d.props[k])),
  num: (d: Drawing, k: string, def = 0) => (d.props[k] === undefined ? def : Number(d.props[k])),
  bool: (d: Drawing, k: string, def = false) => (d.props[k] === undefined ? def : Boolean(d.props[k])),
};

/** Price change text: "+12.50 (0.06%) 50 ticks". */
export function priceDelta(v: View, from: number, to: number): string {
  const d = to - from;
  const pct = from ? (d / from) * 100 : 0;
  const ticks = Math.round(d / v.spec.tickSize);
  return `${d >= 0 ? "+" : ""}${v.fmtPrice(d)} (${pct >= 0 ? "+" : ""}${pct.toFixed(2)}%) ${ticks >= 0 ? "+" : ""}${ticks} ticks`;
}

export function fmtDuration(sec: number): string {
  const s = Math.abs(Math.round(sec));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const parts: string[] = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  if (ss && !d && !h) parts.push(`${ss}s`);
  return parts.join(" ") || "0s";
}

/** Ellipse (or circle) outline / arc in pixels. */
export function ellipse(v: View, cx: number, cy: number, rx: number, ry: number, color: string, width = 1, from = 0, to = Math.PI * 2, fill?: string): void {
  if (!(rx > 0) || !(ry > 0)) return;
  const ctx = v.ctx;
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(cx, cy, rx, ry, 0, from, to);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.stroke();
  ctx.restore();
}

/** Distance from p to an axis-aligned ellipse outline (approximate, fine for hit tests). */
export function distEllipse(p: Pt, cx: number, cy: number, rx: number, ry: number): number {
  if (!(rx > 0) || !(ry > 0)) return Infinity;
  const dx = p.x - cx;
  const dy = p.y - cy;
  const k = Math.hypot(dx / rx, dy / ry);
  if (k === 0) return Math.min(rx, ry);
  return Math.abs(Math.hypot(dx, dy) * (1 - 1 / k));
}

/** A ray from a through b, as a far point (for drawing / hit tests). */
export function ray(v: View, a: Pt, b: Pt): [Pt, Pt] {
  return extend(v, a, b, false, true);
}

/** Points above / below their neighbours get labels above / below. */
export function peakSide(pts: Pt[], i: number): "above" | "below" {
  const prev = pts[i - 1];
  const next = pts[i + 1];
  const ref = prev && next ? (prev.y + next.y) / 2 : (prev ?? next)?.y ?? pts[i].y;
  return pts[i].y <= ref ? "above" : "below";
}
