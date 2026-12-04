/** Shared settings definitions and helpers for drawing tools. */
import type { InputDef } from "../../indicators/types";
import { P, type Pt, distSeg, extend, pt, stroke } from "../geom";
import type { Anchor, Drawing, View } from "../types";

export const col = (id: string, label: string, def: string): InputDef => ({ id, label, type: "color", default: def });
export const int = (id: string, label: string, def: number, min = 1, max = 100): InputDef => ({ id, label, type: "int", default: def, min, max });
export const flt = (id: string, label: string, def: number, step = 0.1): InputDef => ({ id, label, type: "float", default: def, step });
export const flag = (id: string, label: string, def: boolean): InputDef => ({ id, label, type: "bool", default: def });
export const sel = (id: string, label: string, def: string, options: string[]): InputDef => ({ id, label, type: "select", default: def, options });
export const txt = (id: string, label: string, def: string): InputDef => ({ id, label, type: "text", default: def });

export const BLUE = "#2962FF";
export const GRAY = "#787B86";
export const GREEN = "#089981";
export const RED = "#F23645";

/** color / width / style — the ids the floating style bar edits. */
export const lineProps = (color = BLUE, width = 2): InputDef[] => [
  col("color", "Line color", color),
  int("width", "Line width", width, 1, 4),
  sel("style", "Line style", "Solid", ["Solid", "Dashed", "Dotted"]),
];
export const extendProps = (left: boolean, right: boolean): InputDef[] => [flag("extendLeft", "Extend left", left), flag("extendRight", "Extend right", right)];
export const fillProps = (color: string, opacity = 15): InputDef[] => [flag("fill", "Background", true), col("fillColor", "Background color", color), int("fillOpacity", "Background opacity (%)", opacity, 0, 100)];

export const lineColor = (d: Drawing) => P.str(d, "color", BLUE);
export const lineWidth = (d: Drawing) => P.num(d, "width", 1);
export const strokeLine = (v: View, d: Drawing, pts: Pt[], color = lineColor(d), width = lineWidth(d)) => stroke(v, pts, color, width, d.props.style);

/** Price on the line through anchors a, b at time t (linear in bar index). */
export function priceOnLine(v: View, a: Anchor, b: Anchor, t: number): number {
  const ia = v.index(a.t);
  const ib = v.index(b.t);
  if (Math.abs(ib - ia) < 1e-9) return a.p;
  return a.p + ((b.p - a.p) * (v.index(t) - ia)) / (ib - ia);
}

/** The segment a-b in pixels, extended per the drawing's extend flags. */
export function segment(v: View, d: Drawing, a: Anchor, b: Anchor): [Pt, Pt] {
  return extend(v, pt(v, a), pt(v, b), P.bool(d, "extendLeft"), P.bool(d, "extendRight"));
}

export const hitSeg = (x: number, y: number, s: [Pt, Pt]) => distSeg({ x, y }, s[0], s[1]);

/** Moves an anchor in time by whole bars. */
export function shiftAnchor(v: View, a: Anchor, bars: number, dp: number): Anchor {
  return { t: v.time(Math.round(v.index(a.t)) + bars), p: a.p + dp };
}
