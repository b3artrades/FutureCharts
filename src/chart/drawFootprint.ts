/**
 * Footprint chart type: each bar's buy and sell volume at every price row,
 * drawn next to a narrow candle, with the bar's POC, value area and diagonal
 * imbalances. Zoomed out (or before the trade tape starts) bars fall back to
 * plain candles. Bar statistics rows sit along the bottom of the price pane.
 */
import type { BarSeries } from "../data/barSeries";
import { alpha } from "../indicators/util";
import { sessionInfo } from "../indicators/sessions";
import { Rows, fmtDelta, fmtVol, imbalances, mergeRows, profileOf, type Footprint } from "../orderflow/footprint";
import type { SeriesStyle } from "./chartTypes";
import type { PriceScale } from "./priceScale";
import type { ChartTheme } from "./theme";
import type { TimeScale } from "./timeScale";
import { tc } from "./theme";

export interface FootprintEnv {
  ctx: CanvasRenderingContext2D;
  r: number;
  ts: TimeScale;
  ps: PriceScale;
  top: number;
  height: number;
  width: number;
  theme: ChartTheme;
  /** Gets the live (last) bar's imbalance cells and POC after it's drawn, for live highlights. */
  live?: (cells: LiveFootprint) => void;
}

/** The live bar's imbalance cells and POC, with where they were drawn (css px). */
export interface LiveFootprint {
  bar: number;
  /** Row height in ticks: when it changes the rows are different rows. */
  ticks: number;
  imb: { key: string; x: number; y: number; w: number; h: number; color: string }[];
  /** `price` is the row's grid index. */
  poc: { price: number; x: number; y: number; w: number; h: number; color: string } | null;
}

/** Below this bar spacing (px) bars are drawn as candles. */
const MIN_DETAIL_SPACING = 22;
export const FOOTPRINT_SPACING = 90;

const scratch = new Rows();
let bImb = new Uint8Array(64);
let sImb = new Uint8Array(64);

/** 4-step shade by share of the bar's max (like TradingView's footprint). */
function shade(v: number, max: number, color: string): string {
  if (v <= 0 || max <= 0) return alpha(color, 0.05);
  const s = Math.min(4, Math.ceil((v / max) * 4));
  return alpha(color, [0.05, 0.16, 0.3, 0.48, 0.68][s]);
}

export function drawFootprint(env: FootprintEnv, s: BarSeries, from: number, to: number, style: SeriesStyle, fp: Footprint | null): void {
  if (to < from || !s.length) return;
  from = Math.max(0, from);
  to = Math.min(to, s.length - 1);
  const { ctx, ts, ps, top } = env;
  const set = style.settings;
  const y = (p: number) => top + ps.priceToY(p);
  const spacing = ts.barSpacing;
  const ticks = fp ? fp.rowTicks(String(set.rowMode ?? "Auto"), Number(set.rowTicks ?? 4)) : 1;
  const rowPx = fp ? Math.abs(y(0) - y(ticks * fp.tickSize)) : 0;
  const detail = !!fp && spacing >= MIN_DETAIL_SPACING && rowPx >= 2;
  const mode = String(set.mode ?? "Bid × Ask");
  const ratio = Number(set.imb ?? 300) / 100;
  const buyC = tc(String(set.buy ?? "#26A69A"));
  const sellC = tc(String(set.sell ?? "#EF5350"));
  const buyImbC = tc(String(set.buyImb ?? "#00E676"));
  const sellImbC = tc(String(set.sellImb ?? "#FF1744"));
  const pocC = tc(String(set.pocColor ?? "#FFD600"));
  const showImb = set.showImb !== false;
  const showPoc = set.poc !== false;
  const showVa = set.va !== false;
  const textC = env.theme.textStrong;
  const fs = Math.max(7, Math.min(12, Math.floor(rowPx * 0.72)));
  ctx.save();
  ctx.textBaseline = "middle";

  for (let i = from; i <= to; i++) {
    const x = ts.indexToX(i);
    const up = s.close[i] >= s.open[i];
    const candleC = up ? style.up : style.down;
    if (!detail || !mergeRows(fp!, i, ticks, scratch)) {
      candle(ctx, x, Math.max(1, Math.round(spacing * 0.7)), y(s.open[i]), y(s.high[i]), y(s.low[i]), y(s.close[i]), candleC);
      continue;
    }
    const rows = scratch;
    const W = Math.max(8, spacing * 0.94 - 2);
    const xL = x - W / 2;
    const cw = Math.max(3, Math.min(9, W * 0.1));
    candle(ctx, xL + cw / 2, cw, y(s.open[i]), y(s.high[i]), y(s.low[i]), y(s.close[i]), candleC);
    const cx0 = xL + cw + 3;
    const cx1 = xL + W;
    const cellW = cx1 - cx0;
    if (cellW < 4) continue;
    if (bImb.length < rows.n) {
      bImb = new Uint8Array(rows.n * 2);
      sImb = new Uint8Array(rows.n * 2);
    }
    if (showImb) imbalances(rows, ratio, 0, bImb, sImb);
    else {
      bImb.fill(0, 0, rows.n);
      sImb.fill(0, 0, rows.n);
    }
    let maxSide = 0;
    let maxVol = 0;
    let maxD = 0;
    for (let j = 0; j < rows.n; j++) {
      maxSide = Math.max(maxSide, rows.buy[j], rows.sell[j]);
      maxVol = Math.max(maxVol, rows.buy[j] + rows.sell[j]);
      maxD = Math.max(maxD, Math.abs(rows.buy[j] - rows.sell[j]));
    }
    const half = cellW / 2;
    const showText = rowPx >= 9;
    const prof = profileOf(rows);
    ctx.font = `${fs}px ${env.theme.font}`;
    for (let j = 0; j < rows.n; j++) {
      const yT = y(rows.up(j));
      const yB = y(rows.dn(j));
      const gap = yB - yT > 5 ? 1 : 0;
      const h = Math.max(1, yB - yT - gap);
      const b = rows.buy[j];
      const sv = rows.sell[j];
      const ym = (yT + yB) / 2;
      if (mode === "Delta") {
        const d = b - sv;
        ctx.fillStyle = shade(Math.abs(d), maxD, d >= 0 ? buyC : sellC);
        ctx.fillRect(cx0, yT, cellW, h);
        if (showText && b + sv > 0) fitText(ctx, fmtDelta(d), cx0 + cellW / 2, ym, cellW - 2, "center", textC);
      } else if (mode === "Profile") {
        const v = b + sv;
        if (v > 0) {
          const inVa = j >= prof.va0 && j <= prof.va1;
          ctx.fillStyle = j === prof.poc ? alpha(pocC, 0.7) : alpha(env.theme.text, inVa ? 0.42 : 0.22);
          ctx.fillRect(cx0, yT, (v / maxVol) * cellW, h);
        }
        if (showText && v > 0) fitText(ctx, fmtVol(v), cx1 - 2, ym, cellW - 2, "right", textC);
      } else if (mode === "Volume") {
        const v = b + sv;
        ctx.fillStyle = alpha(env.theme.text, 0.06);
        ctx.fillRect(cx0, yT, cellW, h);
        if (v > 0) {
          const w = (v / maxVol) * cellW;
          ctx.fillStyle = alpha(buyC, 0.5);
          ctx.fillRect(cx0, yT, (w * b) / v, h);
          ctx.fillStyle = alpha(sellC, 0.5);
          ctx.fillRect(cx0 + (w * b) / v, yT, (w * sv) / v, h);
        }
        if (showText && v > 0) fitText(ctx, fmtVol(v), cx1 - 2, ym, cellW - 2, "right", textC);
      } else {
        // Bid × Ask: shaded cells, imbalance cells solid with bold white text.
        // Imbalance only: only imbalance cells are colored. Ladder: no fills, imbalances as bold colored text.
        const ladder = mode === "Ladder";
        const imbOnly = mode === "Bid × Ask (imbalance only)";
        if (!ladder) {
          const sFill = sImb[j] ? alpha(sellImbC, 0.62) : imbOnly ? alpha(env.theme.text, 0.05) : shade(sv, maxSide, sellC);
          const bFill = bImb[j] ? alpha(buyImbC, 0.5) : imbOnly ? alpha(env.theme.text, 0.05) : shade(b, maxSide, buyC);
          ctx.fillStyle = sFill;
          ctx.fillRect(cx0, yT, half - 0.5, h);
          ctx.fillStyle = bFill;
          ctx.fillRect(cx0 + half + 0.5, yT, half - 0.5, h);
        }
        if (showText) {
          const sCol = sImb[j] ? (ladder ? sellImbC : "#FFFFFF") : textC;
          const bCol = bImb[j] ? (ladder ? buyImbC : "#FFFFFF") : textC;
          ctx.font = `${sImb[j] ? "700 " : ""}${fs}px ${env.theme.font}`;
          fitText(ctx, fmtVol(sv), cx0 + half - 3, ym, half - 4, "right", sCol);
          ctx.font = `${bImb[j] ? "700 " : ""}${fs}px ${env.theme.font}`;
          fitText(ctx, fmtVol(b), cx0 + half + 3, ym, half - 4, "left", bCol);
        }
      }
    }
    if (env.live && i === s.length - 1) {
      const imb: LiveFootprint["imb"] = [];
      if (showImb && mode !== "Delta" && mode !== "Profile" && mode !== "Volume") {
        for (let j = 0; j < rows.n; j++) {
          const yT = y(rows.up(j));
          const hh = Math.max(1, y(rows.dn(j)) - yT);
          if (sImb[j]) imb.push({ key: `s${rows.k0 + j}`, x: cx0, y: yT, w: half, h: hh, color: sellImbC });
          if (bImb[j]) imb.push({ key: `b${rows.k0 + j}`, x: cx0 + half, y: yT, w: half, h: hh, color: buyImbC });
        }
      }
      let poc: LiveFootprint["poc"] = null;
      if (showPoc && rows.n) {
        const yT = y(rows.up(prof.poc));
        poc = { price: rows.k0 + prof.poc, x: cx0, y: yT, w: cellW, h: Math.max(1, y(rows.dn(prof.poc)) - yT), color: pocC };
      }
      env.live({ bar: i, ticks, imb, poc });
    }
    if (showPoc || showVa) {
      const pr = prof;
      if (showVa && rows.n > 1) {
        ctx.fillStyle = alpha(env.theme.text, 0.55);
        ctx.fillRect(cx0 - 2.5, y(rows.up(pr.va1)), 1.5, y(rows.dn(pr.va0)) - y(rows.up(pr.va1)));
      }
      if (showPoc) {
        const yT = y(rows.up(pr.poc));
        const yB = y(rows.dn(pr.poc));
        ctx.strokeStyle = pocC;
        ctx.lineWidth = 1.5;
        ctx.strokeRect(cx0 + 0.75, yT + 0.75, cellW - 1.5, Math.max(1, yB - yT - 1.5));
      }
    }
  }
  ctx.restore();
}

function candle(ctx: CanvasRenderingContext2D, x: number, w: number, yo: number, yh: number, yl: number, yc: number, color: string): void {
  ctx.fillStyle = color;
  const xw = Math.round(x) - 0.5;
  ctx.fillRect(xw, yh, 1, Math.max(1, yl - yh));
  const top = Math.min(yo, yc);
  const bw = Math.max(1, w);
  ctx.fillRect(x - bw / 2, top, bw, Math.max(1, Math.abs(yc - yo)));
}

function fitText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, maxW: number, align: CanvasTextAlign, color: string): void {
  if (maxW < 6 || ctx.measureText(text).width > maxW) return;
  ctx.textAlign = align;
  ctx.fillStyle = color;
  ctx.fillText(text, x, y + 0.5);
}

// ---------------------------------------------------------------- bar statistics

interface StatRow {
  id: string;
  label: string;
  kind: "volume" | "delta" | "pct";
  value(i: number): number;
}

export const STAT_ROW_H = 16;

function statRows(s: BarSeries, style: SeriesStyle, fp: Footprint | null): StatRow[] {
  const set = style.settings;
  const vol = (i: number) => s.volume[i];
  // Bars from history candles have no buy / sell split: their delta rows stay blank.
  const delta = (i: number) => (s.deltaKnown(i) ? 2 * s.buyVolume[i] - s.volume[i] : NaN);
  const rows: StatRow[] = [];
  const add = (key: string, def: boolean, row: StatRow) => {
    if (set[key] === undefined ? def : Boolean(set[key])) rows.push(row);
  };
  add("stVol", true, { id: "vol", label: "Volume", kind: "volume", value: vol });
  add("stDelta", true, { id: "delta", label: "Delta", kind: "delta", value: delta });
  add("stDeltaPct", true, { id: "dpct", label: "Delta %", kind: "pct", value: (i) => (vol(i) > 0 ? (100 * delta(i)) / vol(i) : 0) });
  add("stDeltaChg", true, { id: "dchg", label: "Delta change", kind: "delta", value: (i) => (i > 0 ? delta(i) - delta(i - 1) : NaN) });
  add("stMaxD", false, { id: "dmax", label: "Max delta", kind: "delta", value: (i) => (fp?.has(i) ? fp.dMax[i] : NaN) });
  add("stMinD", false, { id: "dmin", label: "Min delta", kind: "delta", value: (i) => (fp?.has(i) ? fp.dMin[i] : NaN) });
  if (set.stCum) {
    const info = sessionInfo(s);
    const cum = new Float64Array(s.length);
    let acc = 0;
    for (let i = 0; i < s.length; i++) {
      if (i > 0 && info.sessionId[i] !== info.sessionId[i - 1]) acc = 0;
      const d = delta(i);
      if (d === d) acc += d;
      cum[i] = d === d ? acc : NaN;
    }
    rows.push({ id: "cum", label: "Cum. delta", kind: "delta", value: (i) => cum[i] });
  }
  add("stBuy", false, { id: "buy", label: "Buy", kind: "volume", value: (i) => (s.deltaKnown(i) ? s.buyVolume[i] : NaN) });
  add("stSell", false, { id: "sell", label: "Sell", kind: "volume", value: (i) => (s.deltaKnown(i) ? s.volume[i] - s.buyVolume[i] : NaN) });
  return rows;
}

/** Height (px) the statistics rows take at the bottom of the price pane. */
export function footprintStatsHeight(style: SeriesStyle): number {
  if (style.kind !== "footprint") return 0;
  const set = style.settings;
  const keys: [string, boolean][] = [
    ["stVol", true],
    ["stDelta", true],
    ["stDeltaPct", true],
    ["stDeltaChg", true],
    ["stMaxD", false],
    ["stMinD", false],
    ["stCum", false],
    ["stBuy", false],
    ["stSell", false],
  ];
  const n = keys.filter(([k, d]) => (set[k] === undefined ? d : Boolean(set[k]))).length;
  return n ? n * STAT_ROW_H + 2 : 0;
}

export function drawFootprintStats(env: FootprintEnv, s: BarSeries, from: number, to: number, style: SeriesStyle, fp: Footprint | null): void {
  const rows = statRows(s, style, fp);
  if (!rows.length || !s.length) return;
  from = Math.max(0, from);
  to = Math.min(to, s.length - 1);
  const { ctx, ts, theme } = env;
  const set = style.settings;
  const buyC = tc(String(set.buy ?? "#26A69A"));
  const sellC = tc(String(set.sell ?? "#EF5350"));
  const h = rows.length * STAT_ROW_H + 2;
  const y0 = env.top + env.height - h;
  const spacing = ts.barSpacing;
  ctx.save();
  ctx.fillStyle = alpha(theme.background, 0.94);
  ctx.fillRect(0, y0, env.width, h);
  ctx.fillStyle = theme.border;
  ctx.fillRect(0, y0, env.width, 1);
  const showText = spacing >= 26;
  ctx.font = `${Math.min(11, Math.max(8, Math.floor(spacing / 5)))}px ${theme.font}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "center";
  rows.forEach((row, k) => {
    const yT = y0 + 2 + k * STAT_ROW_H;
    const vals = new Float64Array(Math.max(0, to - from + 1));
    let max = 0;
    for (let i = from; i <= to; i++) {
      const v = row.value(i);
      vals[i - from] = v;
      if (v === v && Math.abs(v) > max) max = Math.abs(v);
    }
    for (let i = from; i <= to; i++) {
      const v = vals[i - from];
      if (v !== v) continue;
      const x = ts.indexToX(i);
      const w = Math.max(1, spacing - (spacing > 6 ? 1 : 0));
      const share = row.kind === "pct" ? Math.min(1, Math.abs(v) / 100) : max > 0 ? Math.abs(v) / max : 0;
      const base = row.kind === "volume" ? theme.text : v >= 0 ? buyC : sellC;
      ctx.fillStyle = alpha(base, 0.08 + 0.5 * share);
      ctx.fillRect(x - w / 2, yT, w, STAT_ROW_H - 1);
      if (showText) {
        const text = row.kind === "pct" ? `${v > 0 ? "+" : ""}${v.toFixed(0)}%` : row.kind === "delta" ? fmtDelta(v) : fmtVol(v);
        if (ctx.measureText(text).width <= w - 2) {
          ctx.fillStyle = theme.textStrong;
          ctx.fillText(text, x, yT + STAT_ROW_H / 2);
        }
      }
    }
  });
  // Row labels on the left.
  ctx.font = `11px ${theme.font}`;
  ctx.textAlign = "left";
  const lw = Math.max(...rows.map((r) => ctx.measureText(r.label).width)) + 12;
  ctx.fillStyle = alpha(theme.background, 0.9);
  ctx.fillRect(0, y0 + 1, lw, h - 1);
  ctx.fillStyle = theme.text;
  rows.forEach((row, k) => ctx.fillText(row.label, 6, y0 + 2 + k * STAT_ROW_H + STAT_ROW_H / 2));
  ctx.restore();
}
