/**
 * Draws the main price series in every chart type style. Works in device
 * pixels for crisp 1px lines, like the original candle renderer.
 */
import type { BarSeries } from "../data/barSeries";
import { alpha } from "../indicators/util";
import type { PriceScale } from "./priceScale";
import type { SeriesStyle } from "./chartTypes";
import type { TimeScale } from "./timeScale";

export interface SeriesEnv {
  ctx: CanvasRenderingContext2D;
  /** Device pixel ratio. */
  r: number;
  ts: TimeScale;
  ps: PriceScale;
  top: number;
  height: number;
}

const LINE_KINDS = new Set(["line", "linemarkers", "step", "area", "baseline", "columns"]);

/** Price range the autoscale should fit for this style over bars from..to. */
export function seriesRange(s: BarSeries, style: SeriesStyle, from: number, to: number, acc: { lo: number; hi: number }): void {
  const closeOnly = LINE_KINDS.has(style.kind);
  for (let i = Math.max(0, from); i <= to && i < s.length; i++) {
    const lo = closeOnly ? s.close[i] : s.low[i];
    const hi = closeOnly ? s.close[i] : s.high[i];
    if (lo < acc.lo) acc.lo = lo;
    if (hi > acc.hi) acc.hi = hi;
  }
}

/** Color of the last-price tag / line for this style. */
export function lastColor(s: BarSeries, style: SeriesStyle, i: number): string {
  if (LINE_KINDS.has(style.kind) || style.kind === "hollow") return i > 0 && s.close[i] < s.close[i - 1] ? style.down : style.up;
  if (style.kind === "highlow") return style.color;
  return s.close[i] >= s.open[i] ? style.up : style.down;
}

export function drawSeries(env: SeriesEnv, s: BarSeries, from: number, to: number, style: SeriesStyle, barColors?: (string | null)[]): void {
  if (to < from || !s.length) return;
  to = Math.min(to, s.length - 1);
  from = Math.max(0, from);
  const { ctx } = env;
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  switch (style.kind) {
    case "candles":
      candles(env, s, from, to, style, barColors, false);
      break;
    case "volcandles":
      candles(env, s, from, to, style, barColors, true);
      break;
    case "hollow":
      hollow(env, s, from, to, style, barColors);
      break;
    case "bars":
    case "hlc":
      bars(env, s, from, to, style, barColors, style.kind === "bars");
      break;
    case "highlow":
      highLow(env, s, from, to, style);
      break;
    case "columns":
      columns(env, s, from, to, style);
      break;
    case "hlcarea":
      hlcArea(env, s, from, to, style);
      break;
    case "baseline":
      baseline(env, s, from, to, style);
      break;
    default:
      line(env, s, from, to, style);
  }
  ctx.restore();
}

// ------------------------------------------------------------------ helpers

function geometry(env: SeriesEnv) {
  const r = env.r;
  const spacingDev = env.ts.barSpacing * r;
  let bodyW = Math.max(1, Math.floor(spacingDev * 0.72));
  if (bodyW > 2 && bodyW % 2 === 0) bodyW -= 1; // odd width keeps the wick centered
  const wickW = Math.max(1, Math.floor(r));
  const yOf = (p: number) => Math.round((env.top + env.ps.priceToY(p)) * r);
  const xOf = (i: number) => Math.round(env.ts.indexToX(i) * r);
  return { r, spacingDev, bodyW, wickW, yOf, xOf, thin: spacingDev < 3 };
}

function candles(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle, barColors: (string | null)[] | undefined, byVolume: boolean): void {
  const g = geometry(env);
  const ctx = env.ctx;
  let maxVol = 0;
  if (byVolume) for (let i = from; i <= to; i++) maxVol = Math.max(maxVol, s.volume[i]);
  const draw = (i: number) => {
    const cx = g.xOf(i);
    const yH = g.yOf(s.high[i]);
    const yL = g.yOf(s.low[i]);
    let w = g.bodyW;
    if (byVolume) {
      w = Math.max(1, Math.round(g.spacingDev * 0.95 * Math.sqrt(maxVol > 0 ? s.volume[i] / maxVol : 0)));
      if (w > 2 && w % 2 === 0) w -= 1;
    }
    if (st.wicks || g.thin) ctx.fillRect(cx - (g.wickW >> 1), yH, g.wickW, Math.max(1, yL - yH));
    if (g.thin && !byVolume) return;
    const yO = g.yOf(s.open[i]);
    const yC = g.yOf(s.close[i]);
    ctx.fillRect(cx - (w >> 1), Math.min(yO, yC), w, Math.max(1, Math.abs(yO - yC)));
  };
  for (const up of [true, false]) {
    ctx.fillStyle = up ? st.up : st.down;
    for (let i = from; i <= to; i++) {
      if (barColors?.[i]) continue;
      if (s.close[i] >= s.open[i] === up) draw(i);
    }
  }
  if (barColors) {
    for (let i = from; i <= to; i++) {
      const c = barColors[i];
      if (!c) continue;
      ctx.fillStyle = c;
      draw(i);
    }
  }
}

/** Hollow candles: up-closing bodies are hollow; color compares the close with the previous close. */
function hollow(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle, barColors?: (string | null)[]): void {
  const g = geometry(env);
  const ctx = env.ctx;
  for (let i = from; i <= to; i++) {
    const color = barColors?.[i] ?? (i > 0 && s.close[i] < s.close[i - 1] ? st.down : st.up);
    const cx = g.xOf(i);
    const yH = g.yOf(s.high[i]);
    const yL = g.yOf(s.low[i]);
    const yO = g.yOf(s.open[i]);
    const yC = g.yOf(s.close[i]);
    const top = Math.min(yO, yC);
    const bot = Math.max(yO, yC);
    ctx.fillStyle = color;
    if (g.thin) {
      ctx.fillRect(cx - (g.wickW >> 1), yH, g.wickW, Math.max(1, yL - yH));
      continue;
    }
    ctx.fillRect(cx - (g.wickW >> 1), yH, g.wickW, Math.max(0, top - yH));
    ctx.fillRect(cx - (g.wickW >> 1), bot, g.wickW, Math.max(0, yL - bot));
    const half = g.bodyW >> 1;
    if (s.close[i] > s.open[i] && g.bodyW >= 3) {
      const lw = g.wickW;
      ctx.fillRect(cx - half, top, g.bodyW, lw);
      ctx.fillRect(cx - half, Math.max(top, bot - lw), g.bodyW, lw);
      ctx.fillRect(cx - half, top, lw, Math.max(1, bot - top));
      ctx.fillRect(cx + half - lw + 1, top, lw, Math.max(1, bot - top));
    } else {
      ctx.fillRect(cx - half, top, g.bodyW, Math.max(1, bot - top));
    }
  }
}

function bars(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle, barColors: (string | null)[] | undefined, showOpen: boolean): void {
  const g = geometry(env);
  const ctx = env.ctx;
  const lw = st.thin || g.spacingDev < 6 ? g.wickW : Math.max(g.wickW, Math.floor(g.spacingDev * 0.15));
  const tick = Math.max(1, Math.floor(g.bodyW / 2));
  for (let i = from; i <= to; i++) {
    ctx.fillStyle = barColors?.[i] ?? (s.close[i] >= s.open[i] ? st.up : st.down);
    const cx = g.xOf(i);
    const yH = g.yOf(s.high[i]);
    const yL = g.yOf(s.low[i]);
    const x0 = cx - (lw >> 1);
    ctx.fillRect(x0, yH, lw, Math.max(1, yL - yH));
    if (g.thin) continue;
    const yC = g.yOf(s.close[i]);
    ctx.fillRect(x0 + lw, yC - (lw >> 1), tick, lw);
    if (showOpen) {
      const yO = g.yOf(s.open[i]);
      ctx.fillRect(x0 - tick, yO - (lw >> 1), tick, lw);
    }
  }
}

function highLow(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle): void {
  const g = geometry(env);
  env.ctx.fillStyle = st.color;
  for (let i = from; i <= to; i++) {
    const yH = g.yOf(s.high[i]);
    const yL = g.yOf(s.low[i]);
    env.ctx.fillRect(g.xOf(i) - (g.bodyW >> 1), yH, g.bodyW, Math.max(1, yL - yH));
  }
}

function columns(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle): void {
  const g = geometry(env);
  const bottom = Math.round((env.top + env.height) * g.r);
  for (let i = from; i <= to; i++) {
    env.ctx.fillStyle = alpha(i > 0 && s.close[i] < s.close[i - 1] ? st.down : st.up, 0.75);
    const y = g.yOf(s.close[i]);
    env.ctx.fillRect(g.xOf(i) - (g.bodyW >> 1), y, g.bodyW, Math.max(1, bottom - y));
  }
}

/** Polyline through `val(i)`; `step` draws horizontal-then-vertical segments. */
function tracePath(ctx: CanvasRenderingContext2D, from: number, to: number, x: (i: number) => number, y: (i: number) => number, step: boolean): void {
  ctx.moveTo(x(from), y(from));
  for (let i = from + 1; i <= to; i++) {
    if (step) ctx.lineTo(x(i), y(i - 1));
    ctx.lineTo(x(i), y(i));
  }
}

function line(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle): void {
  const ctx = env.ctx;
  const r = env.r;
  const x = (i: number) => env.ts.indexToX(i) * r;
  const y = (i: number) => (env.top + env.ps.priceToY(s.close[i])) * r;
  const a = Math.max(0, from - 1);
  const b = Math.min(s.length - 1, to + 1);
  if (st.kind === "area") {
    const bottom = (env.top + env.height) * r;
    const grad = ctx.createLinearGradient(0, env.top * r, 0, bottom);
    grad.addColorStop(0, alpha(st.color, st.fillOpacity));
    grad.addColorStop(1, alpha(st.color, 0));
    ctx.beginPath();
    tracePath(ctx, a, b, x, y, false);
    ctx.lineTo(x(b), bottom);
    ctx.lineTo(x(a), bottom);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();
  }
  ctx.beginPath();
  tracePath(ctx, a, b, x, y, st.kind === "step");
  ctx.strokeStyle = st.color;
  ctx.lineWidth = st.width * r;
  ctx.lineJoin = "round";
  ctx.stroke();
  if (st.kind === "linemarkers" && env.ts.barSpacing >= 4) {
    ctx.fillStyle = st.color;
    const rad = Math.min(3.5, env.ts.barSpacing / 3) * r;
    for (let i = from; i <= to; i++) {
      ctx.beginPath();
      ctx.arc(x(i), y(i), rad, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function hlcArea(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle): void {
  const ctx = env.ctx;
  const r = env.r;
  const x = (i: number) => env.ts.indexToX(i) * r;
  const yv = (v: number) => (env.top + env.ps.priceToY(v)) * r;
  const a = Math.max(0, from - 1);
  const b = Math.min(s.length - 1, to + 1);
  // Fill between high and low.
  ctx.beginPath();
  ctx.moveTo(x(a), yv(s.high[a]));
  for (let i = a + 1; i <= b; i++) ctx.lineTo(x(i), yv(s.high[i]));
  for (let i = b; i >= a; i--) ctx.lineTo(x(i), yv(s.low[i]));
  ctx.closePath();
  ctx.fillStyle = alpha(st.color, st.fillOpacity);
  ctx.fill();
  const stroke = (arr: Float64Array, color: string, w: number) => {
    ctx.beginPath();
    tracePath(ctx, a, b, x, (i) => yv(arr[i]), false);
    ctx.strokeStyle = color;
    ctx.lineWidth = w * r;
    ctx.stroke();
  };
  stroke(s.high, st.highColor, 1);
  stroke(s.low, st.lowColor, 1);
  stroke(s.close, st.color, 2);
}

/** Line colored above / below a base level placed at a % of the visible close range. */
function baseline(env: SeriesEnv, s: BarSeries, from: number, to: number, st: SeriesStyle): void {
  const ctx = env.ctx;
  const r = env.r;
  let lo = Infinity;
  let hi = -Infinity;
  for (let i = from; i <= to; i++) {
    lo = Math.min(lo, s.close[i]);
    hi = Math.max(hi, s.close[i]);
  }
  const level = lo + ((hi - lo) * st.baseLevel) / 100;
  const yBase = (env.top + env.ps.priceToY(level)) * r;
  const x = (i: number) => env.ts.indexToX(i) * r;
  const y = (i: number) => (env.top + env.ps.priceToY(s.close[i])) * r;
  const a = Math.max(0, from - 1);
  const b = Math.min(s.length - 1, to + 1);
  const width = ctx.canvas.width;
  const sides: [string, number, number][] = [
    [st.up, env.top * r, yBase],
    [st.down, yBase, (env.top + env.height) * r],
  ];
  for (const [color, y0, y1] of sides) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, y0, width, Math.max(0, y1 - y0));
    ctx.clip();
    ctx.beginPath();
    tracePath(ctx, a, b, x, y, false);
    ctx.lineTo(x(b), yBase);
    ctx.lineTo(x(a), yBase);
    ctx.closePath();
    ctx.fillStyle = alpha(color, st.fillOpacity);
    ctx.fill();
    ctx.beginPath();
    tracePath(ctx, a, b, x, y, false);
    ctx.strokeStyle = color;
    ctx.lineWidth = st.width * r;
    ctx.lineJoin = "round";
    ctx.stroke();
    ctx.restore();
  }
  ctx.save();
  ctx.setLineDash([4 * r, 4 * r]);
  ctx.strokeStyle = alpha("#787B86", 0.8);
  ctx.lineWidth = r;
  ctx.beginPath();
  ctx.moveTo(0, Math.round(yBase) + 0.5);
  ctx.lineTo(env.ts.width * r, Math.round(yBase) + 0.5);
  ctx.stroke();
  ctx.restore();
}
