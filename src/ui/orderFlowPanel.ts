/**
 * Order flow side panel (right of the charts), following the active chart's
 * symbol. Two tabs:
 *
 * - Smart Tape: aggressive orders (prints combined into the order that sent
 *   them), filtered by size and side, newest first.
 * - DOM: the order book, asks above and bids below the spread, with each
 *   level's size and the running total from the spread out, either every
 *   price (Full depth) or grouped into price buckets.
 *
 * Under both, when there's an order book: the book imbalance.
 */
import type { TradeTape } from "../data/tradeTape";
import type { DepthBook } from "../data/depth";
import { ladderBook } from "../data/depth";
import { bucketSizes, groupBook, imbalance, medianSize, stepTicks, type Book } from "../orderflow/bookView";
import { BookImbalanceView } from "./bookImbalance";
import type { DataFeed } from "../data/feed";
import { scaledSize, type SymbolTrades } from "../data/tradeTape";
import type { SymbolSpec } from "../data/types";
import { fmtHMS, wallClock } from "../time";
import { chartTheme, tc } from "../chart/theme";
import { fmtSmall } from "../orderflow/footprint";
import { decimalsFor } from "../chart/priceScale";
import { motionOn } from "./motion";

const TAPE_ROWS = 400;
const ROW_H = 18;
const HEAD_H = 20;
const SPREAD_H = 28;
const FOOT_H = 24;
/** A DOM cell's flash when its size changes (ms). */
const DOM_FLASH_MS = 380;
/** Fewest ms between ladder redraws (about 30 a second). */
const DOM_MIN_GAP_MS = 30;
/** Number formats by decimals (making one per price is slow). */
const PRICE_FORMATS = new Map<number, Intl.NumberFormat>();
function priceFormat(dec: number): Intl.NumberFormat {
  let f = PRICE_FORMATS.get(dec);
  if (!f) PRICE_FORMATS.set(dec, (f = new Intl.NumberFormat("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })));
  return f;
}
/** How strong a DOM cell's flash starts (it fades from there). Was 0.55. */
const DOM_FLASH_ALPHA = 0.28;
/** A level this many times the median size is marked as large. */
const LARGE_X = 3;
const LARGE_COLOR = "#F7A600";
const GROUP_KEY = "b3ar-charts:dom-group";
/** Which tab (Smart Tape or DOM) was open last. */
const TAB_KEY = "b3ar-charts:ofp-tab";
/** Book imbalance band: this share of the mid price each side (10 bp). */
const OBI_BAND = 0.001;

interface TapeRow {
  time: string;
  price: number;
  size: number;
  buy: boolean;
  /** A big print that arrived live: when its flash started. */
  flashAt?: number;
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export class OrderFlowPanel {
  readonly root = h("aside", "ofp hidden");
  readonly button = h("button", "tb-btn ofp-toggle", "Tape / DOM");
  private readonly tabs = h("div", "ofp-tabs");
  private readonly tapeView = h("div", "ofp-tape");
  private readonly domView = h("div", "ofp-dom hidden");
  private readonly tapeList = h("div", "ofp-list");
  private readonly canvas = h("canvas", "ofp-canvas");
  private readonly minIn = h("input", "ofp-in");
  private readonly bigIn = h("input", "ofp-in");
  private readonly sideSel = h("select", "ofp-in");
  private readonly combineSel = h("select", "ofp-in");
  private readonly note = h("div", "ofp-note");

  private feed: DataFeed | null = null;
  private spec: SymbolSpec | null = null;
  private trades: SymbolTrades | null = null;
  private depth: DepthBook | null = null;
  private unsub: (() => void) | null = null;
  private tab: "tape" | "dom" = "tape";
  /** When the tape last got new rows (they slide in only when it's not streaming nonstop). */
  private tapeAt = 0;
  /** Sizes as last drawn ("b"/"a" + bucket price in ticks), to spot changes. */
  private domPrev: { key: string; sizes: Map<string, number> } | null = null;
  /** Size cells flashing: "b"/"a" + bucket price → when, and whether the size went up. */
  private domFlash = new Map<string, { t0: number; up: boolean }>();
  /** When the ladder was last drawn (rAF time). */
  private domDrawnAt = 0;
  /** Grouping: 0 = full depth, 1–3 = the bucket sizes for the symbol's price. */
  private group = 1;
  private readonly groupBar = h("div", "ofp-seg");
  private readonly obi = new BookImbalanceView();
  private raf = 0;
  /** Version of the live book the DOM last drew. */
  private ladderDrawn = -1;
  private tz = "America/New_York";

  // Smart Tape state
  private rows: TapeRow[] = [];
  private pos = 0;
  /** tape.shifted when pos was set (past trades put in front move every index). */
  private tapeShift = 0;

  constructor() {
    const tapeTab = h("button", "ofp-tab active", "Smart Tape");
    const domTab = h("button", "ofp-tab", "DOM");
    tapeTab.onclick = () => this.setTab("tape", tapeTab, domTab);
    domTab.onclick = () => this.setTab("dom", domTab, tapeTab);
    this.tabs.append(tapeTab, domTab);

    // Tape filters
    this.minIn.type = this.bigIn.type = "number";
    this.minIn.min = this.bigIn.min = "0";
    this.minIn.step = this.bigIn.step = "any";
    this.loadFilters();
    for (const o of ["Both", "Buys", "Sells"]) this.sideSel.append(new Option(o, o));
    for (const o of ["By order", "Same timestamp", "Each print"]) this.combineSel.append(new Option(o, o));
    const refilter = () => {
      localStorage.setItem(this.filterKey("min"), this.minIn.value);
      localStorage.setItem(this.filterKey("big"), this.bigIn.value);
      this.resetTape();
    };
    for (const el of [this.minIn, this.bigIn, this.sideSel, this.combineSel]) el.onchange = refilter;
    const filters = h("div", "ofp-filters");
    const lab = (t: string, el: HTMLElement) => {
      const l = h("label", "ofp-label", t);
      l.append(el);
      return l;
    };
    filters.append(lab("Min", this.minIn), lab("Big", this.bigIn), lab("Side", this.sideSel), lab("Combine", this.combineSel));
    const head = h("div", "ofp-head");
    head.append(h("span", "", "Time"), h("span", "", "Price"), h("span", "", "Size"));
    this.tapeView.append(filters, head, this.tapeList);

    // DOM
    const saved = localStorage.getItem(GROUP_KEY);
    if (saved !== null && /^[0-3]$/.test(saved)) this.group = Number(saved);
    const domBar = h("div", "ofp-filters");
    domBar.append(this.groupBar);
    this.domView.append(domBar, this.canvas);
    new ResizeObserver(() => this.schedule()).observe(this.domView);
    // The book changes between trades too: redraw when it moved, and update the imbalance.
    setInterval(() => this.bookTick(), 200);

    this.root.append(this.tabs, this.tapeView, this.domView, this.obi.root, this.note);
    this.button.title = "Smart Tape and DOM ladder";
    this.button.onclick = () => this.toggle();
    if (localStorage.getItem("b3ar-charts:ofp-open") === "1") this.root.classList.remove("hidden");
    // The tab open last time.
    if (localStorage.getItem(TAB_KEY) === "dom") this.setTab("dom", domTab, tapeTab);
  }

  get open(): boolean {
    return !this.root.classList.contains("hidden");
  }

  toggle(): void {
    this.root.classList.toggle("hidden");
    this.button.classList.toggle("active", this.open);
    localStorage.setItem("b3ar-charts:ofp-open", this.open ? "1" : "0");
    window.dispatchEvent(new Event("resize"));
    this.schedule();
  }

  private setTab(tab: "tape" | "dom", on: HTMLElement, off: HTMLElement): void {
    this.tab = tab;
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      /* not remembered */
    }
    on.classList.add("active");
    off.classList.remove("active");
    this.tapeView.classList.toggle("hidden", tab !== "tape");
    this.domView.classList.toggle("hidden", tab !== "dom");
    this.schedule();
  }

  setTimeZone(tz: string): void {
    this.tz = tz;
    this.resetTape();
  }

  /** Forgets the feed so the next `attach` loads it again (its data was replaced). */
  reset(): void {
    this.feed = null;
  }

  /** Size filters are kept per kind of market: contracts for futures, coins for crypto, shares for stocks. */
  private filterKey(which: "min" | "big"): string {
    const k = this.spec?.kind;
    return `b3ar-charts:tape-${which}${k === "crypto" ? "-crypto" : k === "stock" ? "-stock" : ""}`;
  }

  private loadFilters(): void {
    const k = this.spec?.kind;
    const [min, big] = k === "crypto" ? ["0.5", "2"] : k === "stock" ? ["100", "1000"] : ["5", "25"];
    this.minIn.value = localStorage.getItem(this.filterKey("min")) ?? min;
    this.bigIn.value = localStorage.getItem(this.filterKey("big")) ?? big;
  }

  /** Follows a feed and symbol (call when the data source or the active chart's symbol changes). */
  async attach(feed: DataFeed, spec: SymbolSpec): Promise<void> {
    if (this.feed === feed && this.spec?.symbol === spec.symbol) return;
    this.unsub?.();
    this.unsub = null;
    this.feed = feed;
    const kindChanged = this.spec?.kind !== spec.kind;
    this.spec = spec;
    if (kindChanged) this.loadFilters();
    this.trades = null;
    this.depth = null;
    this.button.classList.toggle("active", this.open);
    try {
      this.trades = feed.getTrades ? await feed.getTrades(spec.symbol) : null;
      this.depth = feed.getDepth ? await feed.getDepth(spec.symbol) : null;
    } catch {
      this.trades = null;
    }
    if (this.feed !== feed) return;
    this.note.textContent = !this.trades ? "This data source has no trades." : !this.depth ? "The DOM needs order book data: a live crypto source, live CME futures (Databento, Rithmic or Ironbeam), or a Databento replay." : "";
    if (this.trades && feed.subscribeTrades) this.unsub = feed.subscribeTrades(spec.symbol, () => this.schedule());
    this.obi.reset(`${spec.symbol}|${feed.name}`);
    if (!this.depth) this.obi.hide();
    this.domPrev = null;
    this.domFlash.clear();
    this.renderGroups();
    this.resetTape();
  }

  private schedule(): void {
    if (this.raf || !this.open) return;
    this.raf = requestAnimationFrame((now) => {
      this.raf = 0;
      if (this.tab === "tape") this.updateTape();
      else if (now - this.domDrawnAt < DOM_MIN_GAP_MS) {
        // A busy book (and fading flashes) would redraw the ladder every frame: 30 a second is plenty.
        this.schedule();
      } else {
        this.domDrawnAt = now;
        this.drawDom();
      }
    });
  }

  // ---------------------------------------------------------------- Smart Tape

  private resetTape(): void {
    this.rows = [];
    const tape = this.trades?.tape;
    // Start a little back so the list isn't empty.
    this.pos = tape ? Math.max(0, tape.length - 20000) : 0;
    this.tapeShift = tape?.shifted ?? 0;
    this.tapeList.innerHTML = "";
    this.schedule();
  }

  private updateTape(): void {
    const t = this.trades;
    if (!t) return;
    const tape = t.tape;
    // Whole contracts for futures; any size for crypto (0.5 BTC).
    const floor = this.spec?.kind === "crypto" ? 0 : 1;
    const min = Math.max(floor, Number(this.minIn.value) || floor);
    const big = Math.max(floor || 1e-9, Number(this.bigIn.value) || 1);
    const side = this.sideSel.value;
    const combine = this.combineSel.value;
    const byOrder = combine === "By order" && tape.hasOrders;
    const each = combine === "Each print";
    const added: TapeRow[] = [];
    this.followShift(tape);
    let k = this.pos;
    const end = tape.length;
    while (k < end) {
      const start = k;
      const sd = tape.side[k];
      const ord = tape.order[k];
      const t0 = tape.time[k];
      let size = 0;
      let pv = 0;
      do {
        const s = scaledSize(tape.size[k], t.sizeScale);
        size += s;
        pv += s * tape.priceTicks[k];
        k++;
      } while (!each && k < end && (byOrder ? ord !== 0 && tape.order[k] === ord : tape.side[k] === sd && tape.time[k] === t0));
      // The last order may still be filling: keep it for the next update.
      if (k === end && !each && end - start > 0 && this.feedLive()) {
        k = start;
        break;
      }
      if (size < min) continue;
      const buy = sd > 0;
      if ((side === "Buys" && !buy) || (side === "Sells" && buy)) continue;
      added.push({ time: fmtHMS(wallClock(t0, this.tz)) + `.${String(Math.floor((t0 % 1) * 1000)).padStart(3, "0")}`, price: Math.round(pv / size) * tape.tickSize, size, buy });
    }
    this.pos = k;
    if (!added.length) return;
    const cues = motionOn.liveCues();
    const now = performance.now();
    // Only prints arriving live flash, not the history the tape starts with.
    if (cues && this.rows.length) for (const r of added) if (r.size >= big) r.flashAt = now;
    this.rows = [...added.reverse(), ...this.rows].slice(0, TAPE_ROWS);
    const dec = decimalsFor(tape.tickSize);
    const fresh = Math.min(added.length, this.rows.length);
    let html = "";
    for (const r of this.rows) {
      const strength = Math.min(1, r.size / (big * 2));
      const bg = tc(r.buy ? `rgba(38,166,154,${(0.08 + 0.5 * strength).toFixed(2)})` : `rgba(239,83,80,${(0.08 + 0.5 * strength).toFixed(2)})`);
      // New big prints flash in their side's color. The rows are rebuilt on every update, so a
      // flash picks up where it was (a negative delay) instead of restarting or being cut short.
      const age = r.flashAt === undefined ? Infinity : now - r.flashAt;
      const flash = age < 700;
      const cls = `ofp-row${r.size >= big ? " big" : ""}${flash ? (r.buy ? " flash buy" : " flash sell") : ""}`;
      html += `<div class="${cls}" style="background:${bg}${flash ? `;animation-delay:-${Math.round(age)}ms` : ""}">`;
      html += `<span>${r.time}</span><span>${r.price.toFixed(dec)}</span><span>${fmtSmall(r.size)}</span></div>`;
    }
    const list = this.tapeList;
    const wasAt = this.tapeAt;
    this.tapeAt = performance.now();
    list.innerHTML = `<div class="ofp-rows">${html}</div>`;
    // New rows push the list down smoothly, unless prints are streaming in nonstop (then it
    // would never sit still), there are many at once, or the list is scrolled to read older prints.
    const inner = list.firstElementChild as HTMLElement | null;
    const rowH = (inner?.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;
    if (cues && inner && rowH && fresh <= 6 && list.scrollTop === 0 && this.tapeAt - wasAt > 150 && typeof inner.animate === "function") {
      inner.animate([{ transform: `translateY(${-fresh * rowH}px)` }, { transform: "translateY(0)" }], { duration: 140, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
      for (let n = 0; n < fresh; n++) (inner.children[n] as HTMLElement).animate([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
    }
  }

  /** Live / replay-playing feeds can still add prints to the newest order. */
  private feedLive(): boolean {
    return !!this.feed && this.spec !== null && this.feed.state(this.spec.symbol) === "live";
  }

  // ---------------------------------------------------------------- DOM

  /** Moves the saved tape position past trades put in front since it was set. */
  private followShift(tape: TradeTape): void {
    const d = tape.shifted - this.tapeShift;
    if (!d) return;
    this.tapeShift = tape.shifted;
    this.pos += d;
  }

  /** Price of the symbol now (last trade, else the book's mid). */
  private refPrice(): number {
    const tape = this.trades?.tape;
    if (tape?.length) return tape.priceTicks[tape.length - 1] * tape.tickSize;
    const d = this.depth;
    const b = d ? ladderBook(d) : null;
    return b?.bid.length ? b.bid[0][0] * (d?.tickSize ?? 0) : NaN;
  }

  /** The grouping buttons: Full depth and the three bucket sizes for this symbol's price. */
  private renderGroups(): void {
    const spec = this.spec;
    this.groupBar.innerHTML = "";
    if (!spec) return;
    const sizes = bucketSizes(this.refPrice(), spec.tickSize);
    const labels = ["Full depth", ...sizes.map((x) => String(+x.toFixed(8)))];
    if (this.group >= labels.length) this.group = labels.length - 1;
    labels.forEach((label, i) => {
      const b = h("button", `ofp-seg-btn${i === this.group ? " active" : ""}`, label);
      b.title = i ? `Group the book into rows of ${label}` : "Every price with resting orders";
      b.onclick = () => {
        this.group = i;
        localStorage.setItem(GROUP_KEY, String(i));
        this.domPrev = null;
        this.domFlash.clear();
        this.renderGroups();
        this.schedule();
      };
      this.groupBar.append(b);
    });
    this.groupKey = labels.join("|");
  }
  private groupKey = "";

  /** Bucket size in ticks for the chosen grouping (1 = full depth). */
  private step(): number {
    const spec = this.spec;
    if (!spec || !this.group) return 1;
    const sizes = bucketSizes(this.refPrice(), spec.tickSize);
    return stepTicks(sizes[Math.min(this.group, sizes.length) - 1], spec.tickSize);
  }

  /** The book now (ticks), or null without one. */
  private book(): Book | null {
    const d = this.depth;
    if (!d || (!d.length && !d.ladder)) return null;
    // Deep rows (several ticks each) sit at their high price, so grouping keeps each in its bucket.
    return ladderBook(d, "high");
  }

  /** Every 200 ms: redraw the DOM if the book moved, and update the imbalance. */
  private bookTick(): void {
    if (!this.open || !this.spec) return;
    const d = this.depth;
    if (!d) return;
    const lad = d.ladder;
    if (this.tab === "dom" && (!lad || lad.version !== this.ladderDrawn)) this.schedule();
    // Bucket sizes follow the price: a symbol that moves into another decade gets new ones.
    if (this.groupKey && this.spec) {
      const sizes = bucketSizes(this.refPrice(), this.spec.tickSize);
      if (["Full depth", ...sizes.map((x) => String(+x.toFixed(8)))].join("|") !== this.groupKey) this.renderGroups();
    }
    const book = this.book();
    if (!book) return this.obi.update(null, "");
    const tick = d.tickSize;
    const mid = book.bid.length && book.ask.length ? ((book.bid[0][0] + book.ask[0][0]) / 2) * tick : NaN;
    const im = imbalance(book, mid === mid ? (mid * OBI_BAND) / tick : 0);
    const pct = im && mid === mid ? (im.band * tick * 100) / mid : NaN;
    this.obi.update(im, pct === pct ? `±${pct < 0.1 ? pct.toFixed(3) : pct.toFixed(2)}%` : "");
  }

  private drawDom(): void {
    const spec = this.spec;
    const cv = this.canvas;
    const W = this.domView.clientWidth;
    const H = this.domView.clientHeight - 34;
    if (W <= 0 || H <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    cv.style.width = `${W}px`;
    cv.style.height = `${H}px`;
    const g = cv.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    const th = chartTheme();
    g.fillStyle = th.background;
    g.fillRect(0, 0, W, H);
    if (!spec) return;
    const d = this.depth;
    this.ladderDrawn = d?.ladder?.version ?? -1;
    const raw = this.book();
    g.font = `11px ${th.font}`;
    g.textBaseline = "middle";
    const message = (text: string) => {
      g.fillStyle = th.muted;
      g.textAlign = "center";
      g.fillText(text, W / 2, H / 2);
    };
    if (!raw) return message(d ? "Waiting for the order book…" : "No order book for this data source");
    if (!raw.bid.length && !raw.ask.length) return message("Waiting for the order book…");
    const tick = spec.tickSize;
    const step = this.step();
    const book = groupBook(raw, step);
    const dec = Math.max(0, Math.min(decimalsFor(tick), step > 1 ? decimalsFor(step * tick) : 99));
    const nf = priceFormat(dec);
    const fmtP = (p: number) => nf.format(p * tick);

    // Layout: header, asks (best at the bottom), spread, bids (best at the top), totals.
    const perSide = Math.max(1, Math.floor((H - HEAD_H - SPREAD_H - FOOT_H) / ROW_H / 2));
    const asks = book.ask.slice(0, perSide);
    const bids = book.bid.slice(0, perSide);
    const cum = (side: [number, number][]) => {
      let t = 0;
      return side.map(([, q]) => (t += q));
    };
    const askTot = cum(asks);
    const bidTot = cum(bids);
    const maxSize = Math.max(1e-12, ...asks.map((r) => r[1]), ...bids.map((r) => r[1]));
    const maxTot = Math.max(1e-12, askTot[askTot.length - 1] ?? 0, bidTot[bidTot.length - 1] ?? 0);
    const large = medianSize([asks, bids]) * LARGE_X;
    const asksTop = HEAD_H + (perSide - asks.length) * ROW_H;
    const spreadY = HEAD_H + perSide * ROW_H;
    const bidsTop = spreadY + SPREAD_H;

    // Columns: Price (left) | Size (right-aligned) | Total (right-aligned).
    const xPrice = 10;
    const sizeL = W * 0.38;
    const sizeR = W * 0.66;
    const totL = W * 0.7;
    const totR = W - 8;

    // Size changes since the last draw.
    const now = performance.now();
    const cues = motionOn.liveCues();
    const key = `${spec.symbol}|${step}`;
    const prev = this.domPrev?.key === key ? this.domPrev.sizes : null;
    const sizes = new Map<string, number>();
    for (const [c, side] of [
      ["a", asks],
      ["b", bids],
    ] as const) {
      for (const [p, q] of side) {
        const k = c + p;
        sizes.set(k, q);
        const old = prev?.get(k);
        if (cues && prev && old !== q) this.domFlash.set(k, { t0: now, up: q > (old ?? 0) });
      }
    }
    this.domPrev = { key, sizes };
    for (const [k, v] of this.domFlash) if (now - v.t0 >= DOM_FLASH_MS) this.domFlash.delete(k);

    const row = (y: number, p: number, q: number, tot: number, isBid: boolean) => {
      const color = isBid ? th.up : th.down;
      const ym = y + ROW_H / 2;
      // Bars: total (faint, from the right edge), size (stronger, ending at the size column).
      g.globalAlpha = 0.14;
      g.fillStyle = color;
      const tw = (tot / maxTot) * (totR - totL + 6);
      g.fillRect(totR + 6 - tw, y + 1, tw, ROW_H - 2);
      g.globalAlpha = 0.3;
      const sw = (q / maxSize) * (sizeR - sizeL + 6);
      g.fillRect(sizeR + 6 - sw, y + 1, sw, ROW_H - 2);
      // Flash under the size: green when it grew, red when it shrank.
      const fl = this.domFlash.get((isBid ? "b" : "a") + p);
      if (fl) {
        const k = 1 - (now - fl.t0) / DOM_FLASH_MS;
        g.globalAlpha = DOM_FLASH_ALPHA * k * k;
        g.fillStyle = fl.up ? "#00E676" : "#FF1744";
        g.fillRect(sizeL, y, sizeR - sizeL + 6, ROW_H - 1);
      }
      g.globalAlpha = 1;
      const big = large > 0 && q >= large;
      if (big) {
        g.fillStyle = LARGE_COLOR;
        g.fillRect(2, y + 3, 2, ROW_H - 6);
      }
      g.font = `11px ${th.font}`;
      g.textAlign = "left";
      g.fillStyle = color;
      g.fillText(fmtP(p), xPrice, ym);
      g.textAlign = "right";
      g.font = `${big ? "700 " : ""}11px ${th.font}`;
      g.fillStyle = big ? LARGE_COLOR : th.textStrong;
      g.fillText(fmtSmall(q), sizeR, ym);
      g.font = `11px ${th.font}`;
      g.fillStyle = th.muted;
      g.fillText(fmtSmall(tot), totR, ym);
    };
    // Asks: best (lowest) next to the spread.
    for (let i = 0; i < asks.length; i++) row(asksTop + (asks.length - 1 - i) * ROW_H, asks[i][0], asks[i][1], askTot[i], false);
    for (let i = 0; i < bids.length; i++) row(bidsTop + i * ROW_H, bids[i][0], bids[i][1], bidTot[i], true);

    // Header.
    g.font = `10px ${th.font}`;
    g.fillStyle = th.muted;
    g.textAlign = "left";
    g.fillText("Price", xPrice, HEAD_H / 2);
    g.textAlign = "right";
    g.fillText("Size", sizeR, HEAD_H / 2);
    g.fillText("Total", totR, HEAD_H / 2);

    // Spread row: last price (colored by the side that traded), spread in price and basis points.
    const bb = raw.bid[0]?.[0];
    const ba = raw.ask[0]?.[0];
    g.fillStyle = "rgba(128,128,128,0.08)";
    g.fillRect(0, spreadY + 2, W, SPREAD_H - 4);
    const tape = this.trades?.tape;
    const lastP = tape?.length ? tape.priceTicks[tape.length - 1] : bb !== undefined && ba !== undefined ? (bb + ba) / 2 : NaN;
    const lastSide = tape?.length ? tape.side[tape.length - 1] : 0;
    const fullDec = decimalsFor(tick);
    g.font = `700 14px ${th.font}`;
    g.textAlign = "left";
    g.fillStyle = lastSide > 0 ? th.up : lastSide < 0 ? th.down : th.textStrong;
    const lastText = lastP === lastP ? priceFormat(fullDec).format(lastP * tick) : "";
    g.fillText(lastText, xPrice, spreadY + SPREAD_H / 2);
    if (bb !== undefined && ba !== undefined) {
      const sp = (ba - bb) * tick;
      const mid = ((ba + bb) / 2) * tick;
      g.font = `10px ${th.font}`;
      g.fillStyle = th.muted;
      g.textAlign = "right";
      const bp = (sp / mid) * 1e4;
      g.fillText(`Spread ${sp.toFixed(fullDec)} · ${bp < 0.01 ? "<0.01" : bp.toFixed(2)} bp`, totR, spreadY + SPREAD_H / 2);
    }

    // Totals: everything shown on each side, as two bars, and how lopsided it is.
    const fy = H - FOOT_H / 2;
    const bt = bidTot[bidTot.length - 1] ?? 0;
    const at = askTot[askTot.length - 1] ?? 0;
    g.fillStyle = "rgba(128,128,128,0.25)";
    g.fillRect(0, H - FOOT_H, W, 1);
    g.font = `11px ${th.font}`;
    g.textAlign = "left";
    g.fillStyle = th.up;
    g.fillText(fmtSmall(bt), xPrice, fy);
    const pct = bt + at > 0 ? ((bt - at) / (bt + at)) * 100 : 0;
    g.textAlign = "right";
    g.fillStyle = pct > 0 ? th.up : pct < 0 ? th.down : th.muted;
    g.fillText(`${pct > 0 ? "+" : ""}${pct.toFixed(0)}%`, totR, fy);
    const atText = fmtSmall(at);
    const barL = xPrice + 52;
    const barR = totR - 92;
    g.fillStyle = th.down;
    g.textAlign = "right";
    g.fillText(atText, totR - 44, fy);
    if (barR > barL && bt + at > 0) {
      const split = barL + ((barR - barL) * bt) / (bt + at);
      g.fillStyle = th.up;
      g.fillRect(barL, fy - 2, split - barL - 1, 4);
      g.fillStyle = th.down;
      g.fillRect(split + 1, fy - 2, barR - split - 1, 4);
    }
    g.globalAlpha = 1;
    // Keep drawing while cells are fading.
    if (this.domFlash.size) this.schedule();
  }
}
