/**
 * Draws indicator output into a pane. Coordinates are css pixels with the
 * context already scaled by devicePixelRatio; `y` maps a price to a pane y.
 */
import type { BarSeries } from "../data/barSeries";
import type { Instance } from "../indicators/engine";
import type { FillGradient, HLineDef, PlotDef } from "../indicators/types";
import type { TimeScale } from "./timeScale";
import { alpha } from "../indicators/util";
import { chartTheme, setAlpha, tc } from "./theme";

export interface DrawEnv {
  ctx: CanvasRenderingContext2D;
  r: number;
  ts: TimeScale;
  y: (price: number) => number;
  top: number;
  height: number;
  width: number;
  from: number;
  to: number;
  bars: BarSeries;
  font: string;
  /**
   * A bubble on the live bar (Large Trades, heatmap trade dots): the chart ripples it if it's
   * new. `key` tells bubbles apart; position and radius in this context's coordinates.
   */
  pop?: (key: string, x: number, y: number, r: number, color: string) => void;
}

// ------------------------------------------------------------------ styling

/** Effective color/width/visibility of a plot after the user's overrides. */
export function plotStyle(inst: Instance, p: PlotDef) {
  const o = inst.styles[p.id] ?? {};
  return {
    color: o.color ? withAlphaOf(o.color, p.color) : p.color,
    overridden: !!o.color,
    width: o.width ?? p.width ?? 1,
    visible: p.display === "none" ? false : (o.visible ?? !p.hidden),
  };
}

export function hlineStyle(inst: Instance, h: HLineDef) {
  const o = inst.styles[h.id] ?? {};
  return { color: o.color ? withAlphaOf(o.color, h.color) : h.color, visible: o.visible ?? true, value: o.value ?? inst.out?.hlineValues?.[h.id] ?? h.value };
}

export function fillStyle(inst: Instance, k: number, color: string) {
  const o = inst.styles[`fill${k}`] ?? {};
  return { color: o.color ? withAlphaOf(o.color, color) : color, visible: o.visible ?? true };
}

/** Applies the alpha of `ref` (if it has one) to a #rrggbb override. */
export function withAlphaOf(hex: string, ref: string): string {
  const m = /rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)/.exec(ref);
  if (!m || !/^#[0-9a-f]{6}$/i.test(hex)) return hex;
  const h = hex.slice(1);
  return `rgba(${parseInt(h.slice(0, 2), 16)}, ${parseInt(h.slice(2, 4), 16)}, ${parseInt(h.slice(4, 6), 16)}, ${m[1]})`;
}

/** #rrggbb for a color input (drops alpha). */
export function toHex(color: string): string {
  if (/^#[0-9a-f]{6}$/i.test(color)) return color;
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(color);
  if (!m) return "#888888";
  return "#" + [m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, "0")).join("");
}

function barWidth(env: DrawEnv): number {
  return Math.max(1 / env.r, Math.floor(env.ts.barSpacing * env.r * 0.72) / env.r);
}

// -------------------------------------------------------------------- plots

export function drawPlot(env: DrawEnv, inst: Instance, p: PlotDef, data: Float64Array, offset: number, yMap?: (v: number) => number): void {
  const st = plotStyle(inst, p);
  if (!st.visible) return;
  const { ctx, ts } = env;
  const y = yMap ?? env.y;
  const colors = st.overridden ? undefined : inst.out?.colors?.[p.id];
  const style = p.style ?? "line";
  const lo = Math.max(0, env.from - offset - 1);
  const hi = Math.min(data.length - 1, env.to - offset + 1);
  const colorAt = (i: number) => (colors && colors[i]) || st.color;

  if (style === "line" || style === "step") {
    const breaks = inst.out?.plotBreaks?.[p.id] ?? inst.out?.breaks;
    ctx.lineWidth = st.width;
    ctx.lineJoin = "round";
    let cur = "";
    let open = false;
    let prevY = 0;
    for (let i = lo; i <= hi; i++) {
      const v = data[i];
      if (v !== v) {
        if (open) ctx.stroke();
        open = false;
        continue;
      }
      const x = ts.indexToX(i + offset);
      const yy = y(v);
      const c = colorAt(i);
      if (open && breaks && breaks[i]) {
        ctx.stroke();
        open = false;
      }
      if (!open) {
        ctx.beginPath();
        ctx.strokeStyle = tc(c);
        cur = c;
        ctx.moveTo(x, yy);
        open = true;
      } else {
        if (style === "step") ctx.lineTo(x, prevY);
        ctx.lineTo(x, yy);
        if (c !== cur) {
          ctx.stroke();
          ctx.beginPath();
          ctx.strokeStyle = tc(c);
          cur = c;
          ctx.moveTo(x, yy);
        }
      }
      prevY = yy;
    }
    if (open) ctx.stroke();
    return;
  }

  if (style === "histogram" || style === "columns") {
    const w = style === "columns" ? barWidth(env) : Math.max(1 / env.r, st.width);
    const base = y(p.base ?? 0);
    for (let i = lo; i <= hi; i++) {
      const v = data[i];
      if (v !== v) continue;
      const x = Math.round((ts.indexToX(i + offset) - w / 2) * env.r) / env.r;
      const yy = y(v);
      ctx.fillStyle = tc(colorAt(i));
      ctx.fillRect(x, Math.min(base, yy), w, Math.max(1 / env.r, Math.abs(yy - base)));
    }
    return;
  }

  if (style === "area") {
    const base = y(p.base ?? 0);
    ctx.fillStyle = tc(st.color.replace(/rgba?\(([^,]+),([^,]+),([^,]+)(,[^)]+)?\)/, "rgba($1,$2,$3,0.2)"));
    let start = -1;
    ctx.beginPath();
    for (let i = lo; i <= hi + 1; i++) {
      const v = i <= hi ? data[i] : NaN;
      if (v === v) {
        const x = ts.indexToX(i + offset);
        if (start < 0) {
          ctx.moveTo(x, base);
          start = i;
        }
        ctx.lineTo(x, y(v));
      } else if (start >= 0) {
        ctx.lineTo(ts.indexToX(i - 1 + offset), base);
        ctx.closePath();
        start = -1;
      }
    }
    ctx.fill();
    drawPlot(env, inst, { ...p, style: "line" }, data, offset, yMap);
    return;
  }

  // circles / cross
  const rad = Math.max(1.5, st.width + 0.5);
  for (let i = lo; i <= hi; i++) {
    const v = data[i];
    if (v !== v) continue;
    const x = ts.indexToX(i + offset);
    const yy = y(v);
    ctx.fillStyle = ctx.strokeStyle = tc(colorAt(i));
    if (style === "circles") {
      ctx.beginPath();
      ctx.arc(x, yy, rad, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(x - rad, yy);
      ctx.lineTo(x + rad, yy);
      ctx.moveTo(x, yy - rad);
      ctx.lineTo(x, yy + rad);
      ctx.stroke();
    }
  }
}

/** Shaded area between two plots, with optional per-bar colors. */
export function drawPlotFill(env: DrawEnv, a: Float64Array, b: Float64Array, color: string, colors?: (string | null)[], offA = 0): void {
  const { ctx, ts, y } = env;
  const lo = Math.max(0, env.from - offA - 1);
  const hi = Math.min(a.length - 1, env.to - offA + 1);
  let runStart = -1;
  let runColor = "";
  const flush = (end: number) => {
    if (runStart < 0 || end <= runStart) {
      runStart = -1;
      return;
    }
    ctx.beginPath();
    for (let i = runStart; i <= end; i++) ctx.lineTo(ts.indexToX(i + offA), y(a[i]));
    for (let i = end; i >= runStart; i--) ctx.lineTo(ts.indexToX(i + offA), y(b[i]));
    ctx.closePath();
    ctx.fillStyle = tc(runColor);
    ctx.fill();
    runStart = -1;
  };
  for (let i = lo; i <= hi; i++) {
    const ok = a[i] === a[i] && b[i] === b[i];
    const c = colors ? colors[i] : color;
    if (!ok || !c) {
      flush(i - 1);
      continue;
    }
    if (runStart >= 0 && c !== runColor) {
      flush(i);
    }
    if (runStart < 0) {
      runStart = i;
      runColor = c;
    }
  }
  flush(hi);
}

/**
 * Gradient fill between two series (Pine's fill with top / bottom values and colors).
 * Each bar segment gets its own vertical gradient, so per-bar levels work too.
 */
export function drawGradientFill(env: DrawEnv, a: Float64Array, b: Float64Array, g: FillGradient, offA = 0): void {
  const { ctx, ts, y } = env;
  const lo = Math.max(0, env.from - offA - 1);
  const hi = Math.min(a.length - 1, env.to - offA + 1);
  const at = (v: Float64Array | number, i: number) => (typeof v === "number" ? v : v[i]);
  const colorAt = (i: number) => (typeof g.topColor === "string" ? g.topColor : g.topColor[i]);
  for (let i = lo; i < hi; i++) {
    const j = i + 1;
    if (!(a[i] === a[i] && b[i] === b[i] && a[j] === a[j] && b[j] === b[j])) continue;
    const top = at(g.top, i);
    const bot = at(g.bottom, i);
    const c = colorAt(i);
    if (!c || top !== top || bot !== bot) continue;
    const y0 = y(top);
    const y1 = y(bot);
    let fill: string | CanvasGradient = c;
    if (Math.abs(y1 - y0) > 0.5) {
      const grad = ctx.createLinearGradient(0, y0, 0, y1);
      grad.addColorStop(0, c);
      grad.addColorStop(1, g.bottomColor);
      fill = grad;
    }
    const x0 = ts.indexToX(i + offA);
    const x1 = ts.indexToX(j + offA);
    ctx.beginPath();
    ctx.moveTo(x0, y(a[i]));
    ctx.lineTo(x1, y(a[j]));
    ctx.lineTo(x1, y(b[j]));
    ctx.lineTo(x0, y(b[i]));
    ctx.closePath();
    ctx.fillStyle = typeof fill === "string" ? tc(fill) : fill;
    ctx.fill();
  }
}

export function drawHLine(env: DrawEnv, value: number, color: string, dashed: boolean): void {
  const { ctx } = env;
  const yy = Math.round(env.y(value) * env.r) / env.r + 0.5 / env.r;
  if (yy < env.top || yy > env.top + env.height) return;
  ctx.save();
  ctx.strokeStyle = tc(color);
  ctx.lineWidth = 1 / env.r;
  if (dashed) ctx.setLineDash([4, 4]);
  ctx.beginPath();
  ctx.moveTo(0, yy);
  ctx.lineTo(env.width, yy);
  ctx.stroke();
  ctx.restore();
}

/** Candle-style series in a pane (e.g. CVD candles). */
export function drawPaneCandles(env: DrawEnv, o: Float64Array, h: Float64Array, l: Float64Array, c: Float64Array, up: string, down: string): void {
  const { ctx, ts, y, r } = env;
  const bw = barWidth(env);
  for (let i = env.from; i <= env.to; i++) {
    if (c[i] !== c[i]) continue;
    const x = ts.indexToX(i);
    ctx.fillStyle = tc(c[i] >= o[i] ? up : down);
    const yh = y(h[i]);
    const yl = y(l[i]);
    ctx.fillRect(Math.round(x * r) / r - 0.5 / r, yh, Math.max(1 / r, 1), Math.max(1 / r, yl - yh));
    const yo = y(o[i]);
    const yc = y(c[i]);
    ctx.fillRect(Math.round((x - bw / 2) * r) / r, Math.min(yo, yc), bw, Math.max(1 / r, Math.abs(yo - yc)));
  }
}

// ----------------------------------------------------------------- drawings

export function drawBackground(env: DrawEnv, colors: (string | null)[]): void {
  const { ctx, ts } = env;
  const w = ts.barSpacing;
  for (let i = env.from; i <= env.to; i++) {
    const c = colors[i];
    if (!c) continue;
    ctx.fillStyle = tc(c);
    ctx.fillRect(ts.indexToX(i) - w / 2, env.top, w + 0.5, env.height);
  }
}

export function drawDrawings(env: DrawEnv, inst: Instance): void {
  const out = inst.out;
  if (!out) return;
  const { ctx, ts, y } = env;
  const right = env.width;
  const n = env.bars.length;
  // Drawings may sit right of the last bar (in the empty space): cull by what's on screen, not by bars.
  const vFrom = Math.floor(ts.xToIndex(0)) - 1;
  const vTo = Math.ceil(ts.xToIndex(right)) + 1;

  if (out.vlines) {
    for (const v of out.vlines) {
      if (v.i < env.from - 1 || v.i > env.to + 1) continue;
      const x = Math.round(ts.indexToX(v.i) * env.r) / env.r + 0.5 / env.r;
      ctx.save();
      ctx.strokeStyle = tc(v.color);
      ctx.lineWidth = 1 / env.r;
      if (v.dashed) ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(x, env.top);
      ctx.lineTo(x, env.top + env.height);
      ctx.stroke();
      ctx.restore();
    }
  }

  if (out.boxes) {
    ctx.font = `11px ${env.font}`;
    for (const b of out.boxes) {
      const i2 = b.extendRight ? Math.max(b.i2, vTo) : b.i2;
      if (i2 < vFrom || b.i1 > vTo) continue;
      const x1 = ts.indexToX(b.i1) - ts.barSpacing / 2;
      const x2 = b.extendRight ? right : ts.indexToX(i2) + ts.barSpacing / 2;
      const y1 = y(b.top);
      const y2 = y(b.bottom);
      ctx.fillStyle = tc(b.fill);
      ctx.fillRect(x1, y1, x2 - x1, y2 - y1);
      if (b.border) {
        ctx.save();
        if (b.dashed) ctx.setLineDash([4, 3]);
        if (b.borderWidth && b.borderWidth > 1) {
          // Thick outlines get a dark halo so they stay visible on candles of the same color.
          ctx.strokeStyle = setAlpha(chartTheme().background, 0.85);
          ctx.lineWidth = b.borderWidth + 2;
          ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
        }
        ctx.strokeStyle = tc(b.border);
        ctx.lineWidth = b.borderWidth ?? 1 / env.r;
        ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
        ctx.restore();
      }
      if (b.text && b.textInside) {
        // Centered inside, as large as fits (up to textSize), skipped when too small to read.
        const bw = Math.abs(x2 - x1) - 3;
        const bh = Math.abs(y2 - y1);
        let fs = Math.min(b.textSize ?? 12, Math.floor(bh * 0.78));
        if (fs >= 6) {
          ctx.font = `${fs}px ${env.font}`;
          const tw = ctx.measureText(b.text).width;
          if (tw > bw) fs = Math.floor((fs * bw) / tw);
          if (fs >= 6) {
            ctx.font = `${fs}px ${env.font}`;
            ctx.fillStyle = tc(b.textColor ?? "#d1d4dc");
            ctx.textAlign = "center";
            ctx.textBaseline = "middle";
            ctx.fillText(b.text, (x1 + x2) / 2, (y1 + y2) / 2 + 0.5);
          }
          ctx.font = `11px ${env.font}`;
        }
      } else if (b.text && x2 - x1 > 30) {
        ctx.fillStyle = tc(b.textColor ?? b.border ?? "#d1d4dc");
        ctx.textAlign = "left";
        ctx.textBaseline = "bottom";
        ctx.fillText(b.text, x1 + 3, y1 - 2);
      }
    }
  }

  if (out.profiles) for (const p of out.profiles) drawProfile(env, p);

  if (out.lines) {
    ctx.font = `11px ${env.font}`;
    for (const l of out.lines) {
      const end = l.extendRight ? Math.max(l.i2, n + 500) : Math.max(l.i1, l.i2);
      if (end < vFrom || Math.min(l.i1, l.i2) > vTo) continue;
      const x1 = ts.indexToX(l.i1);
      let x2 = ts.indexToX(l.i2);
      let y2 = y(l.p2);
      const y1 = y(l.p1);
      if (l.extendRight && x2 < right) {
        const slope = x2 === x1 ? 0 : (y2 - y1) / (x2 - x1);
        y2 = y2 + slope * (right - x2);
        x2 = right;
      }
      ctx.save();
      ctx.strokeStyle = tc(l.color);
      ctx.lineWidth = l.width ?? 1;
      if (l.dashed) ctx.setLineDash([5, 4]);
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
      ctx.restore();
      if (l.text) {
        ctx.fillStyle = tc(l.color);
        ctx.textAlign = "right";
        ctx.textBaseline = "bottom";
        const tx = Math.min(x2, right) - 4;
        if (tx > 20) ctx.fillText(l.text, tx, y2 - 2);
      }
    }
  }

  if (out.labels) {
    for (const lb of out.labels) {
      if (lb.i < vFrom || lb.i > vTo) continue;
      if (lb.minSpacing && ts.barSpacing < lb.minSpacing) continue;
      if (lb.price !== lb.price) continue;
      const fs = lb.fontSize ?? 11;
      ctx.font = `${fs}px ${env.font}`;
      const lines = lb.text.split("\n");
      const lh = fs + 3;
      const x = ts.indexToX(lb.i);
      const w = Math.max(...lines.map((t) => ctx.measureText(t).width)) + 8;
      const h = lines.length * lh + 2;
      let yy = y(lb.price);
      if (lb.position === "above") yy -= h + 4;
      else if (lb.position === "below") yy += 4;
      else yy -= h / 2;
      const left = lb.align === "left" ? x : x - w / 2;
      ctx.fillStyle = tc(lb.color);
      ctx.beginPath();
      ctx.roundRect(left, yy, w, h, 2);
      ctx.fill();
      ctx.fillStyle = tc(lb.textColor ?? "#fff");
      ctx.textAlign = lb.align === "left" ? "left" : "center";
      ctx.textBaseline = "middle";
      lines.forEach((t, k) => ctx.fillText(t, lb.align === "left" ? left + 4 : x, yy + 1 + lh * k + lh / 2));
    }
  }

  if (out.markers) {
    ctx.font = `10px ${env.font}`;
    for (const m of out.markers) {
      // Above / below a bar needs the bar; a price position can be anywhere on screen.
      if (m.position === "price" ? m.i < vFrom || m.i > vTo : m.i < env.from || m.i > env.to) continue;
      const x = ts.indexToX(m.i);
      const s = m.size ?? Math.min(6, Math.max(3, ts.barSpacing * 0.4));
      let yy: number;
      if (m.position === "above") yy = y(env.bars.high[m.i]) - s - 4;
      else if (m.position === "below") yy = y(env.bars.low[m.i]) + s + 4;
      else yy = y(m.price ?? env.bars.close[m.i]);
      ctx.fillStyle = ctx.strokeStyle = tc(m.color);
      ctx.beginPath();
      switch (m.shape) {
        case "triangleUp":
          ctx.moveTo(x, yy - s);
          ctx.lineTo(x + s, yy + s * 0.8);
          ctx.lineTo(x - s, yy + s * 0.8);
          break;
        case "triangleDown":
          ctx.moveTo(x, yy + s);
          ctx.lineTo(x + s, yy - s * 0.8);
          ctx.lineTo(x - s, yy - s * 0.8);
          break;
        case "diamond":
          ctx.moveTo(x, yy - s);
          ctx.lineTo(x + s, yy);
          ctx.lineTo(x, yy + s);
          ctx.lineTo(x - s, yy);
          break;
        case "square":
          ctx.rect(x - s * 0.8, yy - s * 0.8, s * 1.6, s * 1.6);
          break;
        case "cross":
          ctx.lineWidth = 1.5;
          ctx.moveTo(x - s, yy - s);
          ctx.lineTo(x + s, yy + s);
          ctx.moveTo(x + s, yy - s);
          ctx.lineTo(x - s, yy + s);
          ctx.stroke();
          break;
        default:
          ctx.arc(x, yy, s * 0.8, 0, Math.PI * 2);
      }
      if (m.pop && env.pop && m.i === env.bars.length - 1) env.pop(`m|${m.price}|${s}|${m.color}`, x, yy, s * 0.8, m.border ?? m.color);
      if (m.shape !== "cross") {
        ctx.closePath();
        ctx.fill();
        if (m.border) {
          // Dark halo, then a bright rim: the marker stays visible on candles of the same color.
          ctx.strokeStyle = setAlpha(chartTheme().background, 0.85);
          ctx.lineWidth = 3.5;
          ctx.stroke();
          ctx.strokeStyle = tc(m.border);
          ctx.lineWidth = 1.5;
          ctx.stroke();
          ctx.strokeStyle = tc(m.color);
        }
      }
      if (m.text && ts.barSpacing >= 4) {
        ctx.textAlign = "center";
        ctx.textBaseline = m.position === "above" ? "bottom" : "top";
        ctx.fillText(m.text, x, m.position === "above" ? yy - s - 2 : yy + s + 2);
      }
    }
  }
}

const PROFILE_UP = "rgba(38, 166, 154, 0.35)";
const PROFILE_DOWN = "rgba(239, 83, 80, 0.35)";
const PROFILE_UP_VA = "rgba(38, 166, 154, 0.7)";
const PROFILE_DOWN_VA = "rgba(239, 83, 80, 0.7)";

function drawProfile(env: DrawEnv, p: import("../indicators/types").Profile): void {
  const { ts } = env;
  let x0: number;
  let maxW: number;
  if (p.placement === "right") {
    maxW = env.width * p.widthFraction;
    x0 = env.width - maxW;
  } else {
    if (p.i2 < env.from - 1 || p.i1 > env.to + 1) return;
    const xa = ts.indexToX(p.i1) - ts.barSpacing / 2;
    const xb = ts.indexToX(p.i2) + ts.barSpacing / 2;
    x0 = xa;
    maxW = Math.max(4, (xb - xa) * p.widthFraction);
  }
  const right = p.placement === "right";
  if (p.mode === "delta" || p.mode === "split") {
    drawDeltaProfile(env, p, x0, maxW, right);
  } else {
    let max = 0;
    for (let r = 0; r < p.volume.length; r++) if (p.volume[r] > max) max = p.volume[r];
    if (max <= 0) return;
    volumeRows(env, p, x0, maxW, max, right);
  }
  profileLines(env, p, x0, right);
}

function volumeRows(env: DrawEnv, p: import("../indicators/types").Profile, x0: number, maxW: number, max: number, right: boolean): void {
  const { ctx, y } = env;
  for (let r = 0; r < p.volume.length; r++) {
    const v = p.volume[r];
    if (v <= 0) continue;
    const yTop = y(p.low + (r + 1) * p.rowSize);
    const yBot = y(p.low + r * p.rowSize);
    const h = Math.max(1 / env.r, yBot - yTop - (yBot - yTop > 3 ? 1 : 0));
    const w = (v / max) * maxW;
    const wb = (p.buy[r] / v) * w;
    const inVa = r >= p.val && r <= p.vah;
    const xs = right ? env.width - w : x0;
    ctx.fillStyle = tc(inVa ? PROFILE_UP_VA : PROFILE_UP);
    ctx.fillRect(xs, yTop, wb, h);
    ctx.fillStyle = tc(inVa ? PROFILE_DOWN_VA : PROFILE_DOWN);
    ctx.fillRect(xs + wb, yTop, w - wb, h);
  }
}

/** Delta per row (buy - sell) from the left edge, or sells left / buys right of a center line. */
function drawDeltaProfile(env: DrawEnv, p: import("../indicators/types").Profile, x0: number, maxW: number, right: boolean): void {
  const { ctx, y } = env;
  const upC = p.upColor ?? "#26A69A";
  const dnC = p.downColor ?? "#EF5350";
  const n = p.volume.length;
  let max = 0;
  for (let r = 0; r < n; r++) {
    const b = p.buy[r];
    const sv = p.volume[r] - b;
    max = Math.max(max, p.mode === "split" ? Math.max(b, sv) : Math.abs(b - sv));
  }
  if (max <= 0) return;
  const mid = x0 + maxW / 2;
  for (let r = 0; r < n; r++) {
    if (p.volume[r] <= 0) continue;
    const yTop = y(p.low + (r + 1) * p.rowSize);
    const yBot = y(p.low + r * p.rowSize);
    const h = Math.max(1 / env.r, yBot - yTop - (yBot - yTop > 3 ? 1 : 0));
    const inVa = r >= p.val && r <= p.vah;
    const a = inVa ? 0.75 : 0.45;
    const b = p.buy[r];
    const sv = p.volume[r] - b;
    if (p.mode === "split") {
      const half = maxW / 2;
      ctx.fillStyle = tc(alpha(dnC, a));
      ctx.fillRect(mid - (sv / max) * half, yTop, (sv / max) * half, h);
      ctx.fillStyle = tc(alpha(upC, a));
      ctx.fillRect(mid, yTop, (b / max) * half, h);
    } else {
      const d = b - sv;
      const w = (Math.abs(d) / max) * maxW;
      ctx.fillStyle = tc(alpha(d >= 0 ? upC : dnC, a));
      ctx.fillRect(right ? env.width - w : x0, yTop, w, h);
    }
  }
  if (p.mode === "split") {
    ctx.fillStyle = tc(alpha("#B2B5BE", 0.4));
    ctx.fillRect(mid - 0.5, y(p.low + n * p.rowSize), 1, y(p.low) - y(p.low + n * p.rowSize));
  }
}

function profileLines(env: DrawEnv, p: import("../indicators/types").Profile, x0: number, right: boolean): void {
  const { ctx, ts, y } = env;
  const xEnd = right ? env.width : ts.indexToX(p.i2) + ts.barSpacing / 2;
  const xStart = right ? x0 : x0;
  const lineAt = (row: number, edge: "mid" | "top" | "bottom", color: string, width: number) => {
    const price = p.low + (edge === "top" ? row + 1 : edge === "bottom" ? row : row + 0.5) * p.rowSize;
    const yy = y(price);
    ctx.strokeStyle = tc(color);
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(xStart, yy);
    ctx.lineTo(xEnd, yy);
    ctx.stroke();
  };
  if (p.showVa) {
    lineAt(p.vah, "top", "rgba(41, 98, 255, 0.7)", 1);
    lineAt(p.val, "bottom", "rgba(41, 98, 255, 0.7)", 1);
  }
  if (p.showPoc) lineAt(p.poc, "mid", "#FF5252", 1.5);
}
