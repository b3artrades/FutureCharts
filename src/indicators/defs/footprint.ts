/**
 * Footprint-based order-flow indicators, built from the trade tape through
 * ctx.footprint(): imbalances, stacked imbalance zones, unfinished auctions,
 * naked POCs, absorption, large trades, sweeps, session delta profile and
 * cluster search.
 *
 * Footprint-based Absorption and Cluster Search are ports of Josh's Pine v6
 * scripts (same inputs, defaults and logic). Imbalances, stacked zones and
 * unfinished auctions follow the rules in his Footprint Window script.
 */
import { STOCK_BUBBLE_SELL, bubbleSell } from "../../chart/theme";
import { COMBINE_OPTIONS, COMBINE_TIP, Rows, combineMode, fmtVol, imbalances, mergeRows, ordersIn, profileOf, type Footprint } from "../../orderflow/footprint";
import type { ComputeContext, IndicatorDef, InputDef, Inputs, Line, Marker, Output, Profile } from "../types";
import { memo, type Memo } from "../incremental";
import { alpha, bool, num, str } from "../util";

const CAT = "Order flow";
const BUY = "#26A69A";
const SELL = "#EF5350";

const i = (id: string, label: string, def: number, min = 0, max = 1e9, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "int", default: def, min, max, ...extra });
const f = (id: string, label: string, def: number, min = 0, max = 1e9, step = 0.1, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "float", default: def, min, max, step, ...extra });
const b = (id: string, label: string, def: boolean, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "bool", default: def, ...extra });
const s = (id: string, label: string, def: string, options: string[], extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "select", default: def, options, ...extra });
const c = (id: string, label: string, def: string, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "color", default: def, ...extra });

const ROW_TIP = "Auto: 20% of the 14-bar ATR when the chart loads, then fixed. The footprint chart type on Auto uses the same rows.";
const rowInputs = (group = "Rows", defTicks = 4): InputDef[] => [
  s("rowMode", "Row size", "Auto (ATR)", ["Auto (ATR)", "Fixed ticks"], { group, tooltip: ROW_TIP }),
  i("rowTicks", "Fixed ticks per row", defTicks, 1, 1000, { group }),
];
const scanInput = (def = 20000): InputDef => i("scan", "Scan last N bars", def, 100, 1000000, { group: "Performance", tooltip: "Only bars this far back are checked. Higher = further back, slower." });

/** The chart's footprint, or an error the legend can show. */
function footprint(ctx: ComputeContext): Footprint {
  const fp = ctx.footprint();
  if (!fp) throw new Error("Needs trade data (this feed has none)");
  return fp;
}

/** Bars to process: footprint coverage, limited to the last `scan` bars. */
function span(ctx: ComputeContext, fp: Footprint, scan: number, confirmedOnly = false): [number, number] {
  const end = Math.min(ctx.n, fp.length) - (confirmedOnly && fp.length >= ctx.n ? 1 : 0);
  const start = Math.max(fp.firstBar < 0 ? end : fp.firstBar, ctx.n - scan);
  return [start, end];
}

const ticksOf = (fp: Footprint, inp: Inputs) => fp.rowTicks(str(inp, "rowMode"), num(inp, "rowTicks"));

/** First bar after `from` that ends a level: through = trades beyond it, touch = trades at it. */
/** endBar, remembered across runs (ends found stay found; open levels resume from the last closed bar). */
function endBarM(m: Memo, id: string, ctx: ComputeContext, from: number, level: number, above: boolean, touch: boolean): number {
  const { high, low } = ctx.bars;
  return m.end(`${id}|${level}|${above}|${touch}`, from, (k) => (above ? (touch ? high[k] >= level : high[k] > level) : touch ? low[k] <= level : low[k] < level));
}

function endBar(ctx: ComputeContext, from: number, level: number, above: boolean, touch: boolean): number {
  const { high, low } = ctx.bars;
  for (let k = from; k < ctx.n; k++) {
    if (above ? (touch ? high[k] >= level : high[k] > level) : touch ? low[k] <= level : low[k] < level) return k;
  }
  return -1;
}

// ---------------------------------------------------------------- imbalances

const imbalanceDef: IndicatorDef = {
  id: "fp-imbalances",
  name: "Footprint Imbalances",
  short: "Imbalances",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    ...rowInputs(),
    i("ratio", "Imbalance ratio (%)", 300, 100, 10000, { group: "Detection", tooltip: "Diagonal: a row's buys vs the sells one row below, or its sells vs the buys one row above. 300 = 3×." }),
    i("minVol", "Min volume on the strong side", 0, 0, 1e9, { group: "Detection" }),
    b("showBuy", "Buy imbalances", true, { group: "Display" }),
    b("showSell", "Sell imbalances", true, { group: "Display" }),
    c("buyColor", "Buy", "#00E676", { group: "Display" }),
    c("sellColor", "Sell", "#FF1744", { group: "Display" }),
    i("opacity", "Opacity (%)", 55, 5, 100, { group: "Display" }),
    scanInput(),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const ticks = ticksOf(fp, inp);
    const ratio = num(inp, "ratio") / 100;
    const minVol = num(inp, "minVol");
    const a = num(inp, "opacity") / 100;
    const buyC = alpha(str(inp, "buyColor"), a);
    const sellC = alpha(str(inp, "sellColor"), a);
    const rows = new Rows();
    let bI = new Uint8Array(64);
    let sI = new Uint8Array(64);
    const boxes: NonNullable<Output["boxes"]> = [];
    const m = memo(ctx, "fp-imbalances", inp, ticks);
    const [from, to] = span(ctx, fp, num(inp, "scan"));
    for (let k = from; k < to; k++) {
      const bx = m.bar(k, () => {
        const out: NonNullable<Output["boxes"]> = [];
        if (!mergeRows(fp, k, ticks, rows)) return out;
        if (bI.length < rows.n) {
          bI = new Uint8Array(rows.n * 2);
          sI = new Uint8Array(rows.n * 2);
        }
        imbalances(rows, ratio, minVol, bI, sI);
        for (let j = 0; j < rows.n; j++) {
          if (bI[j] && bool(inp, "showBuy")) out.push({ i1: k, i2: k, top: rows.up(j), bottom: rows.dn(j), fill: buyC });
          if (sI[j] && bool(inp, "showSell")) out.push({ i1: k, i2: k, top: rows.up(j), bottom: rows.dn(j), fill: sellC });
        }
        return out;
      });
      for (const x of bx) boxes.push(x);
    }
    return { boxes };
  },
};

// ---------------------------------------------------------------- stacked imbalance zones

const stackedDef: IndicatorDef = {
  id: "stacked-imbalances",
  name: "Stacked Imbalance Zones",
  short: "Stacked Imb",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    ...rowInputs(),
    i("ratio", "Imbalance ratio (%)", 300, 100, 10000, { group: "Detection" }),
    i("minStack", "Min imbalances in a row", 3, 2, 20, { group: "Detection", tooltip: "Consecutive rows with an imbalance on the same side needed for a zone." }),
    i("minVol", "Min volume on the strong side", 0, 0, 1e9, { group: "Detection" }),
    s("end", "Zone ends when price", "Trades through", ["Trades through", "Touches", "Never"], { group: "Zones", tooltip: "Trades through: a buy zone ends when a later bar trades below its bottom, a sell zone when one trades above its top.\nTouches: ends on the first trade inside the zone." }),
    b("keepEnded", "Keep ended zones", true, { group: "Zones" }),
    i("maxZones", "Max zones", 200, 1, 5000, { group: "Zones", tooltip: "Most recent zones kept." }),
    b("showBuy", "Buy zones", true, { group: "Display" }),
    b("showSell", "Sell zones", true, { group: "Display" }),
    c("buyHi", "Buy", "#00E676", { group: "Display" }),
    c("sellHi", "Sell", "#FF1744", { group: "Display" }),
    i("opacity", "Fill opacity (%)", 22, 0, 100, { group: "Display" }),
    scanInput(10000),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const ticks = ticksOf(fp, inp);
    const ratio = num(inp, "ratio") / 100;
    const minStack = num(inp, "minStack");
    const minVol = num(inp, "minVol");
    const endMode = str(inp, "end");
    const a = num(inp, "opacity") / 100;
    const rows = new Rows();
    let bI = new Uint8Array(64);
    let sI = new Uint8Array(64);
    type Zone = { k: number; top: number; bottom: number; buy: boolean; count: number };
    const zones: Zone[] = [];
    const m = memo(ctx, "stacked-imbalances", inp, ticks);
    const [from, to] = span(ctx, fp, num(inp, "scan"));
    for (let k = from; k < to; k++) {
      const found = m.bar(k, () => {
        const out: Zone[] = [];
        if (!mergeRows(fp, k, ticks, rows)) return out;
        if (bI.length < rows.n) {
          bI = new Uint8Array(rows.n * 2);
          sI = new Uint8Array(rows.n * 2);
        }
        imbalances(rows, ratio, minVol, bI, sI);
        let runB = 0;
        let runS = 0;
        for (let j = 0; j < rows.n; j++) {
          runB = bI[j] ? runB + 1 : 0;
          runS = sI[j] ? runS + 1 : 0;
          const lastB = j === rows.n - 1 || !bI[j + 1];
          const lastS = j === rows.n - 1 || !sI[j + 1];
          if (runB >= minStack && lastB && bool(inp, "showBuy")) out.push({ k, bottom: rows.dn(j - runB + 1), top: rows.up(j), buy: true, count: runB });
          if (runS >= minStack && lastS && bool(inp, "showSell")) out.push({ k, bottom: rows.dn(j - runS + 1), top: rows.up(j), buy: false, count: runS });
        }
        return out;
      });
      for (const z of found) zones.push(z);
    }
    const boxes: NonNullable<Output["boxes"]> = [];
    for (const z of zones.slice(-num(inp, "maxZones"))) {
      const color = str(inp, z.buy ? "buyHi" : "sellHi");
      // Buy zones are support below price, sell zones resistance above.
      // Zones on the forming bar can still change: their ends aren't remembered.
      const lvl = z.buy ? (endMode === "Touches" ? z.top : z.bottom) : endMode === "Touches" ? z.bottom : z.top;
      const e = endMode === "Never" ? -1 : z.k < ctx.n - 1 ? endBarM(m, `z${ctx.bars.time[z.k]}`, ctx, z.k + 1, lvl, !z.buy, endMode === "Touches") : endBar(ctx, z.k + 1, lvl, !z.buy, endMode === "Touches");
      if (e >= 0 && !bool(inp, "keepEnded")) continue;
      boxes.push({
        i1: z.k,
        i2: e >= 0 ? e : ctx.n - 1,
        top: z.top,
        bottom: z.bottom,
        fill: alpha(color, e >= 0 ? a * 0.5 : a),
        border: alpha(color, e >= 0 ? 0.45 : 0.95),
        borderWidth: e >= 0 ? 1 : 1.5,
        dashed: e >= 0,
        extendRight: e < 0,
        text: e < 0 ? `${z.count}×` : undefined,
        textColor: color,
      });
    }
    return { boxes };
  },
};

// ---------------------------------------------------------------- unfinished auctions

const unfinishedDef: IndicatorDef = {
  id: "unfinished-auctions",
  name: "Unfinished Auctions",
  short: "Unfinished",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    b("highs", "Unfinished highs", true, { tooltip: "Buyers and sellers both traded at the bar's high tick. Price often comes back to finish the auction." }),
    b("lows", "Unfinished lows", true),
    b("keepFinished", "Keep finished levels", false, { tooltip: "Show levels that price has since traded through, ending where they were finished." }),
    i("maxLines", "Max open levels", 50, 1, 2000),
    c("color", "Color", "#FF9800"),
    i("width", "Line width", 1, 1, 4),
    b("labels", "Labels", true),
    scanInput(),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const [from, to] = span(ctx, fp, num(inp, "scan"));
    const color = str(inp, "color");
    const open: Line[] = [];
    const done: Line[] = [];
    const markers: Marker[] = [];
    const m = memo(ctx, "unfinished-auctions", inp);
    for (let k = from; k < to; k++) {
      if (!fp.has(k)) continue;
      const off = fp.off[k];
      const top = off + fp.cnt[k] - 1;
      const sides: [boolean, number, boolean][] = [
        [bool(inp, "highs") && fp.buy[top] > 0 && fp.sell[top] > 0, (fp.lo[k] + fp.cnt[k] - 1) * fp.tickSize, true],
        [bool(inp, "lows") && fp.buy[off] > 0 && fp.sell[off] > 0, fp.lo[k] * fp.tickSize, false],
      ];
      for (const [on, level, high] of sides) {
        if (!on) continue;
        // Finished when a later bar trades beyond the level.
        const e = k < ctx.n - 1 ? endBarM(m, `u${ctx.bars.time[k]}`, ctx, k + 1, level, high, false) : -1;
        const line: Line = { i1: k, p1: level, i2: e >= 0 ? e : ctx.n - 1, p2: level, color: e >= 0 ? alpha(color, 0.4) : color, width: num(inp, "width"), dashed: e >= 0, extendRight: e < 0, text: e < 0 && bool(inp, "labels") ? (high ? "UA high" : "UA low") : undefined };
        if (e >= 0) {
          if (bool(inp, "keepFinished")) done.push(line);
        } else {
          open.push(line);
          markers.push({ i: k, shape: "circle", position: "price", price: level, color, size: 2.5 });
        }
      }
    }
    const max = num(inp, "maxLines");
    return { lines: [...done.slice(-max * 4), ...open.slice(-max)], markers: markers.slice(-max) };
  },
};

// ---------------------------------------------------------------- naked POCs

const nakedPocDef: IndicatorDef = {
  id: "naked-pocs",
  name: "Naked POCs",
  short: "nPOC",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("period", "POC of each", "Bar", ["Bar", "Session (ETH)", "RTH session"], { tooltip: "Bar: each candle's footprint POC.\nSession: the whole Globex session's POC.\nRTH: the 08:30-15:00 CT session's POC." }),
    ...rowInputs("Rows"),
    f("minVolMult", "Bar mode: min bar volume (× 20-bar average)", 1.5, 0, 50, 0.1, { tooltip: "Only bars with at least this much volume leave a POC. 0 = every bar." }),
    s("touch", "Filled when price", "Trades at the POC", ["Trades at the POC", "Trades through the POC"]),
    b("keepFilled", "Keep filled POCs", false),
    i("maxLines", "Max naked POCs", 40, 1, 2000, { tooltip: "Most recent naked POCs kept." }),
    c("color", "Color", "#FFD600"),
    i("width", "Line width", 1, 1, 4),
    b("labels", "Labels", true),
    scanInput(),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const ticks = ticksOf(fp, inp);
    const [from, to] = span(ctx, fp, num(inp, "scan"));
    const period = str(inp, "period");
    const through = str(inp, "touch").includes("through");
    const { high, low, volume } = ctx.bars;
    const rows = new Rows();
    const pocs: { k: number; price: number; label: string; checkFrom: number }[] = [];
    const m = memo(ctx, "naked-pocs", inp, ticks);
    if (period === "Bar") {
      const mult = num(inp, "minVolMult");
      let sum = 0;
      for (let k = Math.max(0, from - 20); k < from; k++) sum += volume[k];
      for (let k = from; k < to; k++) {
        const avg = k >= 20 ? sum / 20 : NaN;
        sum += volume[k] - (k >= 20 ? volume[k - 20] : 0);
        if (mult > 0 && !(volume[k] >= mult * avg)) continue;
        const price = m.bar(k, () => {
          if (!mergeRows(fp, k, ticks, rows)) return NaN;
          const pr = profileOf(rows);
          return (rows.dn(pr.poc) + rows.up(pr.poc)) / 2;
        });
        if (price === price) pocs.push({ k, price, label: "nPOC", checkFrom: k + 1 });
      }
    } else {
      const info = ctx.sessions();
      const rth = period === "RTH session";
      // Finished sessions' POCs are kept between runs; only the session in progress is summed again.
      const done = (m.state.sessions ??= new Map<number, number>()) as Map<number, number>;
      let acc = new Map<number, number>();
      let first = -1;
      let last = -1;
      let sid = -1;
      const flush = () => {
        if (first < 0 || !acc.size) return;
        let best = 0;
        let bestK = 0;
        for (const [g, v] of acc) if (v > best) [best, bestK] = [v, g];
        pocs.push({ k: first, price: (bestK + 0.5) * ticks * fp.tickSize, label: rth ? "RTH nPOC" : "Session nPOC", checkFrom: last + 1 });
      };
      let cached = NaN;
      for (let k = from; k < to; k++) {
        if (rth && !info.rth[k]) continue;
        if (info.sessionId[k] !== sid) {
          if (cached === cached) pocs.push({ k: first, price: cached, label: rth ? "RTH nPOC" : "Session nPOC", checkFrom: last + 1 });
          else flush();
          acc = new Map();
          first = k;
          sid = info.sessionId[k];
          cached = done.get(ctx.bars.time[k]) ?? NaN;
        }
        last = k;
        if (cached === cached) continue;
        if (!mergeRows(fp, k, ticks, rows)) continue;
        for (let j = 0; j < rows.n; j++) acc.set(rows.k0 + j, (acc.get(rows.k0 + j) ?? 0) + rows.buy[j] + rows.sell[j]);
      }
      // The current session is still forming: its POC only counts once the session is over.
      if (sid >= 0 && last < ctx.n - 1) {
        if (cached === cached) pocs.push({ k: first, price: cached, label: rth ? "RTH nPOC" : "Session nPOC", checkFrom: last + 1 });
        else flush();
      }
      // Remember finished sessions (all but the last one seen, which may still be open).
      for (const p of pocs.slice(0, -1)) done.set(ctx.bars.time[p.k], p.price);
      if (sid >= 0 && last < ctx.n - 1 && pocs.length) done.set(ctx.bars.time[pocs[pocs.length - 1].k], pocs[pocs.length - 1].price);
    }
    const color = str(inp, "color");
    const open: Line[] = [];
    const filled: Line[] = [];
    for (const p of pocs) {
      const e = m.end(`p${ctx.bars.time[p.k]}|${p.price}`, p.checkFrom, (k) => (through ? low[k] < p.price && high[k] > p.price : low[k] <= p.price && high[k] >= p.price));
      const line: Line = { i1: p.k, p1: p.price, i2: e >= 0 ? e : ctx.n - 1, p2: p.price, color: e >= 0 ? alpha(color, 0.35) : color, width: num(inp, "width"), dashed: e >= 0, extendRight: e < 0, text: e < 0 && bool(inp, "labels") ? p.label : undefined };
      if (e < 0) open.push(line);
      else if (bool(inp, "keepFilled")) filled.push(line);
    }
    const max = num(inp, "maxLines");
    return { lines: [...filled.slice(-max * 4), ...open.slice(-max)] };
  },
};

// ---------------------------------------------------------------- footprint-based absorption (Josh's Pine port)

/** Absorption box colors: the app theme's up / down, or the two custom colors. */
const THEME_UP = "#00e676"; // bright: becomes the neon up color of the active theme
const THEME_DOWN = "#ff1744";

interface Hit {
  up: number;
  dn: number;
  mult: number;
  score: number;
  bull: boolean;
}

type Boxes = NonNullable<Output["boxes"]>;

/** Most preview boxes drawn on the forming candle. */
const PREV_CAP = 50;

const absorptionDef: IndicatorDef = {
  id: "fp-absorption",
  name: "Absorption",
  short: "Absorption",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("rowMode", "Row size", "Auto ATR", ["Auto ATR", "Fixed ticks"], { group: "Rows", tooltip: "How tall each footprint row is.\nAuto ATR: rows scale with recent volatility (20% of the 14-bar ATR, set when the chart loads).\nFixed ticks: every row is the number of ticks set below.\nTaller rows group more prices together, so each row holds more volume." }),
    i("manTicks", "Fixed ticks", 8, 1, 1000, { group: "Rows", tooltip: "Row height in ticks when Row size is Fixed ticks.\nHigher = fewer, taller rows. Lower = more, shorter rows." }),
    i("histBars", "History bars", 500, 50, 100000, { group: "Rows", tooltip: "How many past candles are checked.\nHigher = absorption shown further back, but slower to load." }),
    // "zone", "boxMin", "boxMax" (were "zonePct", "sizeMin", "sizeMax"), so charts you already have pick up the new defaults.
    i("zone", "Zone %", 40, 10, 100, { group: "Detection", tooltip: "Where in the candle absorption can be found. Bearish is only checked in the top part of the candle, bullish only in the bottom part.\n50 = top half / bottom half. Lower = only rows near the high or low. 100 = any row." }),
    f("minVol", "Min traded", 10, 0, 1e9, 1, { group: "Detection", tooltip: "Smallest volume a row needs to count: buy volume for bearish absorption, sell volume for bullish.\nHigher = only larger rows count." }),
    f("minMult", "Min × average row", 1.5, 1, 100, 0.1, { group: "Detection", tooltip: "How much heavier the row must be than the candle's average row (buy volume for bearish, sell volume for bullish).\nHigher = fewer, stronger signals. Lower = more signals." }),
    i("minNdr", "Min net delta ratio %", 20, 0, 100, { group: "Detection", tooltip: "How one-sided the row must be: the row's delta as a share of its volume. Bearish: (buy − sell) ÷ (buy + sell). Bullish: (sell − buy) ÷ (buy + sell).\n0% = buys and sells even. 100% = only one side traded.\nHigher = fewer, more one-sided signals. Lower = more signals." }),
    b("reqClose", "Close must reject the row", true, { group: "Detection", tooltip: "On: the candle must close past the row (below it for bearish, above it for bullish), showing price failed to push through.\nOff: the close is ignored, so more signals." }),
    s("perBar", "Rows per candle", "All rows", ["All rows", "Strongest per side"], { group: "Detection", tooltip: "All rows: a box for every row that qualifies.\nStrongest per side: at most one bearish and one bullish box per candle." }),
    b("livePrev", "Live preview", true, { group: "Detection", tooltip: "On: the forming candle shows dashed boxes, updated every tick. They can change size, move or disappear before the candle closes, because the close, the candle's average row and its range are all still changing.\nWhen the candle closes, solid boxes replace them and no longer change.\nPast candles only ever show the closed version, so previews that disappeared are not in the history.\nAlerts only use closed candles." }),
    s("normMode", "Normalize", "Percentile", ["Percentile", "Max"], { group: "Box size", tooltip: "Box size shows strength compared with recent boxes. Strength = (row volume ÷ average row volume) × buy/sell ratio.\nFill opacity shows row volume ÷ average row volume alone, compared the same way: 10% opaque for the lowest, 40% for the highest (the outline is always solid).\nPercentile: ranked against recent boxes, so sizes spread evenly.\nMax: compared with the strongest recent box, so one big outlier makes the rest smaller." }),
    i("normLen", "Over last boxes", 100, 10, 500, { group: "Box size", tooltip: "How many previous boxes each new box is compared with, for both size and opacity.\nHigher = steadier sizing. Lower = sizing adapts faster to recent activity." }),
    f("boxMin", "Smallest", 0.1, 0.1, 50, 0.1, { group: "Box size" }),
    f("boxMax", "Largest", 1.5, 0.1, 50, 0.1, { group: "Box size", tooltip: "Height of the weakest and strongest boxes. 1 = one row tall.\nA wider gap = more height contrast between weak and strong absorption." }),
    i("maxWide", "Widest (candles each side)", 1, 1, 20, { group: "Box size", tooltip: "How far the strongest boxes reach to each side of their candle. The weakest reach 1 candle each side.\nHigher = more width contrast between weak and strong. 1 = every box the same width." }),
    i("maxKeep", "Max boxes", 500, 10, 10000, { group: "Box size" }),
    s("colors", "Colors", "App theme", ["App theme", "Custom"], { group: "Colors", tooltip: "App theme: bright (neon) versions of the theme's up and down colors, so boxes stand out from the candles. Custom: the two colors below." }),
    c("cBull", "Bullish", "#00e676", { group: "Colors" }),
    c("cBear", "Bearish", "#ff1744", { group: "Colors" }),
  ],
  // For alerts only (never drawn): absorption rows on each closed candle. An alert on
  // "Absorption · Bearish absorption rows" greater than 0, once per bar close, matches the Pine alert.
  plots: [
    { id: "bear", label: "Bearish absorption rows", color: THEME_DOWN, display: "none" },
    { id: "bull", label: "Bullish absorption rows", color: THEME_UP, display: "none" },
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const K = str(inp, "rowMode") === "Auto ATR" ? fp.autoTicks : Math.max(1, Math.round(num(inp, "manTicks")));
    const gridH = K * fp.tickSize;
    const [bullCol, bearCol] = str(inp, "colors") === "Custom" ? [str(inp, "cBull"), str(inp, "cBear")] : [THEME_UP, THEME_DOWN];
    const z = num(inp, "zone") / 100;
    const minVol = num(inp, "minVol");
    const minMult = num(inp, "minMult");
    const minNdr = num(inp, "minNdr");
    const reqClose = bool(inp, "reqClose");
    const best = str(inp, "perBar") === "Strongest per side";
    const pct = str(inp, "normMode") === "Percentile";
    const normLen = num(inp, "normLen");
    const sizeMin = num(inp, "boxMin");
    const sizeMax = num(inp, "boxMax");
    const maxWide = num(inp, "maxWide");
    const maxKeep = num(inp, "maxKeep");
    const RATIO_CAP = 10;
    const rows = new Rows();

    const normalize = (hist: number[], v: number) => {
      const n = hist.length;
      if (!n) return 0.5;
      if (pct) {
        let below = 0;
        for (const x of hist) below += x < v ? 1 : x === v ? 0.5 : 0;
        return below / n;
      }
      return Math.min(1, v / Math.max(Math.max(...hist), 1e-10));
    };

    /** Candle k's absorption rows, judged against `close`. */
    const findHits = (k: number, close: number): Hit[] => {
      const hits: Hit[] = [];
      if (!mergeRows(fp, k, K, rows) || rows.n < 2) return hits;
      const fpLo = rows.dn(0);
      const fpHi = rows.up(rows.n - 1);
      let sB = 0;
      let sS = 0;
      let nT = 0;
      for (let j = 0; j < rows.n; j++) {
        if (rows.buy[j] + rows.sell[j] > 0) {
          sB += rows.buy[j];
          sS += rows.sell[j];
          nT++;
        }
      }
      const avgB = nT > 0 ? sB / nT : 0;
      const avgS = nT > 0 ? sS / nT : 0;
      let bBear: Hit | null = null;
      let bBull: Hit | null = null;
      for (let j = 0; j < rows.n; j++) {
        const up = rows.up(j);
        const dn = rows.dn(j);
        const buy = rows.buy[j];
        const sell = rows.sell[j];
        const p = ((up + dn) / 2 - fpLo) / (fpHi - fpLo);
        // Bearish: buyers hit a wall near the top.
        if (p > 1 - z && avgB > 0 && buy >= minVol && (!reqClose || close < dn)) {
          const m = buy / avgB;
          const rt = sell > 0 ? buy / sell : RATIO_CAP;
          if (m >= minMult && ((buy - sell) / (buy + sell)) * 100 >= minNdr) {
            const h: Hit = { up, dn, mult: m, score: m * Math.min(rt, RATIO_CAP), bull: false };
            if (best) {
              if (!bBear || h.score > bBear.score) bBear = h;
            } else hits.push(h);
          }
        }
        // Bullish: the mirror image near the bottom.
        if (p < z && avgS > 0 && sell >= minVol && (!reqClose || close > up)) {
          const m = sell / avgS;
          const rt = buy > 0 ? sell / buy : RATIO_CAP;
          if (m >= minMult && ((sell - buy) / (buy + sell)) * 100 >= minNdr) {
            const h: Hit = { up, dn, mult: m, score: m * Math.min(rt, RATIO_CAP), bull: true };
            if (best) {
              if (!bBull || h.score > bBull.score) bBull = h;
            } else hits.push(h);
          }
        }
      }
      if (bBear) hits.push(bBear);
      if (bBull) hits.push(bBull);
      return hits;
    };

    /**
     * Sizes and draws one candle's hits. Each box is ranked against hist / histM, which are then
     * updated. live = preview style (dashed, lighter); the preview gets copies of hist / histM, so
     * only closed candles ever feed the ranking history.
     */
    const drawHits = (hits: Hit[], k: number, hist: number[], histM: number[], live: boolean, out: Boxes) => {
      let drawn = 0;
      for (const h of hits) {
        if (live && drawn >= PREV_CAP) break;
        const n = normalize(hist, h.score);
        const nv = normalize(histM, h.mult);
        const kk = sizeMin + n * (sizeMax - sizeMin);
        const mid = (h.up + h.dn) / 2;
        const hh = (gridH * kk) / 2;
        const w = 1 + Math.round((maxWide - 1) * n);
        const base = h.bull ? bullCol : bearCol;
        // Anchored at candle centers: i ± w, like box.new(bar_index - w, ..., bar_index + w).
        out.push(
          live
            ? { i1: k - w + 0.5, i2: k + w - 0.5, top: mid + hh, bottom: mid - hh, fill: alpha(base, 0.05 + 0.15 * nv), border: alpha(base, 0.6), borderWidth: 1, dashed: true }
            : { i1: k - w + 0.5, i2: k + w - 0.5, top: mid + hh, bottom: mid - hh, fill: alpha(base, 0.1 + 0.3 * nv), border: alpha(base, 0.95), borderWidth: 1.5 },
        );
        drawn++;
        hist.push(h.score);
        histM.push(h.mult);
        if (hist.length > normLen) hist.shift();
        if (histM.length > normLen) histM.shift();
      }
    };

    // Closed candles, like the Pine version. State carries over between runs, so live updates
    // only process candles that closed since the last run (like Pine's realtime bars).
    const st = memo(ctx, "fp-absorption", inp, K).state as { next?: number; hist?: number[]; histM?: number[]; boxes?: Boxes; counts?: Map<number, [number, number]> };
    const hist = (st.hist ??= []);
    const histM = (st.histM ??= []);
    const boxes = (st.boxes ??= []);
    const counts = (st.counts ??= new Map());
    const [from0, to] = span(ctx, fp, num(inp, "histBars"), true);
    const from = Math.max(from0, st.next ?? from0);
    for (let k = from; k < to; k++) {
      const hits = findHits(k, ctx.bars.close[k]);
      if (!hits.length) continue;
      drawHits(hits, k, hist, histM, false, boxes);
      let nBull = 0;
      for (const h of hits) if (h.bull) nBull++;
      counts.set(ctx.bars.time[k], [hits.length - nBull, nBull]);
    }
    st.next = Math.max(from, to);
    if (boxes.length > 2 * maxKeep) boxes.splice(0, boxes.length - maxKeep);
    if (counts.size > 4 * num(inp, "histBars")) for (const t of [...counts.keys()].slice(0, counts.size - num(inp, "histBars"))) counts.delete(t);

    // Alert plots: rows per closed candle (0 = none), blank outside the checked bars and on the forming candle.
    const bear = new Float64Array(ctx.n).fill(NaN);
    const bull = new Float64Array(ctx.n).fill(NaN);
    for (let k = from0; k < to; k++) {
      const c = counts.get(ctx.bars.time[k]);
      bear[k] = c ? c[0] : 0;
      bull[k] = c ? c[1] : 0;
    }

    const out = boxes.slice(-maxKeep);
    // Live preview of the forming candle, redrawn on every update.
    const last = ctx.n - 1;
    if (bool(inp, "livePrev") && to === last && fp.has(last)) drawHits(findHits(last, ctx.bars.close[last]), last, hist.slice(), histM.slice(), true, out);
    return { boxes: out, plots: { bear, bull } };
  },
};

// ---------------------------------------------------------------- large trades

const largeTradesDef: IndicatorDef = {
  id: "large-trades",
  name: "Large Trades",
  short: "Large Trades",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    b("t1On", "Tier 1", true, { group: "Tiers" }),
    // Ids "x1".."x3" (were "t1".."t3"), so charts you already have pick up the 20 / 30 / 50 defaults.
    f("x1", "Tier 1: × average order", 20, 1, 10000, 1, { group: "Tiers" }),
    b("t2On", "Tier 2", true, { group: "Tiers" }),
    f("x2", "Tier 2: × average order", 30, 1, 10000, 1, { group: "Tiers" }),
    b("t3On", "Tier 3", true, { group: "Tiers" }),
    f("x3", "Tier 3: × average order", 50, 1, 10000, 1, { group: "Tiers", tooltip: "Aggressor orders this many times the average order size of the last bars. Higher = rarer." }),
    s("basis", "Threshold", "× average order", ["× average order", "Fixed contracts"], { group: "Detection", tooltip: "× average order: tiers are multiples of the average aggressor order over the baseline bars.\nFixed contracts: tiers are the contract counts below." }),
    i("f1", "Fixed: tier 1 contracts", 25, 1, 1e6, { group: "Detection" }),
    i("f2", "Fixed: tier 2 contracts", 50, 1, 1e6, { group: "Detection" }),
    i("f3", "Fixed: tier 3 contracts", 100, 1, 1e6, { group: "Detection" }),
    i("baseLen", "Baseline bars", 20, 1, 5000, { group: "Detection" }),
    s("combine", "Combine prints", "Auto", COMBINE_OPTIONS, { group: "Detection", tooltip: COMBINE_TIP }),
    i("gapMs", "Time window (ms)", 5, 0, 5000, { group: "Detection", tooltip: "Used when Combine prints is Within time window." }),
    i("minSize", "Min contracts", 0, 0, 1e6, { group: "Detection" }),
    i("maxPerBar", "Max bubbles per bar", 5, 1, 50, { group: "Display" }),
    i("fillPct", "Bubble fill opacity (%)", 50, 5, 100, { group: "Display", tooltip: "The outline is always solid." }),
    b("text", "Show size", false, { group: "Display" }),
    c("buyCol", "Buy", "#00E676", { group: "Display" }),
    c("sellCol", "Sell", STOCK_BUBBLE_SELL, { group: "Display", tooltip: "A pink red by default, so sell bubbles stand out on red candles (each theme picks its own shade)." }),
    scanInput(),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const [from, to] = span(ctx, fp, num(inp, "scan"));
    const fixed = str(inp, "basis") === "Fixed contracts";
    const tiers = [1, 2, 3].map((t) => ({ on: bool(inp, `t${t}On`), mult: num(inp, `x${t}`), fixed: num(inp, `f${t}`) }));
    const baseLen = num(inp, "baseLen");
    const cm = combineMode(fp, str(inp, "combine"));
    const gapMs = cm.gapMs === -1 ? num(inp, "gapMs") : (cm.gapMs ?? 0);
    const minSize = num(inp, "minSize");
    const a = num(inp, "fillPct") / 100;
    const markers: Marker[] = [];
    // Per bar: aggressor orders and their total size / count (kept once the bar closes).
    type Ord = { size: number; price: number; side: number };
    const om = memo(ctx, "large-trades-orders", { combine: cm.mode, gapMs });
    const ordersOf = (k: number) =>
      om.bar(k, () => {
        const list: Ord[] = [];
        let sum = 0;
        ordersIn(fp, k, cm.mode, gapMs, (o) => {
          list.push({ size: o.size, price: o.price, side: o.side });
          sum += o.size;
        });
        return { list, sum };
      });
    // Markers per bar: tiers against the average order of the previous baseLen bars.
    const mm = memo(ctx, "large-trades", inp);
    for (let k = Math.max(fp.firstBar, from - baseLen); k < from; k++) ordersOf(k);
    for (let k = from; k < to; k++) {
      const marks = mm.bar(k, () => {
        const { list } = ordersOf(k);
        const out: Marker[] = [];
        if (!list.length) return out;
        let sQ = 0;
        let cQ = 0;
        for (let j = Math.max(fp.firstBar, k - baseLen); j < k; j++) {
          const r = ordersOf(j);
          sQ += r.sum;
          cQ += r.list.length;
        }
        const avg = cQ > 0 ? sQ / cQ : NaN;
        const found: (Ord & { tier: number })[] = [];
        for (const o of list) {
          if (o.size < minSize) continue;
          let tier = 0;
          for (let t = 2; t >= 0; t--) {
            const thr = fixed ? tiers[t].fixed : tiers[t].mult * avg;
            if (tiers[t].on && thr === thr && o.size >= thr) {
              tier = t + 1;
              break;
            }
          }
          if (tier) found.push({ ...o, tier });
        }
        found.sort((x, y) => y.size - x.size);
        for (const o of found.slice(0, num(inp, "maxPerBar"))) {
          const color = o.side > 0 ? str(inp, "buyCol") : bubbleSell(str(inp, "sellCol"));
          out.push({ i: k, shape: "circle", position: "price", price: o.price, color: alpha(color, a), border: alpha(color, 0.95), size: [7, 11, 16][o.tier - 1], text: bool(inp, "text") ? fmtVol(o.size) : undefined, pop: true });
        }
        return out;
      });
      for (const x of marks) markers.push(x);
    }
    return { markers };
  },
};

// ---------------------------------------------------------------- sweeps

const sweepsDef: IndicatorDef = {
  id: "sweeps",
  name: "Sweeps",
  short: "Sweeps",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    i("minLevels", "Min price levels", 3, 2, 100, { tooltip: "One aggressive order that filled at this many prices or more (it walked the book)." }),
    i("minSize", "Min contracts", 20, 0, 1e6, { tooltip: "Total size of the order. On thin books small orders take several prices, so size is what separates real sweeps from noise." }),
    s("combine", "Combine prints", "Auto", COMBINE_OPTIONS.filter((o) => !o.startsWith("Off")), { tooltip: COMBINE_TIP.replace("\nOff: every print on its own.", "") }),
    i("gapMs", "Time window (ms)", 5, 0, 5000, { tooltip: "Used when Combine prints is Within time window." }),
    b("startLevel", "Extend the sweep's start price", false, { tooltip: "A line from where the sweep started, until price trades back through it." }),
    b("text", "Show size", true),
    c("buyColor", "Buy sweep", "#00E676"),
    c("sellColor", "Sell sweep", "#FF1744"),
    scanInput(),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const [from, to] = span(ctx, fp, num(inp, "scan"));
    const minLevels = num(inp, "minLevels");
    const sweepMode = combineMode(fp, str(inp, "combine"));
    const sweepGap = sweepMode.gapMs === -1 ? num(inp, "gapMs") : (sweepMode.gapMs ?? 0);
    const minSize = num(inp, "minSize");
    const lines: Line[] = [];
    const markers: Marker[] = [];
    const m = memo(ctx, "sweeps", inp, sweepMode);
    for (let k = from; k < to; k++) {
      const found = m.bar(k, () => {
        const out: { up: boolean; min: number; max: number; size: number }[] = [];
        ordersIn(fp, k, sweepMode.mode, sweepGap, (o) => {
          if (o.levels >= minLevels && o.size >= minSize) out.push({ up: o.side > 0, min: o.min, max: o.max, size: o.size });
        });
        return out;
      });
      for (const o of found) {
        const color = str(inp, o.up ? "buyColor" : "sellColor");
        lines.push({ i1: k, p1: o.up ? o.min : o.max, i2: k, p2: o.up ? o.max : o.min, color, width: 3 });
        markers.push({ i: k, shape: o.up ? "triangleUp" : "triangleDown", position: "price", price: o.up ? o.max : o.min, color, size: 5, text: bool(inp, "text") ? `${o.size}` : undefined });
        if (bool(inp, "startLevel")) {
          const level = o.up ? o.min : o.max;
          const e = k < ctx.n - 1 ? endBarM(m, `s${ctx.bars.time[k]}`, ctx, k + 1, level, !o.up, false) : -1;
          lines.push({ i1: k, p1: level, i2: e >= 0 ? e : ctx.n - 1, p2: level, color: alpha(color, 0.6), dashed: true, extendRight: e < 0 });
        }
      }
    }
    return { lines, markers };
  },
};

// ---------------------------------------------------------------- session delta profile

const deltaProfileDef: IndicatorDef = {
  id: "session-delta-profile",
  name: "Session Delta Profile",
  short: "Delta Profile",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("session", "Session", "Globex (ETH)", ["Globex (ETH)", "RTH"]),
    s("display", "Display", "Delta", ["Delta", "Buy / sell split"], { tooltip: "Delta: buys − sells at each price, green to the right for net buying, red for net selling.\nBuy / sell split: sells left of a center line, buys right." }),
    ...rowInputs("Rows"),
    i("sessions", "Sessions shown", 5, 1, 100),
    i("width", "Width (% of session)", 35, 5, 100),
    b("poc", "Volume POC", true),
    b("va", "Value area (70%)", false),
    c("upColor", "Buying", BUY),
    c("downColor", "Selling", SELL),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const ticks = ticksOf(fp, inp);
    const info = ctx.sessions();
    const rth = str(inp, "session") === "RTH";
    const rows = new Rows();
    const out: Profile[] = [];
    const end = Math.min(ctx.n, fp.length);
    let k = end - 1;
    let shown = 0;
    // Finished sessions' profiles are kept between runs; the latest session is rebuilt.
    const done = (memo(ctx, "session-delta-profile", inp, ticks).state.done ??= new Map<number, Profile>()) as Map<number, Profile>;
    // Walk back session by session from the latest.
    while (k >= fp.firstBar && shown < num(inp, "sessions")) {
      while (k >= fp.firstBar && rth && !info.rth[k]) k--;
      if (k < fp.firstBar) break;
      const sid = info.sessionId[k];
      const last = k;
      let first = k;
      const acc = new Map<number, [number, number]>();
      const hit = shown > 0 ? done.get(ctx.bars.time[last]) : undefined;
      for (; k >= fp.firstBar && info.sessionId[k] === sid; k--) {
        if (rth && !info.rth[k]) continue;
        first = k;
        if (hit) continue;
        if (!mergeRows(fp, k, ticks, rows)) continue;
        for (let j = 0; j < rows.n; j++) {
          const e = acc.get(rows.k0 + j) ?? [0, 0];
          e[0] += rows.buy[j];
          e[1] += rows.sell[j];
          acc.set(rows.k0 + j, e);
        }
      }
      if (hit) {
        out.push(hit);
        shown++;
        continue;
      }
      if (!acc.size) continue;
      const keys = [...acc.keys()];
      const g0 = Math.min(...keys);
      const g1 = Math.max(...keys);
      const r = new Rows();
      r.k0 = g0;
      r.n = g1 - g0 + 1;
      r.ticks = ticks;
      r.tickSize = fp.tickSize;
      r.buy = new Float64Array(r.n);
      r.sell = new Float64Array(r.n);
      for (const [g, [bb, ss]] of acc) {
        r.buy[g - g0] = bb;
        r.sell[g - g0] = ss;
      }
      const pr = profileOf(r);
      const volume = new Float64Array(r.n);
      for (let j = 0; j < r.n; j++) volume[j] = r.buy[j] + r.sell[j];
      const prof: Profile = {
        i1: first,
        i2: last,
        low: r.dn(0),
        rowSize: ticks * fp.tickSize,
        volume,
        buy: r.buy,
        poc: pr.poc,
        vah: pr.va1,
        val: pr.va0,
        placement: "range",
        widthFraction: num(inp, "width") / 100,
        showPoc: bool(inp, "poc"),
        showVa: bool(inp, "va"),
        mode: str(inp, "display") === "Delta" ? "delta" : "split",
        upColor: str(inp, "upColor"),
        downColor: str(inp, "downColor"),
      };
      out.push(prof);
      if (shown > 0) done.set(ctx.bars.time[last], prof);
      shown++;
    }
    return { profiles: out };
  },
};

// ---------------------------------------------------------------- cluster search (Josh's Pine port)

const K_GENERIC = 0;
const K_ABSORB = 1;
const K_TRAP = 2;
const K_CONTEST = 3;
const K_WICKVOL = 4;
const M_VOL = 0;
const M_DELTA = 1;
const M_ASK = 2;
const M_BID = 3;
const M_IMB = 4;
const M_DOM = 6;
const LOOK_BUBBLE = 0;
const LOOK_DOT = 1;
const LOOK_SQUARE = 3;
const HIST_BARS = 5;
const GRID_MAX = 16384;
const K_TIP = "Higher k means fewer markers. Around 2.0 gives a few per 100 bars on most charts.";

interface Search {
  name: string;
  on: boolean;
  kind: number;
  metric: number;
  auto: boolean;
  k: number;
  mn: number;
  mx: number;
  rng: number;
  bars: number;
  dir: number;
  minImb: number;
  minPct: number;
  minVol: number;
  loc: number;
  ext: number;
  extRows: number;
  cdir: number;
  hMin: number;
  hMax: number;
  one: boolean;
  slots: number;
  sideOff: number;
  look: number;
  colA: string;
  colB: string;
  bMean: number;
  bVar: number;
  bN: number;
  fMean: number;
  fVar: number;
  fN: number;
}

const search = (p: Partial<Search> & { name: string }): Search => ({
  on: false,
  kind: 0,
  metric: 0,
  auto: true,
  k: 2,
  mn: 0,
  mx: 1e300,
  rng: 1,
  bars: 1,
  dir: 0,
  minImb: 0,
  minPct: 0,
  minVol: 0,
  loc: 0,
  ext: 0,
  extRows: 0,
  cdir: 0,
  hMin: 0,
  hMax: 1e300,
  one: true,
  slots: 4,
  sideOff: 0,
  look: 0,
  colA: BUY,
  colB: SELL,
  bMean: 0,
  bVar: 0,
  bN: 0,
  fMean: 0,
  fVar: 0,
  fN: 0,
  ...p,
});

interface BarFp {
  lo: number[];
  hi: number[];
  buy: number[];
  sell: number[];
  o: number;
  h: number;
  l: number;
  c: number;
}

interface Cand {
  lo: number;
  hi: number;
  strength: number;
  side: number;
  imb: number;
}

const LOCS = ["Any", "Body", "Upper wick", "Lower wick", "Any wick"];
const auto = (id: string, def: string, g: string) => s(id, "Threshold", def, ["Auto", "Manual"], { group: g });
const kIn = (id: string, def: number, g: string) => f(id, "Auto sensitivity (k)", def, 0.25, 6, 0.05, { group: g, tooltip: K_TIP });
const rngIn = (id: string, g: string) => i(id, "Price range (rows merged)", 1, 1, 10, { group: g });
const imbIn = (id: string, def: number, g: string) => f(id, "Min imbalance %", def, 0, 100, 1, { group: g });

const clusterSearchDef: IndicatorDef = {
  id: "cluster-search",
  name: "Cluster Search",
  short: "Cluster Search",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("preset", "Preset", "None", ["None", "Balanced", "Reversals", "Aggression", "Zone search", "Whale hunting", "Contested", "One-sided Trade", "Power Wick", "Quiet"], { group: "General", tooltip: "None uses the settings below. Any other preset overrides the settings it controls while selected; everything else stays as set below." }),
    i("rowTicks", "Row size (ticks per row)", 4, 1, 500, { group: "General" }),
    i("baseLen", "Auto baseline length (bars)", 100, 10, 2000, { group: "General", tooltip: "Auto mode compares each cluster with the largest cluster of recent bars. Higher k means fewer markers; around 2.0 gives a few per 100 bars on most charts." }),
    b("fastOn", "Fast baseline", false, { group: "Volume surge filters", tooltip: "Auto thresholds only. A cluster must also clear a threshold built from a short baseline, so the bar rises quickly when volume jumps, such as at the open. The first bars of a surge can still mark." }),
    i("fastLen", "Fast baseline length (bars)", 15, 3, 200, { group: "Volume surge filters" }),
    b("relOn", "Bar-relative filter", true, { group: "Volume surge filters", tooltip: "All threshold modes. A cluster must hold at least this share of its bar's volume, so a cluster that is only large because the whole bar is busy does not mark." }),
    f("relPct", "Min % of bar volume", 10, 0, 100, 1, { group: "Volume surge filters" }),

    b("vcOn", "Volume Cluster", true, { group: "Volume Cluster" }),
    auto("vcMode", "Auto", "Volume Cluster"),
    kIn("vcK", 2.5, "Volume Cluster"),
    f("vcMin", "Min volume", 500, 0, 1e8, 1, { group: "Volume Cluster" }),
    rngIn("vcRange", "Volume Cluster"),
    s("vcLoc", "Price location", "Any", LOCS, { group: "Volume Cluster" }),
    b("vcOne", "Only one per bar", true, { group: "Volume Cluster" }),

    b("dsOn", "Delta Spike", true, { group: "Delta Spike" }),
    auto("dsMode", "Auto", "Delta Spike"),
    kIn("dsK", 1.6, "Delta Spike"),
    f("dsMin", "Min |delta|", 200, 0, 1e8, 1, { group: "Delta Spike" }),
    rngIn("dsRange", "Delta Spike"),
    s("dsDir", "Delta direction", "Both", ["Both", "Positive only", "Negative only"], { group: "Delta Spike" }),
    imbIn("dsImb", 30, "Delta Spike"),
    b("dsOne", "Only one per bar", true, { group: "Delta Spike" }),

    b("abOn", "Absorption", true, { group: "Absorption", tooltip: "Positive delta near the high that sits in the upper wick (buyers absorbed), or negative delta near the low in the lower wick (sellers absorbed)." }),
    auto("abMode", "Auto", "Absorption"),
    kIn("abK", 1.5, "Absorption"),
    f("abMin", "Min |delta|", 200, 0, 1e8, 1, { group: "Absorption" }),
    rngIn("abRange", "Absorption"),
    i("abRows", "Max clusters from extreme", 2, 0, 20, { group: "Absorption" }),
    imbIn("abImb", 20, "Absorption"),

    b("trOn", "Trapped at Extreme", false, { group: "Trapped at Extreme", tooltip: "Failed breakout. Heavy delta at the extreme on a bar that closed with the aggressors (cluster at the body edge, not in the wick), then a later close back through the cluster. Marked on the confirming bar, with a line back to the cluster." }),
    auto("trMode", "Auto", "Trapped at Extreme"),
    kIn("trK", 1.75, "Trapped at Extreme"),
    f("trMin", "Min |delta|", 200, 0, 1e8, 1, { group: "Trapped at Extreme" }),
    rngIn("trRange", "Trapped at Extreme"),
    i("trRows", "Max clusters from extreme", 1, 0, 20, { group: "Trapped at Extreme" }),
    imbIn("trImb", 20, "Trapped at Extreme"),
    i("trConfirm", "Bars allowed to confirm", 3, 1, 20, { group: "Trapped at Extreme" }),

    b("ctOn", "Contested", true, { group: "Contested", tooltip: "Sellers hitting the bid in the upper wick, or buyers lifting the ask in the lower wick. The aggressor sits on the side of the rejection." }),
    auto("ctMode", "Auto", "Contested"),
    kIn("ctK", 1.5, "Contested"),
    f("ctMin", "Min aggressor volume", 300, 0, 1e8, 1, { group: "Contested" }),
    rngIn("ctRange", "Contested"),
    imbIn("ctImb", 70, "Contested"),

    b("osOn", "One-sided Trade", true, { group: "One-sided Trade", tooltip: "Large volume at a level where one side made up most of it." }),
    auto("osMode", "Auto", "One-sided Trade"),
    kIn("osK", 1.75, "One-sided Trade"),
    f("osMin", "Min volume", 1000, 0, 1e8, 1, { group: "One-sided Trade" }),
    rngIn("osRange", "One-sided Trade"),
    s("osDir", "Dominant side", "Both", ["Both", "Buy-dominant only", "Sell-dominant only"], { group: "One-sided Trade" }),
    imbIn("osImb", 80, "One-sided Trade"),
    b("osOne", "Only one per bar", true, { group: "One-sided Trade" }),

    b("pwOn", "Power Wick", true, { group: "Power Wick", tooltip: "Unusually large volume inside a wick. Colored by wick: lower wick uses the buy color, upper wick the sell color." }),
    auto("pwMode", "Auto", "Power Wick"),
    kIn("pwK", 2.5, "Power Wick"),
    f("pwMin", "Min volume", 300, 0, 1e8, 1, { group: "Power Wick" }),
    rngIn("pwRange", "Power Wick"),
    s("pwLoc", "Wick", "Either wick", ["Either wick", "Upper wick", "Lower wick"], { group: "Power Wick" }),
    b("pwOne", "Only one per bar", true, { group: "Power Wick" }),

    b("cuOn", "Custom search", false, { group: "Custom: Calculation" }),
    s("cuMetric", "Calculation mode", "Volume", ["Volume", "Delta", "Ask (buy) volume", "Bid (sell) volume", "Imbalance %", "% of bar volume"], { group: "Custom: Calculation" }),
    auto("cuMode", "Auto", "Custom: Calculation"),
    kIn("cuK", 2.0, "Custom: Calculation"),
    f("cuMin", "Min value", 500, 0, 1e8, 1, { group: "Custom: Calculation" }),
    f("cuMax", "Max value", 100000000, 0, 1e8, 1, { group: "Custom: Calculation" }),
    rngIn("cuRange", "Custom: Calculation"),
    i("cuBars", "Bars range (bars merged)", 1, 1, 5, { group: "Custom: Calculation" }),
    s("cuDir", "Delta direction", "Both", ["Both", "Positive delta", "Negative delta"], { group: "Custom: Filters" }),
    imbIn("cuImb", 0, "Custom: Filters"),
    f("cuPct", "Min % of bar volume", 0, 0, 100, 1, { group: "Custom: Filters" }),
    f("cuVol", "Min volume", 0, 0, 1e8, 1, { group: "Custom: Filters" }),
    s("cuLoc", "Price location", "Any", LOCS, { group: "Custom: Location" }),
    s("cuExt", "Distance from extreme", "Off", ["Off", "Near high", "Near low", "Near either"], { group: "Custom: Location" }),
    i("cuExtRows", "Max clusters from extreme", 2, 0, 50, { group: "Custom: Location" }),
    s("cuCdir", "Candle direction", "Any", ["Any", "Bullish", "Bearish"], { group: "Custom: Location" }),
    f("cuHMin", "Candle height min (clusters)", 0, 0, 500, 1, { group: "Custom: Location" }),
    f("cuHMax", "Candle height max (clusters)", 500, 0, 500, 1, { group: "Custom: Location" }),
    b("cuOne", "Only one per bar", true, { group: "Custom: Location" }),

    i("sizeMin", "Marker size (pt): at threshold", 14, 4, 72, { group: "Style", tooltip: "Size of a marker that just clears its threshold." }),
    i("sizeMax", "Marker size (pt): strongest", 24, 4, 72, { group: "Style", tooltip: "Size of a marker at 10x its threshold or more. Sizes in between follow the square root of strength." }),
    i("opacity", "Marker opacity %", 65, 10, 80, { group: "Style" }),
    c("cBuyHi", "Buy-side cluster", "#00E676", { group: "Style" }),
    c("cSellHi", "Sell-side cluster", "#FF1744", { group: "Style" }),
    c("cAbsBull", "Absorption (sellers absorbed)", "#4FC3F7", { group: "Style" }),
    c("cAbsBear", "Absorption (buyers absorbed)", "#FFB74D", { group: "Style" }),
    c("cTrapBull", "Trapped sellers", "#00E676", { group: "Style" }),
    c("cTrapBear", "Trapped buyers", "#FF1744", { group: "Style" }),
    c("cCuBuy", "Custom: positive delta", "#B388FF", { group: "Style" }),
    c("cCuSell", "Custom: negative delta", "#F48FB1", { group: "Style" }),
    c("cCtBull", "Contested: buyers in lower wick", "#00BCD4", { group: "Style" }),
    c("cCtBear", "Contested: sellers in upper wick", "#FF7043", { group: "Style" }),
    c("cOsBuy", "One-sided Trade: buy-dominant", "#69F0AE", { group: "Style" }),
    c("cOsSell", "One-sided Trade: sell-dominant", "#FF8A80", { group: "Style" }),
    c("cPwLower", "Power Wick: lower wick", "#FFD54F", { group: "Style" }),
    c("cPwUpper", "Power Wick: upper wick", "#BA68C8", { group: "Style" }),
  ],
  compute: (ctx, inp) => {
    const fp = footprint(ctx);
    const pre = str(inp, "preset");
    const preSet: Record<string, string> = { Balanced: "vc ds ab tr ct os pw", Reversals: "ab tr", Aggression: "ds cu", "Zone search": "cu", "Whale hunting": "cu", Contested: "ct", "One-sided Trade": "os", "Power Wick": "pw" };
    const ps = preSet[pre] ?? "";
    const presetOn = (key: string, val: boolean) => (ps === "" ? val : ps.includes(key));
    const isAgg = pre === "Aggression";
    const isZone = pre === "Zone search";
    const isWhale = pre === "Whale hunting";
    const isQuiet = pre === "Quiet";
    const isBal = pre === "Balanced";
    const isRev = pre === "Reversals";
    const isCuPre = isAgg || isZone || isWhale;
    const n_ = (id: string) => num(inp, id);
    const isAuto = (id: string) => str(inp, id) === "Auto";

    const vcK = isQuiet ? 2.75 : isBal ? 2.0 : n_("vcK");
    const dsK = isQuiet ? 2.75 : isBal ? 2.0 : isAgg ? 1.75 : n_("dsK");
    const dsImb = isAgg ? 40 : n_("dsImb");
    const abK = isQuiet ? 2.25 : isBal ? 1.75 : isRev ? 1.5 : n_("abK");
    const abRows = isRev ? 2 : n_("abRows");
    const trK = isQuiet ? 2.25 : isBal ? 1.75 : isRev ? 1.5 : n_("trK");
    const trRows = isRev ? 1 : n_("trRows");
    const ctK = isQuiet ? 2.75 : n_("ctK");
    const osK = isQuiet ? 2.75 : n_("osK");
    const pwK = isQuiet ? 2.75 : n_("pwK");
    const cuMetric = isAgg ? "Delta" : isZone || isWhale ? "Volume" : str(inp, "cuMetric");
    const cuAuto = isCuPre ? true : isAuto("cuMode");
    const cuK = isAgg ? 1.75 : isZone ? 1.5 : isWhale || isQuiet ? 2.75 : n_("cuK");
    const cuRange = isZone ? 3 : isWhale ? 1 : n_("cuRange");
    const cuBars = isWhale ? 1 : n_("cuBars");
    const cuImb = isAgg ? 50 : n_("cuImb");
    const cuPct = isZone ? 20 : n_("cuPct");
    const cuLoc = isAgg ? "Body" : isZone || isWhale ? "Any" : str(inp, "cuLoc");
    const cuExt = isCuPre ? "Off" : str(inp, "cuExt");
    const cuOne = isCuPre ? true : bool(inp, "cuOne");

    const baseLen = n_("baseLen");
    const alphaB = 2 / (baseLen + 1);
    const warm = Math.trunc(Math.min(20, Math.max(5, baseLen / 2)));
    const fastLen = n_("fastLen");
    const fastAlpha = 2 / (fastLen + 1);
    const fastWarm = Math.trunc(Math.min(20, Math.max(3, fastLen / 2)));
    const fastOn = bool(inp, "fastOn");
    const relOn = bool(inp, "relOn");
    const relPct = n_("relPct");

    // Searches (with their baselines), recent footprints, pending traps and drawn marks carry over
    // between runs: live updates only scan bars that closed since the last run.
    const st = memo(ctx, "cluster-search", inp).state;
    const sVc = (st.sVc ??= search({ name: "Volume Cluster", on: presetOn("vc", bool(inp, "vcOn")), kind: K_GENERIC, metric: M_VOL, auto: isAuto("vcMode"), k: vcK, mn: n_("vcMin"), rng: n_("vcRange"), loc: LOCS.indexOf(str(inp, "vcLoc")), one: bool(inp, "vcOne"), slots: 4, look: LOOK_BUBBLE, colA: str(inp, "cBuyHi"), colB: str(inp, "cSellHi") })) as Search;
    const sDs = (st.sDs ??= search({ name: "Delta Spike", on: presetOn("ds", bool(inp, "dsOn")), kind: K_GENERIC, metric: M_DELTA, auto: isAuto("dsMode"), k: dsK, mn: n_("dsMin"), rng: n_("dsRange"), dir: ["Both", "Positive only", "Negative only"].indexOf(str(inp, "dsDir")), minImb: dsImb, one: bool(inp, "dsOne"), slots: 4, look: LOOK_BUBBLE, colA: str(inp, "cBuyHi"), colB: str(inp, "cSellHi") })) as Search;
    const sAb = (st.sAb ??= search({ name: "Absorption", on: presetOn("ab", bool(inp, "abOn")), kind: K_ABSORB, metric: M_DELTA, auto: isAuto("abMode"), k: abK, mn: n_("abMin"), rng: n_("abRange"), extRows: abRows, minImb: n_("abImb"), one: false, slots: 2, look: LOOK_SQUARE, colA: str(inp, "cAbsBull"), colB: str(inp, "cAbsBear") })) as Search;
    const sTr = (st.sTr ??= search({ name: "Trapped", on: presetOn("tr", bool(inp, "trOn")), kind: K_TRAP, metric: M_DELTA, auto: isAuto("trMode"), k: trK, mn: n_("trMin"), rng: n_("trRange"), extRows: trRows, minImb: n_("trImb"), one: false, slots: 2, look: LOOK_SQUARE, colA: str(inp, "cTrapBull"), colB: str(inp, "cTrapBear") })) as Search;
    const sCu = (st.sCu ??= search({
      name: "Custom",
      on: presetOn("cu", bool(inp, "cuOn")),
      kind: K_GENERIC,
      metric: ["Volume", "Delta", "Ask (buy) volume", "Bid (sell) volume", "Imbalance %", "% of bar volume"].indexOf(cuMetric),
      auto: cuAuto,
      k: cuK,
      mn: n_("cuMin"),
      mx: n_("cuMax"),
      rng: cuRange,
      bars: cuBars,
      dir: ["Both", "Positive delta", "Negative delta"].indexOf(str(inp, "cuDir")),
      minImb: cuImb,
      minPct: cuPct,
      minVol: n_("cuVol"),
      loc: LOCS.indexOf(cuLoc),
      ext: ["Off", "Near high", "Near low", "Near either"].indexOf(cuExt),
      extRows: n_("cuExtRows"),
      cdir: ["Any", "Bullish", "Bearish"].indexOf(str(inp, "cuCdir")),
      hMin: n_("cuHMin"),
      hMax: n_("cuHMax"),
      one: cuOne,
      slots: 8,
      look: LOOK_DOT,
      colA: str(inp, "cCuBuy"),
      colB: str(inp, "cCuSell"),
    })) as Search;
    const sCt = (st.sCt ??= search({ name: "Contested", on: presetOn("ct", bool(inp, "ctOn")), kind: K_CONTEST, metric: M_DOM, auto: isAuto("ctMode"), k: ctK, mn: n_("ctMin"), rng: n_("ctRange"), minImb: n_("ctImb"), one: false, slots: 2, look: LOOK_DOT, colA: str(inp, "cCtBull"), colB: str(inp, "cCtBear") })) as Search;
    const sOs = (st.sOs ??= search({ name: "One-sided Trade", on: presetOn("os", bool(inp, "osOn")), kind: K_GENERIC, metric: M_VOL, sideOff: 2, auto: isAuto("osMode"), k: osK, mn: n_("osMin"), rng: n_("osRange"), dir: ["Both", "Buy-dominant only", "Sell-dominant only"].indexOf(str(inp, "osDir")), minImb: n_("osImb"), one: bool(inp, "osOne"), slots: 4, look: LOOK_BUBBLE, colA: str(inp, "cOsBuy"), colB: str(inp, "cOsSell") })) as Search;
    const sPw = (st.sPw ??= search({ name: "Power Wick", on: presetOn("pw", bool(inp, "pwOn")), kind: K_WICKVOL, metric: M_VOL, auto: isAuto("pwMode"), k: pwK, mn: n_("pwMin"), rng: n_("pwRange"), loc: ["Either wick", "Upper wick", "Lower wick"].indexOf(str(inp, "pwLoc")), one: bool(inp, "pwOne"), slots: 4, look: LOOK_BUBBLE, colA: str(inp, "cPwLower"), colB: str(inp, "cPwUpper") })) as Search;

    const metricValue = (m: number, buy: number, sell: number, totVol: number) => {
      const vol = buy + sell;
      switch (m) {
        case M_VOL:
          return vol;
        case M_DELTA:
          return Math.abs(buy - sell);
        case M_ASK:
          return buy;
        case M_BID:
          return sell;
        case M_DOM:
          return Math.max(buy, sell);
        case M_IMB:
          return vol > 0 ? (100 * Math.abs(buy - sell)) / vol : 0;
        default:
          return totVol > 0 ? (100 * vol) / totVol : 0;
      }
    };
    const threshold = (sr: Search) => {
      let t = NaN;
      if (!sr.auto) t = sr.mn > 0 ? sr.mn : 1e-12;
      else if (sr.bN >= warm) {
        t = Math.exp(sr.bMean + sr.k * Math.sqrt(Math.max(sr.bVar, 0))) - 1;
        if (fastOn && sr.fN >= fastWarm) t = Math.max(t, Math.exp(sr.fMean + sr.k * Math.sqrt(Math.max(sr.fVar, 0))) - 1);
      }
      return t;
    };
    const pushBaseline = (sr: Search, barMax: number) => {
      const x = Math.log(1 + barMax);
      if (sr.bN === 0) {
        sr.bMean = x;
        sr.bVar = 0;
      } else {
        const d = x - sr.bMean;
        sr.bMean += alphaB * d;
        sr.bVar = (1 - alphaB) * (sr.bVar + alphaB * d * d);
      }
      sr.bN++;
      if (sr.fN === 0) {
        sr.fMean = x;
        sr.fVar = 0;
      } else {
        const fd = x - sr.fMean;
        sr.fMean += fastAlpha * fd;
        sr.fVar = (1 - fastAlpha) * (sr.fVar + fastAlpha * fd * fd);
      }
      sr.fN++;
    };
    const clusterKey = (lo: number, anchor: number, w: number, N: number) => Math.floor(Math.floor((lo - anchor) / w + 0.5) / N);
    const addCand = (cs: Cand[], K: number, cd: Cand) => {
      if (cs.length < K) cs.push(cd);
      else {
        let mi = 0;
        cs.forEach((x, j) => {
          if (x.strength < cs[mi].strength) mi = j;
        });
        if (cd.strength > cs[mi].strength) cs[mi] = cd;
      }
    };
    const sizeMin = n_("sizeMin");
    const sizeMax = n_("sizeMax");
    const opacity = n_("opacity") / 100;
    const markers = (st.markers ??= []) as Marker[];
    const lines = (st.lines ??= []) as Line[];
    const drawMark = (sr: Search, bar: number, cd: Cand) => {
      const qty = Math.min(Math.max(cd.strength, 1), 10);
      const pts = Math.round(sizeMin + ((sizeMax - sizeMin) * (Math.sqrt(qty) - 1)) / (Math.sqrt(10) - 1));
      markers.push({ i: bar, shape: sr.look === LOOK_SQUARE ? "square" : "circle", position: "price", price: 0.5 * (cd.lo + cd.hi), color: alpha(cd.side % 2 === 0 ? sr.colA : sr.colB, opacity), border: alpha(cd.side % 2 === 0 ? sr.colA : sr.colB, 0.95), size: pts * 0.55 });
    };

    const fpHist = (st.fpHist ??= []) as BarFp[];
    const scan = (sr: Search, anchor: number, w: number): Cand[] => {
      const out: Cand[] = [];
      const N = Math.max(sr.rng, 1);
      const sz = fpHist.length;
      const M = Math.min(sr.bars, sz);
      let minK = NaN;
      let maxK = NaN;
      for (let j = sz - 1; j >= sz - M; j--) {
        const bb = fpHist[j];
        if (bb.lo.length) {
          const k0 = clusterKey(bb.lo[0], anchor, w, N);
          const k1 = clusterKey(bb.lo[bb.lo.length - 1], anchor, w, N);
          minK = minK !== minK || k0 < minK ? k0 : minK;
          maxK = maxK !== maxK || k1 > maxK ? k1 : maxK;
        }
      }
      if (minK !== minK) return out;
      const sp = Math.min(maxK - minK + 1, GRID_MAX);
      const gB = new Float64Array(sp);
      const gS = new Float64Array(sp);
      const gLo = new Float64Array(sp).fill(NaN);
      const gHi = new Float64Array(sp).fill(NaN);
      let totVol = 0;
      let H = fpHist[sz - 1].h;
      let L = fpHist[sz - 1].l;
      for (let j = sz - 1; j >= sz - M; j--) {
        const bb = fpHist[j];
        H = Math.max(H, bb.h);
        L = Math.min(L, bb.l);
        for (let r = 0; r < bb.lo.length; r++) {
          const lo = bb.lo[r];
          const g = clusterKey(lo, anchor, w, N) - minK;
          if (g < 0 || g >= sp) continue;
          gB[g] += bb.buy[r];
          gS[g] += bb.sell[r];
          if (gLo[g] !== gLo[g] || lo < gLo[g]) gLo[g] = lo;
          if (gHi[g] !== gHi[g] || bb.hi[r] > gHi[g]) gHi[g] = bb.hi[r];
          totVol += bb.buy[r] + bb.sell[r];
        }
      }
      const O = fpHist[sz - M].o;
      const C = fpHist[sz - 1].c;
      const bodyTop = Math.max(O, C);
      const bodyBot = Math.min(O, C);
      const rowH = w * N;
      const hRows = (H - L) / rowH;
      const thr = threshold(sr);
      const K = sr.one ? 1 : Math.min(sr.slots, 8);
      let barMax = 0;
      const er = sr.extRows;
      let candleOk = true;
      if (sr.cdir === 1 && !(C > O)) candleOk = false;
      if (sr.cdir === 2 && !(C < O)) candleOk = false;
      if (hRows < sr.hMin || hRows > sr.hMax) candleOk = false;
      for (let g = 0; g < sp; g++) {
        const bv = gB[g];
        const sv = gS[g];
        const vol = bv + sv;
        if (vol <= 0) continue;
        const delta = bv - sv;
        const v = metricValue(sr.metric, bv, sv, totVol);
        barMax = Math.max(barMax, v);
        if (!candleOk || thr !== thr || v < thr) continue;
        if (!sr.auto && v > sr.mx) continue;
        if (relOn && totVol > 0 && (100 * vol) / totVol < relPct) continue;
        const imb = (100 * delta) / vol;
        if (Math.abs(imb) < sr.minImb) continue;
        const lo = gLo[g];
        const hi = gHi[g];
        const mid = 0.5 * (lo + hi);
        const fromHigh = Math.max(0, Math.floor((H - hi) / rowH + 1e-9));
        const fromLow = Math.max(0, Math.floor((lo - L) / rowH + 1e-9));
        let side = delta >= 0 ? 0 : 1;
        if (sr.kind === K_GENERIC) {
          if (sr.dir === 1 && !(delta > 0)) continue;
          if (sr.dir === 2 && !(delta < 0)) continue;
          if (vol < sr.minVol) continue;
          if (totVol > 0 && (100 * vol) / totVol < sr.minPct) continue;
          if (sr.loc === 1 && !(mid >= bodyBot && mid <= bodyTop)) continue;
          if (sr.loc === 2 && !(mid > bodyTop)) continue;
          if (sr.loc === 3 && !(mid < bodyBot)) continue;
          if (sr.loc === 4 && !(mid > bodyTop || mid < bodyBot)) continue;
          if (sr.ext === 1 && fromHigh > er) continue;
          if (sr.ext === 2 && fromLow > er) continue;
          if (sr.ext === 3 && fromHigh > er && fromLow > er) continue;
          side += sr.sideOff;
        } else if (sr.kind === K_CONTEST) {
          if (mid > bodyTop && delta < 0) side = 3;
          else if (mid < bodyBot && delta > 0) side = 2;
          else continue;
        } else if (sr.kind === K_WICKVOL) {
          const upper = mid > bodyTop;
          const lower = mid < bodyBot;
          if (sr.loc === 0 && !(upper || lower)) continue;
          if (sr.loc === 1 && !upper) continue;
          if (sr.loc === 2 && !lower) continue;
          side = upper ? 3 : 2;
        } else if (sr.kind === K_ABSORB) {
          if (delta > 0) {
            if (fromHigh > er || !(mid > bodyTop)) continue;
            side = 1;
          } else if (delta < 0) {
            if (fromLow > er || !(mid < bodyBot)) continue;
            side = 0;
          } else continue;
        } else {
          if (delta > 0) {
            if (fromHigh > er || !(C > O) || mid > C) continue;
            side = 3;
          } else if (delta < 0) {
            if (fromLow > er || !(C < O) || mid < C) continue;
            side = 2;
          } else continue;
        }
        addCand(out, K, { lo, hi, strength: thr > 0 ? v / thr : v > 0 ? 10 : 1, side, imb });
      }
      if (barMax > 0) pushBaseline(sr, barMax);
      return out;
    };

    const pending = (st.pending ??= []) as (Cand & { barX: number })[];
    const trConfirm = n_("trConfirm");
    const confirmPending = (bar: number, C: number) => {
      let fired = 0;
      let j = 0;
      while (j < pending.length) {
        const p = pending[j];
        const buyersTrapped = p.side === 3;
        const confirmed = buyersTrapped ? C < p.lo : C > p.hi;
        const invalid = buyersTrapped ? C > p.hi : C < p.lo;
        const expired = bar - p.barX > trConfirm;
        if (confirmed && fired < 4) {
          const mid = 0.5 * (p.lo + p.hi);
          drawMark(sTr, bar, p);
          lines.push({ i1: p.barX, p1: mid, i2: bar, p2: mid, dashed: true, width: 1, color: alpha(buyersTrapped ? str(inp, "cTrapBear") : str(inp, "cTrapBull"), 0.8) });
          fired++;
          pending.splice(j, 1);
        } else if (confirmed || invalid || expired) pending.splice(j, 1);
        else j++;
      }
    };

    const ticks = Math.max(1, n_("rowTicks"));
    const rows = new Rows();
    const { open, high, low, close } = ctx.bars;
    // Confirmed bars only: a developing bar's footprint changes until it closes.
    const [from0, to] = span(ctx, fp, Infinity, true);
    const from = Math.max(from0, (st.next as number | undefined) ?? from0);
    for (let k = from; k < to; k++) {
      const cur: BarFp = { lo: [], hi: [], buy: [], sell: [], o: open[k], h: high[k], l: low[k], c: close[k] };
      let anchor = NaN;
      let w = NaN;
      if (mergeRows(fp, k, ticks, rows)) {
        anchor = rows.dn(0);
        w = ticks * fp.tickSize;
        for (let j = 0; j < rows.n; j++) {
          if (rows.buy[j] + rows.sell[j] > 0) {
            cur.lo.push(rows.dn(j));
            cur.hi.push(rows.up(j));
            cur.buy.push(rows.buy[j]);
            cur.sell.push(rows.sell[j]);
          }
        }
      }
      fpHist.push(cur);
      if (fpHist.length > HIST_BARS) fpHist.shift();
      // Confirm earlier trapped clusters with this bar's close.
      if (sTr.on) confirmPending(k, close[k]);
      if (!(w > 0)) continue;
      // Same order as the Pine version (each search keeps its own baseline).
      for (const sr of [sVc, sDs, sAb]) if (sr.on) for (const cd of scan(sr, anchor, w)) drawMark(sr, k, cd);
      if (sTr.on) {
        for (const cd of scan(sTr, anchor, w)) {
          if (pending.length >= 16) pending.shift();
          pending.push({ ...cd, barX: k });
        }
      }
      for (const sr of [sCu, sPw, sOs, sCt]) if (sr.on) for (const cd of scan(sr, anchor, w)) drawMark(sr, k, cd);
    }
    st.next = Math.max(from, to);
    return { markers, lines };
  },
};

export const FOOTPRINT_DEFS: IndicatorDef[] = [imbalanceDef, stackedDef, unfinishedDef, nakedPocDef, absorptionDef, largeTradesDef, sweepsDef, deltaProfileDef, clusterSearchDef];
