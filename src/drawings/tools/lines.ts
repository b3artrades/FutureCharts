/** Lines: trend line family, horizontal / vertical lines, crossline. */
import { P, fmtDuration, label, priceDelta, pt, rgba, stroke } from "../geom";
import type { ToolDef } from "../types";
import { BLUE, extendProps, flag, hitSeg, lineColor, lineProps, segment, strokeLine, txt } from "./common";

const SECTION = "Lines";
const GROUP = "lines";

function trendTool(id: string, name: string, icon: string, extL: boolean, extR: boolean, hotkey?: string, extra?: Partial<ToolDef>): ToolDef {
  return {
    id,
    name,
    group: GROUP,
    section: SECTION,
    icon,
    hotkey,
    anchors: 2,
    props: [...lineProps(), ...extendProps(extL, extR)],
    draw(v, d) {
      strokeLine(v, d, segment(v, d, d.points[0], d.points[1]));
    },
    hit: (v, d, x, y) => hitSeg(x, y, segment(v, d, d.points[0], d.points[1])),
    ...extra,
  };
}

const ICON = {
  trend: "M4 20L20 4M4 20h.01M20 4h.01",
  ray: "M5 19L21 3M5 19h.01",
  info: "M4 20L18 6M14 14h6v5h-6z",
  extended: "M2 22L22 2M8 16h.01M16 8h.01",
  angle: "M4 19L19 5M4 19h15M11 19a7 7 0 0 0-2-5",
  hline: "M2 12h20M12 12h.01",
  hray: "M6 12h16M6 12h.01",
  vline: "M12 2v20M12 12h.01",
  cross: "M2 12h20M12 2v20",
};

export const LINES: ToolDef[] = [
  trendTool("trendline", "Trendline", ICON.trend, false, false, "Alt+T"),
  trendTool("ray", "Ray", ICON.ray, false, true),
  trendTool("infoline", "Info line", ICON.info, false, false, undefined, {
    draw(v, d) {
      const [a, b] = d.points;
      strokeLine(v, d, segment(v, d, a, b));
      const bars = Math.round(v.index(b.t) - v.index(a.t));
      const pa = pt(v, a);
      const pb = pt(v, b);
      const angle = (Math.atan2(-(pb.y - pa.y), pb.x - pa.x) * 180) / Math.PI;
      const text = `${priceDelta(v, a.p, b.p)}\n${bars} bars, ${fmtDuration(b.t - a.t)}\n${angle.toFixed(1)}°`;
      label(v, text, pb.x + 8, pb.y, { bg: rgba("#131722", 0.85), color: "#D1D4DC", size: 11 });
    },
  }),
  trendTool("extended", "Extended line", ICON.extended, true, true),
  trendTool("trendangle", "Trend angle", ICON.angle, false, false, undefined, {
    draw(v, d) {
      const [a, b] = d.points;
      strokeLine(v, d, segment(v, d, a, b));
      const pa = pt(v, a);
      const pb = pt(v, b);
      const len = Math.max(30, Math.min(80, Math.hypot(pb.x - pa.x, pb.y - pa.y) * 0.5));
      const dir = pb.x >= pa.x ? 1 : -1;
      stroke(v, [pa, { x: pa.x + dir * len, y: pa.y }], lineColor(d), 1, "Dashed");
      const ang = Math.atan2(pb.y - pa.y, pb.x - pa.x);
      const ctx = v.ctx;
      ctx.save();
      ctx.strokeStyle = lineColor(d);
      ctx.lineWidth = 1;
      ctx.beginPath();
      const base = dir > 0 ? 0 : Math.PI;
      ctx.arc(pa.x, pa.y, len * 0.6, Math.min(base, ang), Math.max(base, ang));
      ctx.stroke();
      ctx.restore();
      const deg = (-Math.atan2(pb.y - pa.y, Math.abs(pb.x - pa.x)) * 180) / Math.PI;
      label(v, `${deg.toFixed(1)}°`, pa.x + dir * (len + 6), pa.y - 10, { color: lineColor(d), size: 11, align: dir > 0 ? "left" : "right" });
    },
  }),
  {
    id: "hline",
    name: "Horizontal line",
    group: GROUP,
    section: SECTION,
    icon: ICON.hline,
    hotkey: "Alt+H",
    anchors: 1,
    props: [...lineProps(BLUE, 1), flag("showPrice", "Price label on scale", true), txt("text", "Text", "")],
    draw(v, d) {
      const y = v.y(d.points[0].p);
      strokeLine(v, d, [
        { x: v.left, y },
        { x: v.right, y },
      ]);
      const t = P.str(d, "text");
      if (t) label(v, t, v.right - 8, y - 9, { color: lineColor(d), align: "right", size: 12 });
    },
    hit: (v, d, _x, y) => Math.abs(y - v.y(d.points[0].p)),
    handles: (v, d) => [{ x: Math.min(v.right - 30, Math.max(v.left + 30, v.x(d.points[0].t))), y: v.y(d.points[0].p), id: 0 }],
    axisPrices: (d) => (P.bool(d, "showPrice", true) ? [d.points[0].p] : []),
  },
  {
    id: "hray",
    name: "Horizontal ray",
    group: GROUP,
    section: SECTION,
    icon: ICON.hray,
    hotkey: "Alt+J",
    anchors: 1,
    props: [...lineProps(BLUE, 1), flag("showPrice", "Price label on scale", true), txt("text", "Text", "")],
    draw(v, d) {
      const a = pt(v, d.points[0]);
      strokeLine(v, d, [a, { x: v.right, y: a.y }]);
      const t = P.str(d, "text");
      if (t) label(v, t, a.x + 4, a.y - 9, { color: lineColor(d), size: 12 });
    },
    hit: (v, d, x, y) => {
      const a = pt(v, d.points[0]);
      return x < a.x - 4 ? Infinity : Math.abs(y - a.y);
    },
    axisPrices: (d) => (P.bool(d, "showPrice", true) ? [d.points[0].p] : []),
  },
  {
    id: "vline",
    name: "Vertical line",
    group: GROUP,
    section: SECTION,
    icon: ICON.vline,
    hotkey: "Alt+V",
    anchors: 1,
    props: [...lineProps(BLUE, 1)],
    draw(v, d) {
      const x = v.x(d.points[0].t);
      strokeLine(v, d, [
        { x, y: v.top },
        { x, y: v.bottom },
      ]);
    },
    hit: (v, d, x) => Math.abs(x - v.x(d.points[0].t)),
    handles: (v, d) => [{ x: v.x(d.points[0].t), y: Math.min(v.bottom - 20, Math.max(v.top + 20, v.y(d.points[0].p))), id: 0 }],
  },
  {
    id: "crossline",
    name: "Crossline",
    group: GROUP,
    section: SECTION,
    icon: ICON.cross,
    hotkey: "Alt+C",
    anchors: 1,
    props: [...lineProps(BLUE, 1), flag("showPrice", "Price label on scale", true)],
    draw(v, d) {
      const a = pt(v, d.points[0]);
      strokeLine(v, d, [
        { x: v.left, y: a.y },
        { x: v.right, y: a.y },
      ]);
      strokeLine(v, d, [
        { x: a.x, y: v.top },
        { x: a.x, y: v.bottom },
      ]);
    },
    hit: (v, d, x, y) => {
      const a = pt(v, d.points[0]);
      return Math.min(Math.abs(x - a.x), Math.abs(y - a.y));
    },
    axisPrices: (d) => (P.bool(d, "showPrice", true) ? [d.points[0].p] : []),
  },
];
