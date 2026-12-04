/** Fibonacci retracement and trend-based extension. */
import { P, type Pt, distSeg, fillPoly, label, pt, rgba, stroke } from "../geom";
import type { Drawing, ToolDef, View } from "../types";
import { GRAY, flag, int, txt } from "./common";

export const DEFAULT_LEVELS = "0, 0.236, 0.382, 0.5, 0.618, 0.786, 1, 1.618, 2.618, 3.618, 4.236";
const COLORS: Record<string, string> = {
  "0": "#787B86",
  "0.236": "#F23645",
  "0.382": "#FF9800",
  "0.5": "#4CAF50",
  "0.618": "#089981",
  "0.786": "#00BCD4",
  "1": "#787B86",
  "1.618": "#2962FF",
  "2.618": "#F23645",
  "3.618": "#9C27B0",
  "4.236": "#E91E63",
};
const PALETTE = ["#787B86", "#F23645", "#FF9800", "#4CAF50", "#089981", "#00BCD4", "#2962FF", "#9C27B0", "#E91E63"];

export function parseLevels(text: string): number[] {
  return text
    .split(/[,\s]+/)
    .map(Number)
    .filter((x) => isFinite(x))
    .sort((a, b) => a - b);
}

export const levelColor = (l: number, k: number) => COLORS[String(l)] ?? PALETTE[k % PALETTE.length];

export const fibProps = (levels: string) => [
  txt("levels", "Levels (comma separated)", levels),
  flag("labels", "Level labels", true),
  flag("prices", "Prices in labels", true),
  flag("fill", "Background", true),
  int("fillOpacity", "Background opacity (%)", 8, 0, 100),
  { id: "width", label: "Line width", type: "int" as const, default: 1, min: 1, max: 4 },
  flag("trend", "Trend line", true),
  flag("extendLeft", "Extend lines left", false),
  flag("extendRight", "Extend lines right", false),
];

/** Horizontal levels between x1 and x2 (extended), with fills and labels on the left. */
function drawLevels(v: View, d: Drawing, prices: { l: number; p: number }[], x1: number, x2: number): void {
  const left = P.bool(d, "extendLeft") ? v.left : Math.min(x1, x2);
  const right = P.bool(d, "extendRight") ? v.right : Math.max(x1, x2);
  const op = P.num(d, "fillOpacity", 8) / 100;
  if (P.bool(d, "fill", true)) {
    for (let k = 1; k < prices.length; k++) {
      const ya = v.y(prices[k - 1].p);
      const yb = v.y(prices[k].p);
      fillPoly(v, [{ x: left, y: ya }, { x: right, y: ya }, { x: right, y: yb }, { x: left, y: yb }], rgba(levelColor(prices[k].l, k), op));
    }
  }
  prices.forEach(({ l, p }, k) => {
    const y = v.y(p);
    const c = levelColor(l, k);
    stroke(v, [{ x: left, y }, { x: right, y }], c, P.num(d, "width", 1));
    if (P.bool(d, "labels", true)) label(v, `${l}${P.bool(d, "prices", true) ? ` (${v.fmtPrice(p)})` : ""}`, Math.max(left, v.left) + 4, y - 1, { color: c, size: 11, baseline: "bottom" });
  });
}

function hitLevels(v: View, d: Drawing, prices: number[], x1: number, x2: number, x: number, y: number): number {
  const left = P.bool(d, "extendLeft") ? v.left : Math.min(x1, x2);
  const right = P.bool(d, "extendRight") ? v.right : Math.max(x1, x2);
  let best = Infinity;
  for (const p of prices) best = Math.min(best, distSeg({ x, y }, { x: left, y: v.y(p) }, { x: right, y: v.y(p) }));
  return best;
}

function retracePrices(d: Drawing): { l: number; p: number }[] {
  let [a, b] = d.points;
  if (P.bool(d, "reverse")) [a, b] = [b, a];
  // 0 at the second point, 1 at the first (TradingView's convention).
  return parseLevels(P.str(d, "levels", DEFAULT_LEVELS)).map((l) => ({ l, p: b.p + (a.p - b.p) * l }));
}

function extensionPrices(d: Drawing): { l: number; p: number }[] {
  const [a, b, c] = d.points;
  return parseLevels(P.str(d, "levels", DEFAULT_LEVELS)).map((l) => ({ l, p: c.p + (b.p - a.p) * l }));
}

/** Extension lines run from the third point for as long as the first leg. */
function extensionSpan(v: View, d: Drawing): [number, number] {
  const [a, b, c] = d.points;
  const xc = v.x(c.t);
  return [xc, xc + Math.max(40, Math.abs(v.x(b.t) - v.x(a.t)))];
}

export const FIBS: ToolDef[] = [
  {
    id: "fibretracement",
    name: "Fib retracement",
    group: "fib",
    section: "Fibonacci",
    icon: "M3 4h18M3 9h18M3 14h18M3 19h18M5 19L19 4",
    hotkey: "Alt+F",
    anchors: 2,
    props: [...fibProps(DEFAULT_LEVELS), flag("reverse", "Reverse", false)],
    draw(v, d) {
      const [a, b] = d.points;
      const pa = pt(v, a);
      const pb = pt(v, b);
      drawLevels(v, d, retracePrices(d), pa.x, pb.x);
      if (P.bool(d, "trend", true)) stroke(v, [pa, pb], rgba(GRAY, 0.9), 1, "Dashed");
    },
    hit(v, d, x, y) {
      const pa = pt(v, d.points[0]);
      const pb = pt(v, d.points[1]);
      return Math.min(
        hitLevels(
          v,
          d,
          retracePrices(d).map((q) => q.p),
          pa.x,
          pb.x,
          x,
          y,
        ),
        distSeg({ x, y }, pa, pb),
      );
    },
  },
  {
    id: "fibextension",
    name: "Trend-based fib extension",
    group: "fib",
    section: "Fibonacci",
    icon: "M3 20L9 6L14 14M14 9h8M14 4h8M14 19h8",
    anchors: 3,
    props: fibProps(DEFAULT_LEVELS),
    preview(d, placed) {
      if (placed < 2 && d.points[2]) d.points[2] = { ...d.points[1] };
    },
    draw(v, d) {
      const pts: Pt[] = d.points.map((a) => pt(v, a));
      if (P.bool(d, "trend", true)) stroke(v, pts, rgba(GRAY, 0.9), 1, "Dashed");
      const [x1, x2] = extensionSpan(v, d);
      drawLevels(v, d, extensionPrices(d), x1, x2);
    },
    hit(v, d, x, y) {
      const pts = d.points.map((a) => pt(v, a));
      const [x1, x2] = extensionSpan(v, d);
      return Math.min(
        hitLevels(
          v,
          d,
          extensionPrices(d).map((q) => q.p),
          x1,
          x2,
          x,
          y,
        ),
        distSeg({ x, y }, pts[0], pts[1]),
        distSeg({ x, y }, pts[1], pts[2]),
      );
    },
  },
];
