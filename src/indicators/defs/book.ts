/**
 * Order book tools, from the book rebuilt out of MBO data (Databento replay):
 * liquidity heatmap, depth histogram (DOM), book imbalance, large resting
 * orders and icebergs. Snapshots are 1 second apart (top 20 levels per side);
 * each one describes the book at the end of its second and holds until the
 * next one, so per-bar values are time-weighted.
 */
import { clock } from "../../clock";
import { EMPTY_LEVEL, deepRows, fullBook, ladderBook, type DepthBook } from "../../data/depth";
import { HEAT_THEMES, drawLegend, drawLevelGrid, makeLevelOf, rampColor } from "../heat";
import type { ComputeContext, IndicatorDef, InputDef, Line, Marker } from "../types";
import { COMBINE_OPTIONS, COMBINE_TIP, combineMode, ordersIn } from "../../orderflow/footprint";
import type { DrawEnv } from "../../chart/drawIndicators";
import { STOCK_BUBBLE_SELL, bubbleSell, chartTheme, tc } from "../../chart/theme";
import { memo } from "../incremental";
import { alpha, bool, num, str } from "../util";

const CAT = "Order book";
const BID = "#26A69A";
const ASK = "#EF5350";

const i = (id: string, label: string, def: number, min = 0, max = 1e9, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "int", default: def, min, max, ...extra });
const f = (id: string, label: string, def: number, min = 0, max = 1e9, step = 0.1, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "float", default: def, min, max, step, ...extra });
const b = (id: string, label: string, def: boolean, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "bool", default: def, ...extra });
const s = (id: string, label: string, def: string, options: string[], extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "select", default: def, options, ...extra });
const c = (id: string, label: string, def: string, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "color", default: def, ...extra });

function needDepth(ctx: ComputeContext): DepthBook {
  const d = ctx.depth();
  if (!d) throw new Error("Needs order book data: open a Databento MBO replay");
  return d;
}

/** Last bar starting at or before t (-1 before the first bar). */
function barAt(ctx: ComputeContext, t: number): number {
  const time = ctx.bars.time;
  let lo = 0;
  let hi = ctx.n;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (time[m] <= t) lo = m + 1;
    else hi = m;
  }
  return lo - 1;
}

/** First snapshot at or after t. */
function snapAt(d: { time: Float64Array; length: number }, t: number): number {
  let lo = 0;
  let hi = d.length;
  while (lo < hi) {
    const m = (lo + hi) >> 1;
    if (d.time[m] < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Calls back for each snapshot in force during bar k, with the seconds it held inside the bar. */
function holdingsInBar(ctx: ComputeContext, d: { time: Float64Array; length: number }, k: number, cb: (snap: number, w: number) => void): void {
  const n = ctx.n;
  if (!d.length || k < 0 || k >= n) return;
  const tfSec = ctx.tf.nonTime ? Infinity : ctx.tf.seconds;
  const time = ctx.bars.time;
  const barEnd = (q: number) => Math.min(q + 1 < n ? time[q + 1] : Infinity, time[q] + tfSec);
  const start = time[k];
  const end = barEnd(k);
  const endAll = Math.min(barEnd(n - 1), d.time[d.length - 1] + 1 + (Number.isFinite(tfSec) ? tfSec : 60));
  // Snapshot s holds from time[s] + 1 to time[s + 1] + 1.
  for (let sn = Math.max(0, snapAt(d, start) - 1); sn < d.length && d.time[sn] + 1 < end; sn++) {
    const a = Math.max(start, d.time[sn] + 1);
    const z = Math.min(end, sn + 1 < d.length ? d.time[sn + 1] + 1 : endAll);
    if (z > a) cb(sn, z - a);
  }
}

// ---------------------------------------------------------------- liquidity heatmap

/**
 * Deep-book bands are split into at most this many heatmap rows. Finer rows only spread the same
 * band thinner: on BTC-USD ($0.01 ticks, $10 bands over ±3%) rows of one tick made half a million
 * rows per column, rebuilt for the live bar on every update and read on every frame.
 */
const DEEP_SPLIT = 10;

/** One bar's resting size per row, rows lo .. lo + v.length - 1 (0 = nothing there). */
interface HeatCol {
  lo: number;
  v: Float32Array;
}

function packCol(m: Map<number, number>): HeatCol | null {
  let lo = Infinity;
  let hi = -Infinity;
  for (const r of m.keys()) {
    if (r < lo) lo = r;
    if (r > hi) hi = r;
  }
  if (lo > hi) return null;
  const v = new Float32Array(hi - lo + 1);
  for (const [r, x] of m) v[r - lo] = x;
  return { lo, v };
}

const heatmapDef: IndicatorDef = {
  id: "liquidity-heatmap",
  name: "Liquidity Heatmap",
  short: "Liquidity",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("range", "Book range", "Full depth", ["Full depth", "Top 20 levels"], {
      group: "Book",
      tooltip: "Full depth: the book well away from price (CME replays: within 100 points, every 10 s; live crypto: within about 3%, every 5 s, in price bands). Top 20 levels: the 1-second snapshots only (about 5 points each side on NQ).",
    }),
    s("agg", "Per bar", "Average", ["Average", "Max", "Last"], { group: "Book", tooltip: "Average: resting size weighted by how long it stood during the bar. Max: the largest size seen. Last: the book at the bar's close." }),
    i("rowTicks", "Ticks per row", 1, 1, 100, { group: "Book", tooltip: "Rows are also merged on screen (keeping the largest) so each is at least 3 pixels tall. Where the deep book comes in wide price bands (live crypto), rows are at least a tenth of a band." }),
    i("cols", "Columns (bars)", 1500, 50, 20000, { group: "Book", tooltip: "How many recent bars get a column." }),
    s("theme", "Color Theme", "Thermal", HEAT_THEMES, { group: "Colors" }),
    f("floor", "Hide levels under (× typical)", 2, 0, 50, 0.5, {
      group: "Colors",
      tooltip: "Typical = the median resting size on screen. Levels smaller than this multiple of it aren't drawn, so ordinary liquidity stays dark and real size stands out. 0 shows everything.",
    }),
    f("clip", "Brightest at (percentile)", 99.5, 50, 100, 0.5, { group: "Colors", tooltip: "Levels at or above this percentile of the visible liquidity get the brightest color, so a few huge orders don't dim everything else." }),
    i("intensity", "Intensity", 0, -100, 100, { group: "Colors", step: 10, tooltip: "Higher: more levels reach the brightest colors." }),
    i("transp", "Transparency %", 10, 0, 100, { group: "Colors", step: 5 }),
    s("behind", "Behind candles", "Dim", ["Show", "Dim", "Clear"], { group: "Colors", tooltip: "Dim or clear the heatmap inside each bar's range so the candles stay readable." }),
    b("legend", "Show color legend", true, { group: "Colors" }),
    b("dots", "Trade dots", true, { group: "Trade dots", tooltip: "Aggressive orders as bubbles at the time and price they traded: size = order size, color = side." }),
    i("dotMin", "Min order (contracts)", 5, 1, 100000, { group: "Trade dots" }),
    f("dotScale", "Dot size", 1, 0.2, 5, 0.1, { group: "Trade dots" }),
    s("combine", "Combine prints", "Auto", COMBINE_OPTIONS, { group: "Trade dots", tooltip: COMBINE_TIP }),
    c("dotBuy", "Buy dots", "#00E676", { group: "Trade dots" }),
    c("dotSell", "Sell dots", STOCK_BUBBLE_SELL, { group: "Trade dots", tooltip: "A pink red by default, so sell dots stand out on red candles (each theme picks its own shade)." }),
  ],
  compute: (ctx, inp) => {
    const d = needDepth(ctx);
    const L = d.levels;
    const agg = str(inp, "agg");
    const fromBar = Math.max(0, ctx.n - num(inp, "cols"));
    // One column per bar (row -> size), kept once the bar has closed.
    const deep = str(inp, "range") === "Full depth" ? d.deep : undefined;
    // Ticks per row: the setting, or a tenth of a deep band if that's coarser (live crypto).
    const rt = Math.max(1, num(inp, "rowTicks"), deep?.step ? Math.floor(deep.step / DEEP_SPLIT) : 1);
    const m = memo(ctx, "liquidity-heatmap", { agg, rt, deep: !!deep });
    /** Calls back for each row deep snapshot sn covers: (row, size). */
    const scanDeep = (sn: number, cb: (row: number, v: number) => void) => {
      // A band wider than a row gives each row the share of it the row overlaps.
      deepRows(deep!, sn, (p, n, v) => {
        const r0 = Math.floor(p / rt);
        const r1 = Math.floor((p + n - 1) / rt);
        if (r0 === r1) return cb(r0, v);
        for (let r = r0; r <= r1; r++) cb(r, (v * (Math.min(p + n, (r + 1) * rt) - Math.max(p, r * rt))) / n);
      });
    };
    /**
     * Adds the deep book (10 s snapshots) for the time each row was outside the 1-second
     * snapshots' top levels during bar k. `cover`: [lowest row, highest row, seconds] per
     * 1-second snapshot; nearWsum: their total seconds.
     */
    const addDeep = (col: Map<number, number>, k: number, cover: [number, number, number][], nearWsum: number, lastLo: number, lastHi: number) => {
      const dcol = new Map<number, number>();
      let wsum = 0;
      let last = -1;
      holdingsInBar(ctx, deep!, k, (sn, w) => {
        wsum += w;
        last = sn;
        if (agg === "Max") scanDeep(sn, (r, v) => dcol.set(r, Math.max(dcol.get(r) ?? 0, v)));
        else if (agg === "Average") scanDeep(sn, (r, v) => dcol.set(r, (dcol.get(r) ?? 0) + v * w));
      });
      if (last < 0) return;
      if (agg === "Last") {
        scanDeep(last, (r, v) => {
          if (r < lastLo || r > lastHi) dcol.set(r, (dcol.get(r) ?? 0) + v);
        });
        for (const [r, v] of dcol) col.set(r, v);
        return;
      }
      // Seconds each row was covered by the near book: sweep over sorted range edges.
      const ev: [number, number][] = [];
      for (const [lo, hi, w] of cover) ev.push([lo, w], [hi + 1, -w]);
      ev.sort((a, z) => a[0] - z[0]);
      const rows = [...dcol.keys()].sort((a, z) => a - z);
      let e = 0;
      let cov = 0;
      for (const r of rows) {
        while (e < ev.length && ev[e][0] <= r) cov += ev[e++][1];
        const uncovered = nearWsum > 0 ? 1 - cov / nearWsum : 1;
        if (uncovered <= 1e-6) continue;
        const v = dcol.get(r)!;
        if (agg === "Max") col.set(r, Math.max(col.get(r) ?? 0, v));
        else col.set(r, (col.get(r) ?? 0) + (v / wsum) * uncovered);
      }
    };
    const cols: (HeatCol | null)[] = new Array(ctx.n).fill(null);
    for (let k = fromBar; k < ctx.n; k++) {
      cols[k] = m.bar(k, () => {
        // Near book (1 s snapshots, top levels): Max -> largest; Average -> size x seconds.
        const col = new Map<number, number>();
        // Rows each snapshot covered, and for how long (the deep book fills the rest).
        const cover: [number, number, number][] = [];
        let wsum = 0;
        let last = -1;
        const scanNear = (sn: number, cb: (row: number, v: number) => void) => {
          for (const [off, sz, sign] of [
            [d.bidOff, d.bidSz, -1],
            [d.askOff, d.askSz, 1],
          ] as const) {
            for (let q = 0; q < L; q++) {
              const o = off[sn * L + q];
              if (o !== EMPTY_LEVEL) cb(Math.floor((d.base[sn] + sign * o) / rt), sz[sn * L + q]);
            }
          }
        };
        let lastLo = Infinity;
        let lastHi = -Infinity;
        holdingsInBar(ctx, d, k, (sn, w) => {
          wsum += w;
          last = sn;
          let lo = Infinity;
          let hi = -Infinity;
          scanNear(sn, (row, v) => {
            if (row < lo) lo = row;
            if (row > hi) hi = row;
            if (agg === "Max") col.set(row, Math.max(col.get(row) ?? 0, v));
            else if (agg === "Average") col.set(row, (col.get(row) ?? 0) + v * w);
          });
          if (lo <= hi) cover.push([lo, hi, w]);
          lastLo = lo;
          lastHi = hi;
        });
        if (last < 0) return null;
        if (agg === "Last") scanNear(last, (row, v) => col.set(row, (col.get(row) ?? 0) + v));
        else if (agg === "Average") for (const [r, v] of col) col.set(r, v / wsum);
        if (deep) addDeep(col, k, cover, wsum, lastLo, lastHi);
        return packCol(col);
      });
    }
    // Trade dots: aggressor orders per bar, kept once the bar closes.
    type Dot = { t: number; price: number; size: number; buy: boolean };
    const fp = bool(inp, "dots") ? ctx.footprint() : null;
    const dots: (Dot[] | null)[] = new Array(ctx.n).fill(null);
    if (fp) {
      const cm = combineMode(fp, str(inp, "combine"));
      const dm = memo(ctx, "liquidity-dots", { min: num(inp, "dotMin"), mode: cm.mode, gap: cm.gapMs ?? 0 });
      for (let k = Math.max(fromBar, fp.firstBar); k < Math.min(ctx.n, fp.length); k++) {
        dots[k] = dm.bar(k, () => {
          const out: Dot[] = [];
          ordersIn(fp, k, cm.mode, cm.gapMs === -1 ? 5 : (cm.gapMs ?? 0), (o) => {
            if (o.size >= num(inp, "dotMin")) out.push({ t: o.time, price: o.price, size: o.size, buy: o.side > 0 });
          });
          return out;
        });
      }
    }
    const tfSec = ctx.tf.nonTime ? 0 : ctx.tf.seconds;
    const drawDots = (env: DrawEnv) => {
      const g = env.ctx;
      const from = Math.max(env.from, fromBar);
      const to = Math.min(env.to, ctx.n - 1);
      const sc = num(inp, "dotScale");
      const buyC = tc(str(inp, "dotBuy"));
      const sellC = tc(bubbleSell(str(inp, "dotSell")));
      // Dark halo under each rim: bubbles stay apart from candles of their color and from each other.
      const halo = alpha(chartTheme().background, 0.85);
      const last = ctx.n - 1;
      const bigDot = 2 * num(inp, "dotMin");
      g.save();
      for (let k = from; k <= to; k++) {
        const list = dots[k];
        if (!list) continue;
        const x0 = env.ts.indexToX(k);
        const sp = env.ts.barSpacing;
        for (const o of list) {
          // Placed at its time inside the bar on time-based charts.
          const frac = tfSec > 0 ? Math.min(1, Math.max(0, (o.t - ctx.bars.time[k]) / tfSec)) : 0.5;
          const x = x0 + (frac - 0.5) * sp * 0.9;
          const rad = Math.max(2, Math.min(40, Math.sqrt(o.size) * 1.6 * sc));
          const col = o.buy ? buyC : sellC;
          g.fillStyle = alpha(col, 0.5);
          g.beginPath();
          g.arc(x, env.y(o.price), rad, 0, Math.PI * 2);
          g.fill();
          g.strokeStyle = halo;
          g.lineWidth = 3;
          g.stroke();
          g.strokeStyle = alpha(col, 0.95);
          g.lineWidth = 1.5;
          g.stroke();
          // Big ones on the live bar ripple when they appear (Big print effects).
          if (k === last && o.size >= bigDot) env.pop?.(`d|${o.t}|${o.price}|${o.buy}`, x, env.y(o.price), rad, col);
        }
      }
      g.restore();
    };
    const LEVELS = 48;
    // Colors: faint levels fade out instead of painting the background; a second,
    // dimmed copy (levels LEVELS..2*LEVELS-1) is used inside the candles' range.
    const theme = str(inp, "theme");
    const opaque = 1 - num(inp, "transp") / 100;
    const colors = new Uint8ClampedArray(LEVELS * 8);
    for (let l = 0; l < LEVELS; l++) {
      const t = (l + 0.5) / LEVELS;
      const [r, g, bl] = rampColor(theme, 0.15 + 0.85 * t);
      const a = Math.round(255 * opaque * Math.min(1, 0.3 + 1.1 * t));
      colors.set([r, g, bl, a], l * 4);
      colors.set([r, g, bl, Math.round(a * 0.3)], (l + LEVELS) * 4);
    }
    const levelOf = makeLevelOf(LEVELS, 0, num(inp, "intensity"));
    const rowH = rt * d.tickSize;
    const behind = str(inp, "behind");
    let legend: [number, number] | null = null;
    return {
      draw: {
        below: (env) => {
          legend = null;
          const from = Math.max(env.from, fromBar);
          const to = Math.min(env.to, ctx.n - 1);
          let lo = Infinity;
          let hi = -Infinity;
          for (let k = from; k <= to; k++) {
            const m = cols[k];
            if (!m) continue;
            if (m.lo < lo) lo = m.lo;
            if (m.lo + m.v.length - 1 > hi) hi = m.lo + m.v.length - 1;
          }
          if (lo > hi) return;
          // Only the rows on screen (prices fall as y grows).
          const bottom = env.top + env.height;
          while (lo <= hi && env.y((lo + 1) * rowH) > bottom) lo++;
          while (hi >= lo && env.y(hi * rowH) < env.top) hi--;
          if (lo > hi) return;
          // Typical size (median) and the brightest-color size (percentile) of what's on screen.
          const total = (hi - lo + 1) * (to - from + 1);
          const stride = Math.max(1, Math.floor(total / 150_000));
          const vals: number[] = [];
          let c = 0;
          for (let k = from; k <= to; k++) {
            const m = cols[k];
            if (!m) continue;
            // Only the rows on screen.
            const z = Math.min(hi, m.lo + m.v.length - 1);
            for (let r = Math.max(lo, m.lo); r <= z; r++) {
              const v = m.v[r - m.lo];
              if (v > 0 && c++ % stride === 0) vals.push(v);
            }
          }
          if (!vals.length) return;
          const sorted = Float64Array.from(vals).sort();
          const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
          const floorV = num(inp, "floor") * pct(0.5);
          let top = pct(num(inp, "clip") / 100) || 1;
          if (top <= floorV) top = floorV * 1.5 || 1;
          // Merge rows so each is at least 3 px (largest wins), aligned to fixed prices so panning doesn't shimmer.
          const rowPx = Math.abs(env.y(0) - env.y(rowH)) || 1;
          const f = Math.max(1, Math.ceil(3 / rowPx), Math.ceil((hi - lo + 1) / 1500));
          const g0 = Math.floor(lo / f);
          const rows = Math.floor(hi / f) - g0 + 1;
          const width = to - from + 1;
          const level = new Int16Array(rows * width).fill(-1);
          for (let k = from; k <= to; k++) {
            const m = cols[k];
            if (!m) continue;
            const bh = env.bars.high[k];
            const bl = env.bars.low[k];
            const z = Math.min(hi, m.lo + m.v.length - 1);
            for (let r = Math.max(lo, m.lo); r <= z; r++) {
              const v = m.v[r - m.lo];
              if (v < floorV || v <= 0) continue;
              const inBar = (r + 1) * rowH > bl && r * rowH < bh;
              if (inBar && behind === "Clear") continue;
              let l = levelOf(Math.max(1e-6, Math.min(1, (v - floorV) / (top - floorV))));
              if (l < 0) continue;
              if (inBar && behind === "Dim") l += LEVELS;
              const at = (Math.floor(r / f) - g0) * width + (k - from);
              // Largest wins (a dimmed cell loses to a full one of the same strength).
              if (level[at] < 0 || l % LEVELS > level[at] % LEVELS) level[at] = l;
            }
          }
          drawLevelGrid(env, { i0: from, cols: width, rows, lo: g0 * f * rowH, rowH: rowH * f, level }, colors);
          legend = [floorV, top];
        },
        above: (env) => {
          if (fp) drawDots(env);
          if (bool(inp, "legend") && legend) drawLegend(env, colors, LEVELS, `Resting size (${agg.toLowerCase()})`, `${Math.round(legend[0])}`, `${Math.round(legend[1])}+`);
        },
      },
    };
  },
};

// ---------------------------------------------------------------- depth histogram (DOM)

const domDef: IndicatorDef = {
  id: "depth-histogram",
  name: "Depth Histogram (DOM)",
  short: "DOM",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    i("width", "Width (% of chart)", 18, 5, 60),
    b("sizes", "Show sizes", true),
    b("cumulative", "Cumulative depth", false, { tooltip: "Each level shows the total size from the best price out to that level." }),
    s("range", "Book range", "Full depth", ["Full depth", "Top 20 levels"], { tooltip: "Full depth: the whole book within 100 points of price (beyond the top 20 levels it updates every 10 seconds). Top 20 levels: the 1-second snapshot only." }),
    c("bid", "Bids", BID),
    c("ask", "Asks", ASK),
  ],
  compute: (ctx, inp) => {
    const d = needDepth(ctx);
    const sn = d.length - 1;
    if (sn < 0) return {};
    const full = str(inp, "range") === "Full depth";
    // Live, full depth: the latest book (every level near price), not the 1-second top 20.
    const book = full && d.ladder ? ladderBook(d) : fullBook(d, sn, full);
    const levels: { price: number; size: number; bid: boolean }[] = [];
    for (const [side, bid] of [
      [book.bid, true],
      [book.ask, false],
    ] as const) {
      let cum = 0;
      for (const [p, v] of side) {
        cum += v;
        levels.push({ price: p * d.tickSize, size: bool(inp, "cumulative") ? cum : v, bid });
      }
    }
    const half = d.tickSize / 2;
    return {
      draw: {
        below: (env) => {
          // Behind the candles, so the latest bars stay readable.
          const { ctx: g } = env;
          const maxW = (env.width * num(inp, "width")) / 100;
          // Bar lengths scale to the largest level on screen.
          let max = 1;
          for (const l of levels) {
            const y = env.y(l.price);
            if (y >= env.top && y <= env.top + env.height) max = Math.max(max, l.size);
          }
          g.save();
          g.font = `10px ${env.font}`;
          g.textBaseline = "middle";
          g.textAlign = "right";
          for (const l of levels) {
            const yT = env.y(l.price + half);
            if (yT > env.top + env.height || env.y(l.price - half) < env.top) continue;
            const yB = env.y(l.price - half);
            const h = Math.max(1, yB - yT - (yB - yT > 4 ? 1 : 0));
            const w = (l.size / max) * maxW;
            g.fillStyle = alpha(tc(str(inp, l.bid ? "bid" : "ask")), 0.55);
            g.fillRect(env.width - w, yT, w, h);
            if (bool(inp, "sizes") && yB - yT >= 9) {
              g.fillStyle = chartTheme().textStrong;
              g.fillText(String(l.size), env.width - Math.max(w, 0) - 3, (yT + yB) / 2);
            }
          }
          g.restore();
        },
      },
    };
  },
};

// ---------------------------------------------------------------- book imbalance

const imbalanceDef: IndicatorDef = {
  id: "book-imbalance",
  name: "Book Imbalance",
  short: "Book Imb",
  category: CAT,
  placement: "pane",
  format: 0,
  inputs: [i("levels", "Levels per side", 5, 1, 20), i("smooth", "Smoothing (EMA bars, 1 = off)", 1, 1, 200)],
  plots: [{ id: "imb", label: "Imbalance %", color: BID, style: "columns" }],
  hlines: [
    { id: "zero", label: "Zero", value: 0, color: "rgba(120,123,134,0.5)" },
    { id: "up", label: "+50", value: 50, color: "rgba(120,123,134,0.35)", dashed: true },
    { id: "dn", label: "-50", value: -50, color: "rgba(120,123,134,0.35)", dashed: true },
  ],
  compute: (ctx, inp) => {
    const d = needDepth(ctx);
    const L = d.levels;
    const N = Math.min(L, num(inp, "levels"));
    // Time-weighted imbalance per bar, kept once the bar has closed.
    const m = memo(ctx, "book-imbalance", { N });
    const first = d.length ? Math.max(0, barAt(ctx, d.time[0])) : ctx.n;
    const out = new Float64Array(ctx.n).fill(NaN);
    const a = 2 / (num(inp, "smooth") + 1);
    let ema = NaN;
    for (let k = first; k < ctx.n; k++) {
      const v = m.bar(k, () => {
        let acc = 0;
        let w = 0;
        holdingsInBar(ctx, d, k, (sn, wt) => {
          let bs = 0;
          let as = 0;
          for (let q = 0; q < N; q++) {
            if (d.bidOff[sn * L + q] !== EMPTY_LEVEL) bs += d.bidSz[sn * L + q];
            if (d.askOff[sn * L + q] !== EMPTY_LEVEL) as += d.askSz[sn * L + q];
          }
          if (bs + as > 0) {
            acc += ((100 * (bs - as)) / (bs + as)) * wt;
            w += wt;
          }
        });
        return w > 0 ? acc / w : NaN;
      });
      if (v !== v) continue;
      ema = ema !== ema || num(inp, "smooth") <= 1 ? v : ema + a * (v - ema);
      out[k] = ema;
    }
    return { plots: { imb: out }, colors: { imb: Array.from(out, (v) => (v >= 0 ? BID : ASK)) } };
  },
};

// ---------------------------------------------------------------- large resting orders

interface Ep {
  price: number;
  bid: boolean;
  t0: number;
  t1: number;
  max: number;
  last: number;
}

const wallsDef: IndicatorDef = {
  id: "large-resting-orders",
  name: "Large Resting Orders",
  short: "Resting",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("mode", "Threshold", "× average level", ["× average level", "Fixed contracts"], { tooltip: "× average level: a level counts when its size is this many times the average size of a book level. Fixed: at least this many contracts." }),
    f("mult", "× average level", 3, 1, 100, 0.5),
    i("fixed", "Fixed contracts", 50, 1, 100000),
    i("minSec", "Min time resting (s)", 10, 1, 3600, { tooltip: "How long the size must stand at the price to be drawn." }),
    s("range", "Book range", "Full depth", ["Full depth", "Top 20 levels"], {
      tooltip: "Full depth: walls anywhere within 100 points of price. Beyond the top 20 levels the book is checked every 10 seconds. Top 20 levels: only the 1-second snapshots (about 5 points each side on NQ); a wall ends when price moves away from it.",
    }),
    i("maxLines", "Max lines", 400, 10, 5000, { tooltip: "Most recent walls kept on the chart (open walls are always drawn)." }),
    b("labels", "Size labels", true),
    c("bid", "Bids", BID),
    c("ask", "Asks", ASK),
  ],
  compute: (ctx, inp) => {
    const d = needDepth(ctx);
    const L = d.levels;
    if (!d.length) return {};
    // Episodes are tracked snapshot by snapshot; the scan resumes where the last run stopped.
    const st = memo(ctx, "large-resting-orders", inp).state as { thr?: number; next?: number; active?: Map<number, Ep>; done?: Ep[]; dsn?: number; dwalls?: [number, number][] };
    // Banded deep books (live crypto) sum many levels per row: no single wall to point at, so only the top levels count.
    const deep = str(inp, "range") === "Full depth" && (d.deep?.step ?? 1) === 1 ? d.deep : undefined;
    let thr = num(inp, "fixed");
    if (str(inp, "mode").startsWith("×")) {
      let sum = 0;
      let cnt = 0;
      for (let sn = 0; sn < d.length; sn += Math.max(1, Math.floor(d.length / 5000))) {
        for (let k = 0; k < L; k++) {
          if (d.bidOff[sn * L + k] !== EMPTY_LEVEL) (sum += d.bidSz[sn * L + k]), cnt++;
          if (d.askOff[sn * L + k] !== EMPTY_LEVEL) (sum += d.askSz[sn * L + k]), cnt++;
        }
      }
      thr = Math.max(2, (cnt ? sum / cnt : 1) * num(inp, "mult"));
    }
    // Sizes are whole contracts, so only the rounded-up threshold matters; when it moves, rescan.
    thr = Math.ceil(thr);
    if (st.thr !== thr) {
      st.thr = thr;
      st.next = undefined;
      st.active = undefined;
      st.done = undefined;
      st.dsn = undefined;
      st.dwalls = undefined;
    }
    const minSec = num(inp, "minSec");
    const active = (st.active ??= new Map<number, Ep>());
    const done = (st.done ??= []);
    const startSnap = st.next ?? Math.max(0, snapAt(d, ctx.bars.time[0]));
    /** Deep book walls in force at time t: [price ticks, size]; recomputed when the deep snapshot changes. */
    const deepWalls = (t: number): [number, number][] => {
      if (!deep) return [];
      let k = st.dsn ?? -1;
      while (k + 1 < deep.length && deep.time[k + 1] + 1 <= t) k++;
      if (k !== st.dsn || !st.dwalls) {
        st.dsn = k;
        const out: [number, number][] = [];
        if (k >= 0) {
          deepRows(deep, k, (p, n, v) => {
            if (v >= thr) out.push([p + Math.floor(n / 2), v]);
          });
        }
        st.dwalls = out;
      }
      return st.dwalls;
    };
    const touch = (p: number, bid: boolean, v: number, t: number, seen: Set<number>) => {
      const key = bid ? p : -p - 1;
      seen.add(key);
      const e = active.get(key);
      if (e) {
        e.t1 = t;
        e.max = Math.max(e.max, v);
        e.last = v;
      } else active.set(key, { price: p, bid, t0: t, t1: t, max: v, last: v });
    };
    for (let sn = startSnap; sn < d.length; sn++) {
      const t = d.time[sn] + 1;
      const seen = new Set<number>();
      // Price range the 1-second snapshot covers: exact there, deep book beyond it.
      let lo = Infinity;
      let hi = -Infinity;
      for (let k = 0; k < L; k++) {
        const ob = d.bidOff[sn * L + k];
        if (ob !== EMPTY_LEVEL) lo = Math.min(lo, d.base[sn] - ob);
        const oa = d.askOff[sn * L + k];
        if (oa !== EMPTY_LEVEL) hi = Math.max(hi, d.base[sn] + oa);
      }
      if (deep) {
        const best = d.base[sn];
        for (const [p, v] of deepWalls(t)) if (p < lo || p > hi) touch(p, p <= best, v, t, seen);
      }
      for (const [off, sz, sign, bid] of [
        [d.bidOff, d.bidSz, -1, true],
        [d.askOff, d.askSz, 1, false],
      ] as const) {
        for (let k = 0; k < L; k++) {
          const o = off[sn * L + k];
          if (o === EMPTY_LEVEL) continue;
          const v = sz[sn * L + k];
          if (v < thr) continue;
          touch(d.base[sn] + sign * o, bid, v, t, seen);
        }
      }
      for (const [key, e] of active) {
        if (seen.has(key)) continue;
        e.t1 = t;
        if (e.t1 - e.t0 >= minSec) done.push(e);
        active.delete(key);
      }
    }
    st.next = Math.max(startSnap, d.length);
    if (done.length > 4 * num(inp, "maxLines")) done.splice(0, done.length - num(inp, "maxLines"));
    const lines: Line[] = [];
    const add = (e: Ep, open: boolean) => {
      const i1 = Math.max(0, barAt(ctx, e.t0));
      const i2 = open ? ctx.n - 1 : Math.max(i1, barAt(ctx, e.t1));
      const color = str(inp, e.bid ? "bid" : "ask");
      lines.push({ i1, p1: e.price * d.tickSize, i2, p2: e.price * d.tickSize, color: open ? color : alpha(color, 0.8), width: e.max >= 4 * thr ? 3 : e.max >= 2 * thr ? 2 : 1, extendRight: open, text: open && bool(inp, "labels") ? String(e.last) : undefined });
    };
    for (const e of done.slice(-num(inp, "maxLines"))) add(e, false);
    for (const e of active.values()) if (e.t1 - e.t0 >= minSec) add(e, true);
    return { lines };
  },
};

// ---------------------------------------------------------------- icebergs

const icebergDef: IndicatorDef = {
  id: "icebergs",
  name: "Icebergs",
  short: "Icebergs",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    i("minFilled", "Min contracts filled", 10, 1, 100000, { tooltip: "Total size filled at the iceberg." }),
    f("minRatio", "Min filled ÷ shown", 3, 1, 1000, 0.5, { tooltip: "How much more it filled than it ever showed. Higher = only well-hidden orders." }),
    b("text", "Show filled / shown", true),
    b("extendLevel", "Extend the level", true, { tooltip: "A line from the iceberg until price trades through its price." }),
    c("bid", "Hidden buyer (bid)", "#00E5FF"),
    c("ask", "Hidden seller (offer)", "#FF9100"),
  ],
  compute: (ctx, inp) => {
    const d = needDepth(ctx);
    const ice = d.ice;
    const now = clock.now();
    const markers: Marker[] = [];
    const lines: Line[] = [];
    const minFilled = num(inp, "minFilled");
    const minRatio = num(inp, "minRatio");
    for (let k = 0; k < ice.length; k++) {
      // Final size is only known once its last fill has happened (no look-ahead in a replay).
      if (ice.t1[k] > now) continue;
      const filled = ice.filled[k];
      const shown = Math.max(1, ice.shown[k]);
      if (filled < minFilled || filled / shown < minRatio) continue;
      const bar = barAt(ctx, ice.t0[k]);
      if (bar < 0) continue;
      const price = ice.price[k] * d.tickSize;
      const bid = ice.side[k] > 0;
      const color = str(inp, bid ? "bid" : "ask");
      markers.push({ i: bar, shape: "diamond", position: "price", price, color: alpha(color, 0.85), border: color, size: filled >= 4 * minFilled ? 7 : filled >= 2 * minFilled ? 5.5 : 4.5, text: bool(inp, "text") ? `${filled}/${ice.shown[k]}` : undefined });
      if (bool(inp, "extendLevel")) {
        let e = -1;
        for (let q = bar + 1; q < ctx.n; q++) {
          if (bid ? ctx.bars.low[q] < price : ctx.bars.high[q] > price) {
            e = q;
            break;
          }
        }
        lines.push({ i1: bar, p1: price, i2: e >= 0 ? e : ctx.n - 1, p2: price, color: alpha(color, 0.6), dashed: true, extendRight: e < 0 });
      }
    }
    return { markers, lines };
  },
};

export const BOOK_DEFS: IndicatorDef[] = [heatmapDef, domDef, imbalanceDef, wallsDef, icebergDef];
