/**
 * Custom canvas chart engine: a price pane (candles + overlay indicators)
 * and any number of indicator panes stacked below it, sharing one time axis.
 *
 * Two stacked canvases: `main` (bars, indicators, axes) is redrawn when data,
 * indicators or the viewport change; `overlay` (crosshair) is redrawn on mouse
 * moves only. Candles are drawn in device pixels so they stay crisp at any
 * display scaling.
 */
import { loadingImageSize, loadingImageUrl } from "../ui/loadingImage";
import type { BarSeries } from "../data/barSeries";
import type { BarUpdate, SymbolSpec, Timeframe } from "../data/types";
import { IndicatorEngine, type Instance, type SeriesProvider } from "../indicators/engine";
import { CHART_TYPES, styleFor, type SeriesStyle } from "./chartTypes";
import { drawSeries, lastColor, seriesRange } from "./drawSeries";
import { clock } from "../clock";
import { debugState } from "./debug";
import { FOOTPRINT_SPACING, drawFootprint, drawFootprintStats, footprintStatsHeight, type LiveFootprint } from "./drawFootprint";
import { Rows, fmtDelta, fmtSmall, fmtVol, footprintFor, mergeRows, profileOf, type Footprint } from "../orderflow/footprint";

const tooltipRows = new Rows();
import type { SymbolTrades } from "../data/tradeTape";
import { DrawingLayer } from "../drawings/layer";
import { drawingState } from "../drawings/state";
import type { View } from "../drawings/types";
import { findIndicator } from "../indicators/registry";
import { LAYER_KEY, type ComputeContext, type Inputs, type PlotDef, type SavedIndicator, type StyleOverride, type ValueFormat } from "../indicators/types";
import { DEFAULT_DISPLAY_TZ, wallClock } from "../time";
import {
  drawBackground,
  drawDrawings,
  drawGradientFill,
  drawHLine,
  drawPaneCandles,
  drawPlot,
  drawPlotFill,
  fillStyle,
  hlineStyle,
  plotStyle,
  type DrawEnv,
} from "./drawIndicators";
import { PriceScale, decimalsFor } from "./priceScale";
import { chartTheme, setAlpha, tc, textOn, type ChartTheme } from "./theme";
import { motionOn } from "../ui/motion";
import { userDefaults } from "../indicators/userDefaults";
import { FACTORY_CHART_SETTINGS, type ChartSettings } from "./chartSettings";
import { EMPTY_LEVEL, type DepthBook } from "../data/depth";
import { TimeScale, clamp } from "./timeScale";
import { Kinetic, VelocityTracker } from "./kinetic";
import { crosshairTimeLabel, timeTicks } from "./timeTicks";
import { heatCost } from "../indicators/heatGL";

const TIME_AXIS_H = 28;
const MIN_PRICE_AXIS_W = 64;
const SEP_HIT = 4;
const MIN_PANE_H = 40;
const DEFAULT_MAIN_WEIGHT = 3;

type RegionKind = "pane" | "price" | "time" | "corner" | "sep";
interface Region {
  kind: RegionKind;
  pane: number;
}

interface DragState {
  region: Region;
  lastX: number;
  lastY: number;
  totalDy: number;
  totalDx: number;
  /** Decided after the first few pixels: a mostly horizontal drag never moves the price scale. */
  axis: "h" | "v" | null;
  pointerId: number;
  /** When the press started (a quick press without moving is a click). */
  t0: number;
  /** Recent pointer positions, for the glide after letting go. */
  vel: VelocityTracker;
}

/** A horizontal strip of the chart with its own price scale. */
interface Pane {
  /** null for the price pane. */
  inst: Instance | null;
  ps: PriceScale;
  top: number;
  height: number;
  legend: HTMLDivElement;
}

/** Crosshair position broadcast to other charts (crosshair sync). */
export interface CrosshairInfo {
  time: number;
  /** NaN when the crosshair is not over the price pane. */
  price: number;
  symbol: string;
  /** Charts on the same underlying (MNQ/NQ) share a price axis, so they also show the price line. */
  underlying: string;
}

/** Visible time window, used by time / date-range sync. */
export interface ViewportInfo {
  leftTime: number;
  rightTime: number;
  atRealtime: boolean;
}

export interface ChartCallbacks {
  /** Indicators were added, removed, changed or resized (worth saving). */
  onIndicatorsChange?(): void;
  /** The gear button of an indicator was pressed. */
  onIndicatorSettings?(uid: string): void;
  /** The indicator list in the price pane legend was collapsed or expanded. */
  onLegendCollapsed?(collapsed: boolean): void;
  /** A plain click in a pane (no drag, no drawing hit, no drawing tool): window coordinates. */
  onPlainClick?(clientX: number, clientY: number): void;
  /** An alert line was dragged to a new price. */
  onAlertMove?(id: string, price: number): void;
  /** An alert line was clicked (edit it). */
  onAlertClick?(id: string): void;
}

/** A price alert drawn on the price pane (drag it to change the price). */
export interface AlertLine {
  id: string;
  price: number;
  label: string;
  /** Off (paused or ended): drawn dimmed. */
  active: boolean;
}

/** Where an alert fired (a bell at the top of that bar). */
export interface AlertMark {
  time: number;
  text: string;
}

const ALERT_COLOR = "#F7A600";

export class Chart {
  readonly root: HTMLDivElement;
  private readonly main: HTMLCanvasElement;
  private readonly overlay: HTMLCanvasElement;
  private readonly mainCtx: CanvasRenderingContext2D;
  private readonly overlayCtx: CanvasRenderingContext2D;
  private readonly legendLayer: HTMLDivElement;
  private readonly realtimeBtn: HTMLButtonElement;
  private readonly autoBtn: HTMLButtonElement;

  readonly timeScale = new TimeScale();
  /** Glide after a flick, eased wheel zoom, the slide back to the latest bar. */
  private readonly kinetic = new Kinetic(this.timeScale, () => {
    this.touched();
    this.emitViewport();
    this.emitCrosshair();
    this.requestRender();
    this.requestOverlay();
  });
  readonly engine: IndicatorEngine;
  private panes: Pane[] = [];
  private readonly paneScales = new Map<string, PriceScale>();
  private mainWeight = DEFAULT_MAIN_WEIGHT;
  private series: BarSeries | null = null;
  private spec: SymbolSpec | null = null;
  private tf: Timeframe | null = null;
  private style: SeriesStyle = styleFor(CHART_TYPES.find((t) => t.id === "candles")!, {});
  private tz = DEFAULT_DISPLAY_TZ;
  private trades: SymbolTrades | null = null;
  private alertLines: AlertLine[] = [];
  private alertMarks: AlertMark[] = [];
  private alertDrag: { id: string; pointerId: number; moved: boolean; y0: number } | null = null;
  private get theme(): ChartTheme {
    return chartTheme();
  }
  callbacks: ChartCallbacks = {};
  /** Price pane legend shows only the symbol row (indicator rows hidden). */
  private legendCollapsed = false;
  private settings: ChartSettings = { ...FACTORY_CHART_SETTINGS };
  private depth: DepthBook | null = null;
  /** Drawing tools on the price pane. */
  readonly drawings: DrawingLayer;
  private drawPointer: number | null = null;

  private width = 0;
  private height = 0;
  private dpr = 1;
  private priceAxisW = MIN_PRICE_AXIS_W;
  /** When the price axis first could have been narrower (0: it couldn't; -1: narrow at once). */
  private axisShrinkSince = 0;
  private decimals = 2;

  private mouse: { x: number; y: number; pane: number } | null = null;
  private drag: DragState | null = null;
  private mainQueued = false;
  private overlayQueued = false;
  private readonly resizeObs: ResizeObserver;
  private dprQuery: MediaQueryList | null = null;
  private readonly clockTimer: ReturnType<typeof setInterval>;

  private readonly crosshairCbs = new Set<(c: CrosshairInfo | null) => void>();
  private readonly viewportCbs = new Set<(v: ViewportInfo) => void>();
  private external: CrosshairInfo | null = null;
  private crosshairSent = false;

  constructor(container: HTMLElement, provider: SeriesProvider) {
    this.root = document.createElement("div");
    this.root.className = "chart";
    this.main = document.createElement("canvas");
    this.overlay = document.createElement("canvas");
    this.overlay.className = "chart-overlay";
    this.legendLayer = document.createElement("div");
    this.legendLayer.className = "chart-legends";
    this.realtimeBtn = document.createElement("button");
    this.realtimeBtn.className = "chart-realtime";
    this.realtimeBtn.title = "Scroll to the most recent bar";
    this.realtimeBtn.textContent = "»";
    this.autoBtn = document.createElement("button");
    this.autoBtn.className = "chart-auto";
    this.autoBtn.title = "Auto-fit price scale";
    this.autoBtn.textContent = "A";
    this.loadingEl = document.createElement("div");
    this.loadingEl.className = "chart-loading hidden";
    this.loadingEl.innerHTML = `<div class="chart-loading-spin"></div><img class="chart-loading-img hidden" alt=""><div class="chart-loading-text"></div><div class="chart-loading-sub"></div>`;
    this.skeleton = document.createElement("div");
    this.skeleton.className = "chart-skeleton hidden";
    this.skeleton.innerHTML = SKELETON_SVG;
    this.progressEl = document.createElement("div");
    this.progressEl.className = "chart-progress hidden";
    this.progressEl.innerHTML = `<div class="fill"></div>`;
    this.root.append(this.main, this.overlay, this.legendLayer, this.realtimeBtn, this.autoBtn, this.skeleton, this.loadingEl, this.progressEl);
    container.append(this.root);

    this.mainCtx = this.main.getContext("2d")!;
    this.overlayCtx = this.overlay.getContext("2d")!;
    this.engine = new IndicatorEngine(provider, () => {
      this.requestRender();
      this.requestOverlay();
    });
    this.drawings = new DrawingLayer({
      view: () => this.drawView(),
      symbol: () => this.spec?.symbol ?? null,
      requestRender: () => {
        this.requestRender();
        this.requestOverlay();
      },
      addIndicator: (id, inputs) => {
        this.addIndicator(id, { inputs });
      },
    });
    this.rebuildPanes();

    this.resizeObs = new ResizeObserver(() => this.resize());
    this.resizeObs.observe(this.root);
    this.watchDpr();
    this.bindEvents();
    this.clockTimer = setInterval(() => {
      if (this.tf && this.tf.seconds < 86400) this.requestRender();
      if (debugState.on) this.requestOverlay();
      this.checkBell();
      // The bar's last seconds are coming: the overlay starts drawing the countdown pulse.
      const left = this.countdownLeft();
      if (left > 0 && left <= 6.5 && motionOn.liveCues()) this.requestOverlay();
    }, 1000);
    debugState.listeners.add(this.onDebugToggle);
    this.resize();
  }

  // ------------------------------------------------------------------ public

  /** The chart's root element (for positioning floating UI). */
  get element(): HTMLElement {
    return this.root;
  }

  setData(series: BarSeries, spec: SymbolSpec, tf: Timeframe): void {
    const tfChanged = (this.tf?.viewKey ?? this.tf?.id) !== (tf.viewKey ?? tf.id) || this.spec?.symbol !== spec.symbol;
    if (this.spec && this.spec.symbol !== spec.symbol) this.drawings.reset();
    // Another symbol: the axis may fit its prices straight away.
    if (this.spec?.symbol !== spec.symbol) this.axisShrinkSince = -1;
    this.series = series;
    this.popSince = performance.now();
    this.spec = spec;
    this.tf = tf;
    this.decimals = decimalsFor(spec.tickSize);
    this.timeScale.count = series.length;
    if (tfChanged) {
      const fp = this.style.kind === "footprint";
      this.timeScale.barSpacing = fp ? FOOTPRINT_SPACING : TimeScale.DEFAULT_SPACING;
      this.timeScale.rightOffset = fp ? 3 : TimeScale.DEFAULT_RIGHT_OFFSET;
      this.kinetic.stop();
      for (const p of this.panes) {
        p.ps.auto = true;
        p.ps.snapNext = true;
      }
    }
    this.timeScale.clampOffset();
    this.engine.setContext(series, spec, tf, this.tz);
    this.rebuildLegends();
    this.requestRender();
    this.requestOverlay();
  }

  /** Call after the feed updated the series passed to `setData`. */
  onDataUpdate(u: BarUpdate): void {
    if (!this.series) return;
    while (this.timeScale.count < this.series.length) this.timeScale.onBarAppended();
    this.engine.onData(u.appended);
    // A live bar opened: light it up (not while a chart is loading or scrolled back).
    if (u.appended && motionOn.liveCues() && performance.now() - this.popSince > 1500 && this.timeScale.isAtRealtime()) {
      this.newBar = { t0: performance.now(), index: this.series.length - 1 };
    }
    if (u.appended) {
      this.requestRender();
      this.requestOverlay();
    } else this.requestLiveRender();
  }

  /** The chart you're working in recalculates live at full speed, the others about once a second. */
  setActive(active: boolean): void {
    this.engine.setLiveRate(active ? 250 : 1000);
  }

  /** Until then the user is working the chart: auto-fit glides at full frame rate. */
  private fastUntil = 0;
  private touched(): void {
    this.fastUntil = performance.now() + 700;
  }

  private liveRenderTimer: ReturnType<typeof setTimeout> | null = null;
  private lastLiveRender = 0;

  /**
   * Redraw for a live tick, capped at about 15 frames a second, or 2 when the
   * latest bar is scrolled off screen (only the price line / axis tag move then).
   */
  private requestLiveRender(): void {
    if (this.liveRenderTimer) return;
    const ts = this.timeScale;
    const liveVisible = ts.visibleRange().to >= ts.count - 1;
    const minGap = liveVisible ? 66 : 500;
    const wait = Math.max(0, this.lastLiveRender + minGap - performance.now());
    this.liveRenderTimer = setTimeout(() => {
      this.liveRenderTimer = null;
      this.lastLiveRender = performance.now();
      this.requestRender();
      this.requestOverlay();
    }, wait);
  }

  /** How the main series is drawn (chart type). */
  setStyle(style: SeriesStyle): void {
    const was = this.style.kind;
    this.style = style;
    // Footprints need room: zoom in when switching to one, back out when leaving it.
    const ts = this.timeScale;
    if (style.kind === "footprint" && was !== "footprint" && ts.barSpacing < 40) {
      ts.barSpacing = FOOTPRINT_SPACING;
      ts.rightOffset = Math.min(ts.rightOffset, 3);
      ts.clampOffset();
    } else if (style.kind !== "footprint" && was === "footprint" && ts.barSpacing > 40) {
      ts.barSpacing = TimeScale.DEFAULT_SPACING;
      ts.rightOffset = TimeScale.DEFAULT_RIGHT_OFFSET;
      ts.clampOffset();
    }
    this.requestRender();
    this.requestOverlay();
  }

  /** Trade tape for the footprint chart type and footprint indicators (set before `setData`). */
  setTrades(trades: SymbolTrades | null): void {
    this.trades = trades;
    this.engine.setTrades(trades);
  }

  /** Order book data for book-based indicators (set before `setData`). */
  setDepth(depth: DepthBook | null): void {
    this.depth = depth;
    this.engine.setDepth(depth);
  }

  private readonly loadingEl: HTMLDivElement;
  /** Faint placeholder candles behind the loading note (hides a previous symbol's chart). */
  private readonly skeleton: HTMLDivElement;
  /** Thin bar along the time axis while past trades load. */
  private readonly progressEl: HTMLDivElement;
  private progressHide: ReturnType<typeof setTimeout> | null = null;

  /**
   * Past trades loading: `fraction` 0..1, -1 while waiting to start, null when not loading
   * (the bar fills up and fades).
   */
  setBackfill(fraction: number | null, title = ""): void {
    const el = this.progressEl;
    const fill = el.firstElementChild as HTMLElement;
    el.title = title;
    if (fraction === null) {
      if (el.classList.contains("hidden") || this.progressHide) return;
      fill.style.width = "100%";
      el.classList.remove("indet");
      this.progressHide = setTimeout(() => {
        el.classList.add("hidden");
        this.progressHide = null;
      }, 600);
      return;
    }
    if (this.progressHide) clearTimeout(this.progressHide);
    this.progressHide = null;
    el.classList.remove("hidden");
    el.classList.toggle("indet", fraction < 0);
    fill.style.width = fraction < 0 ? "" : `${(fraction * 100).toFixed(1)}%`;
  }
  private loadingTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * A note over the chart while its data loads ("Loading BTC-USD · 2m…" with a spinner), or
   * an error. Loads that finish within 150 ms show nothing (no flicker). null hides it.
   */
  setLoading(text: string | null, sub = "", error = false): void {
    if (this.loadingTimer) clearTimeout(this.loadingTimer);
    this.loadingTimer = null;
    if (text === null) {
      this.loadingEl.classList.add("hidden");
      this.skeleton.classList.add("hidden");
      return;
    }
    const show = () => {
      // The user's own loading picture (Settings > Appearance), else the spinner.
      const pic = loadingImageUrl();
      const img = this.loadingEl.querySelector<HTMLImageElement>(".chart-loading-img")!;
      img.classList.toggle("hidden", !pic || error);
      this.loadingEl.classList.toggle("custom", !!pic && !error);
      if (pic && !error) {
        if (img.src !== pic) img.src = pic;
        const px = loadingImageSize();
        img.style.width = img.style.height = `${px}px`;
      }
      this.loadingEl.querySelector(".chart-loading-text")!.textContent = text;
      this.loadingEl.querySelector(".chart-loading-sub")!.textContent = sub;
      this.loadingEl.classList.toggle("error", error);
      this.loadingEl.classList.remove("hidden");
      this.skeleton.classList.remove("hidden");
      this.skeleton.classList.toggle("error", error);
    };
    if (error || !this.loadingEl.classList.contains("hidden")) show();
    else this.loadingTimer = setTimeout(show, 150);
  }

  /** Live feeds: a connection dot before the symbol in the legend (null hides it). */
  private feedStatus: { state: string; detail: string } | null = null;

  setFeedStatus(status: { state: string; detail: string } | null): void {
    this.feedStatus = status;
    this.applyFeedStatus();
  }

  private applyFeedStatus(): void {
    const dot = this.panes[0]?.legend.querySelector<HTMLElement>(".feed-dot");
    if (!dot) return;
    const st = this.feedStatus;
    dot.className = st ? `feed-dot dot ${st.state}` : "feed-dot hidden";
    dot.title = st ? ({ live: "Live", loading: "Connecting", error: "Reconnecting", closed: "Disconnected" }[st.state] ?? st.state) + (st.detail ? `: ${st.detail}` : "") : "";
  }

  /** Display settings (grid, watermark, countdown, bid / ask lines, session label). */
  setChartSettings(s: ChartSettings): void {
    this.settings = { ...s };
    this.rebuildLegends();
    this.requestRender();
    this.requestOverlay();
  }

  /** The RTH session setting applies to intraday time-based charts (not renko / tick / range bars or daily+). */
  sessionApplies(): boolean {
    const tf = this.tf;
    // Crypto trades around the clock: no regular-hours session.
    return !!tf && !tf.nonTime && tf.seconds < 86400 && this.symbolSpec?.kind !== "crypto";
  }

  get chartSettings(): ChartSettings {
    return { ...this.settings };
  }

  /**
   * Best bid and ask now: the latest order book snapshot when there is book data,
   * otherwise the last buyer-initiated (ask) and seller-initiated (bid) trade prices.
   */
  private bidAsk(): { bid: number; ask: number } | null {
    const spec = this.spec;
    if (!spec) return null;
    const d = this.depth;
    if (d && d.length > 0) {
      const i = d.length - 1;
      const bo = d.bidOff[i * d.levels];
      const ao = d.askOff[i * d.levels];
      const bid = bo !== EMPTY_LEVEL ? (d.base[i] - bo) * d.tickSize : NaN;
      const ask = ao !== EMPTY_LEVEL ? (d.base[i] + ao) * d.tickSize : NaN;
      if (bid === bid && ask === ask) return { bid, ask };
    }
    const tape = this.trades?.tape;
    if (!tape || !tape.length) return null;
    let bid = NaN;
    let ask = NaN;
    let lastSide = 0;
    for (let k = tape.length - 1; k >= Math.max(0, tape.length - 5000) && (bid !== bid || ask !== ask); k--) {
      const sd = tape.side[k];
      if (!lastSide && sd) lastSide = sd;
      if (sd > 0 && ask !== ask) ask = tape.price(k);
      if (sd < 0 && bid !== bid) bid = tape.price(k);
    }
    if (bid !== bid || ask !== ask) return null;
    const tick = spec.tickSize;
    if (ask <= bid) {
      if (lastSide > 0) bid = ask - tick;
      else ask = bid + tick;
    }
    return { bid, ask };
  }

  /** Drops cached extra series (other timeframes / symbols): call when the data source changes. */
  resetCaches(): void {
    this.engine.clearExtra();
  }

  /** The footprint of the loaded series, if the feed has trades. */
  footprint(): Footprint | null {
    if (!this.trades || !this.series || !this.tf || !this.series.length) return null;
    return footprintFor(this.series, this.trades, this.tf.nonTime ? 0 : this.tf.seconds);
  }

  private legendIndex = -1;
  private readonly barCbs = new Set<(i: number) => void>();

  /** Called with the bar the legend shows (under the crosshair, or the last bar). */
  onLegendBar(cb: (i: number) => void): () => void {
    this.barCbs.add(cb);
    return () => this.barCbs.delete(cb);
  }

  /** Legend title of an indicator ("EMA 9 close"). */
  indicatorTitle(uid: string): string {
    const inst = this.engine.get(uid);
    return inst ? legendTitle(inst) : "";
  }

  /**
   * Everything at bar `i` (default: the bar the legend shows) for the data window:
   * time, the bar's OHLC / volume / delta, and each indicator's plot values.
   */
  dataWindow(i = this.legendIndex): { time: string; bar: { label: string; value: string; color?: string }[]; indicators: { uid: string; title: string; visible: boolean; rows: { label: string; value: string; color?: string }[] }[] } | null {
    const s = this.series;
    const tf = this.tf;
    if (!s || !tf || !s.length) return null;
    if (i < 0 || i >= s.length) i = s.length - 1;
    const th = this.theme;
    const up = s.close[i] >= s.open[i];
    const prev = i > 0 ? s.close[i - 1] : s.open[i];
    const chg = s.close[i] - prev;
    const delta = 2 * s.buyVolume[i] - s.volume[i];
    const f = (p: number) => this.fmtPrice(p);
    const bar = [
      { label: "Open", value: f(s.open[i]) },
      { label: "High", value: f(s.high[i]) },
      { label: "Low", value: f(s.low[i]) },
      { label: "Close", value: f(s.close[i]), color: up ? th.up : th.down },
      { label: "Change", value: `${chg >= 0 ? "+" : ""}${f(chg)} (${prev ? ((chg / prev) * 100).toFixed(2) : "0.00"}%)`, color: chg >= 0 ? th.up : th.down },
      { label: "Volume", value: fmtVolume(s.volume[i]) },
      s.deltaKnown(i)
        ? { label: "Delta", value: `${delta >= 0 ? "+" : ""}${fmtVolume(delta)}`, color: delta >= 0 ? th.up : th.down }
        : { label: "Delta", value: "n/a (history candle)" },
    ];
    const indicators = this.engine.instances.map((inst) => {
      const rows: { label: string; value: string; color?: string }[] = [];
      const out = inst.out;
      if (inst.error) rows.push({ label: "Error", value: inst.error, color: th.down });
      else if (out) {
        for (const p of inst.def.plots ?? []) {
          if (p.display === "none" || p.noLegend) continue;
          const data = out.plots?.[p.id];
          if (!data) continue;
          const st = plotStyle(inst, p);
          const j = i - (out.offsets?.[p.id] ?? 0);
          const v = j >= 0 && j < data.length ? data[j] : NaN;
          if (v !== v && !hasRecentValue(data)) continue;
          const c = (!st.overridden && out.colors?.[p.id]?.[j]) || st.color;
          rows.push({ label: p.label, value: this.fmtValue(v, inst.def.format), color: tc(c) });
        }
        if (out.candles) {
          const c = out.candles;
          for (const [k, arr] of [["Open", c.open], ["High", c.high], ["Low", c.low], ["Close", c.close]] as const) rows.push({ label: k, value: this.fmtValue(arr[i], inst.def.format) });
        }
      }
      return { uid: inst.uid, title: legendTitle(inst), visible: inst.visible, rows };
    });
    return { time: crosshairTimeLabel(s.time[i], tf.nonTime ? 60 : tf.seconds, this.tz), bar, indicators };
  }

  /** Draws now (for screenshots) and returns the canvas with the chart, axes and drawings. */
  renderNow(): HTMLCanvasElement {
    this.renderMain();
    return this.main;
  }

  /** Redraws after the app's appearance (theme, text size) changed. */
  refreshTheme(): void {
    this.engine.recomputeThemed();
    this.requestRender();
    this.requestOverlay();
  }

  setTimeZone(tz: string): void {
    this.tz = tz;
    this.engine.setTimeZone(tz);
    this.requestRender();
    this.requestOverlay();
  }

  destroy(): void {
    if (this.loadingTimer) clearTimeout(this.loadingTimer);
    debugState.listeners.delete(this.onDebugToggle);
    if (this.liveRenderTimer) clearTimeout(this.liveRenderTimer);
    this.resizeObs.disconnect();
    clearInterval(this.clockTimer);
    this.dprQuery?.removeEventListener("change", this.onDprChange);
    this.crosshairCbs.clear();
    this.viewportCbs.clear();
    this.engine.dispose();
    this.drawings.dispose();
    this.root.remove();
  }

  /** Time of the bar `k` bars from the start (NaN with no data): to tell when the start is in view. */
  barTimeFromStart(k: number): number {
    const s = this.series;
    return s && s.length ? s.time[Math.min(s.length - 1, k)] : NaN;
  }

  get symbolSpec(): SymbolSpec | null {
    return this.spec;
  }

  // -------------------------------------------------------------- indicators

  addIndicator(id: string, saved?: Partial<SavedIndicator>): string | null {
    const def = findIndicator(id);
    if (!def) return null;
    // A new indicator starts from the user's saved defaults (a restored one has its own settings).
    const ud = saved?.uid ? undefined : userDefaults.get(id);
    if (ud) saved = { ...saved, inputs: { ...ud.inputs, ...(saved?.inputs ?? {}) }, styles: { ...JSON.parse(JSON.stringify(ud.styles)), ...(saved?.styles ?? {}) } };
    const inst = this.engine.add(def, saved);
    this.rebuildPanes();
    this.callbacks.onIndicatorsChange?.();
    return inst.uid;
  }

  removeIndicator(uid: string): void {
    this.engine.remove(uid);
    this.paneScales.delete(uid);
    this.rebuildPanes();
    this.callbacks.onIndicatorsChange?.();
  }

  getIndicator(uid: string): Instance | undefined {
    return this.engine.get(uid);
  }

  updateIndicator(uid: string, inputs: Inputs, styles: Record<string, StyleOverride>): void {
    this.engine.update(uid, inputs, styles);
    this.rebuildLegends();
    this.requestRender();
    this.callbacks.onIndicatorsChange?.();
  }

  setIndicatorVisible(uid: string, visible: boolean): void {
    const inst = this.engine.get(uid);
    if (!inst) return;
    inst.visible = visible;
    this.rebuildLegends();
    this.requestRender();
    this.callbacks.onIndicatorsChange?.();
  }

  /** The data indicators compute on (for running a script that isn't on the chart). */
  computeContext(): ComputeContext | null {
    return this.engine.context();
  }

  /** Price alerts to draw as lines on the price pane. */
  setAlertLines(lines: AlertLine[]): void {
    if (this.alertDrag) return;
    this.alertLines = lines;
    this.requestRender();
  }

  /** Bells where alerts fired on this chart's symbol. */
  setAlertMarks(marks: AlertMark[]): void {
    this.alertMarks = marks;
    this.requestRender();
  }

  /** The price under a point (window coordinates) in the price pane, or null. */
  priceAtClient(clientX: number, clientY: number): number | null {
    const r = this.overlay.getBoundingClientRect();
    const y = clientY - r.top;
    const pane = this.panes[0];
    if (!pane || clientX - r.left > this.width || y < pane.top || y > pane.top + pane.height) return null;
    return pane.ps.yToPrice(y - pane.top);
  }

  /** The alert line near a point (overlay coordinates), if any. */
  private alertLineAt(x: number, y: number): AlertLine | null {
    const pane = this.panes[0];
    if (!pane || x > this.width || y < pane.top || y > pane.top + pane.height) return null;
    let best: AlertLine | null = null;
    let bestD = 5;
    for (const l of this.alertLines) {
      const d = Math.abs(pane.top + pane.ps.priceToY(l.price) - y);
      if (d <= bestD) {
        best = l;
        bestD = d;
      }
    }
    return best;
  }

  /** Alert lines (dashed, with a bell and name tag) and the bells where alerts fired. */
  private drawAlerts(ctx: CanvasRenderingContext2D, pane: Pane): void {
    const th = this.theme;
    const r = this.dpr;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, pane.top, this.paneW, pane.height);
    ctx.clip();
    ctx.font = `${Math.max(9, th.fontSize - 1)}px ${th.font}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    for (const l of this.alertLines) {
      const y = Math.round((pane.top + pane.ps.priceToY(l.price)) * r) / r + 0.5 / r;
      if (y < pane.top - 2 || y > pane.top + pane.height + 2) continue;
      const c = l.active ? ALERT_COLOR : setAlpha(th.text, 0.45);
      ctx.strokeStyle = c;
      ctx.lineWidth = 1 / r;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(this.paneW, y);
      ctx.stroke();
      ctx.setLineDash([]);
      // Tag at the right end of the plot: bell and name.
      const txt = l.label.length > 40 ? `${l.label.slice(0, 39)}…` : l.label;
      const w = ctx.measureText(txt).width + 26;
      const x0 = this.paneW - w - 6;
      ctx.fillStyle = c;
      roundRect(ctx, x0, y - 9, w, 18, 3);
      ctx.fill();
      ctx.fillStyle = l.active ? textOn(ALERT_COLOR) : th.background;
      bell(ctx, x0 + 10, y, 5);
      ctx.fillText(txt, x0 + 19, y + 0.5);
    }
    // Bells above the bars where alerts fired.
    const s = this.series;
    if (s && s.length && this.alertMarks.length) {
      const dv = this.drawView();
      for (const m of this.alertMarks) {
        if (!dv) break;
        const x = dv.x(m.time);
        if (x < -10 || x > this.paneW + 10) continue;
        const y = pane.top + 12;
        ctx.fillStyle = ALERT_COLOR;
        ctx.beginPath();
        ctx.arc(x, y, 8, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = textOn(ALERT_COLOR);
        bell(ctx, x, y, 4.5);
      }
    }
    ctx.restore();
  }

  /** The alert fired near x in the price pane's top strip (for its tooltip). */
  alertMarkAt(clientX: number, clientY: number): AlertMark | null {
    const r = this.overlay.getBoundingClientRect();
    const pane = this.panes[0];
    const dv = this.drawView();
    if (!pane || !dv) return null;
    const y = clientY - r.top;
    if (y < pane.top || y > pane.top + 24) return null;
    return this.alertMarks.find((m) => Math.abs(dv.x(m.time) - (clientX - r.left)) <= 9) ?? null;
  }

  /** Whether an indicator is on this chart. */
  hasIndicator(defId: string): boolean {
    return this.engine.instances.some((x) => x.def.id === defId);
  }

  /**
   * A Chartscript script changed: its code (re-run it) or what it declares (plots, inputs, pane:
   * rebuild panes and legends).
   */
  refreshIndicatorDef(defId: string, codeChanged: boolean): void {
    if (!this.engine.instances.some((x) => x.def.id === defId)) return;
    if (codeChanged) this.engine.recomputeDef(defId);
    else {
      this.rebuildPanes();
      this.requestRender();
    }
    this.callbacks.onIndicatorsChange?.();
  }

  /** Replaces all indicators (used when restoring a saved chart). */
  loadIndicators(list: Partial<SavedIndicator>[], mainWeight?: number): void {
    for (const inst of [...this.engine.instances]) this.engine.remove(inst.uid);
    this.paneScales.clear();
    for (const s of list) {
      const def = s.id ? findIndicator(s.id) : undefined;
      const ud = def && !s.uid ? userDefaults.get(def.id) : undefined;
      if (def) this.engine.add(def, ud ? { ...s, inputs: { ...ud.inputs, ...(s.inputs ?? {}) }, styles: { ...JSON.parse(JSON.stringify(ud.styles)), ...(s.styles ?? {}) } } : s);
    }
    if (mainWeight && mainWeight > 0) this.mainWeight = mainWeight;
    this.rebuildPanes();
  }

  serializeIndicators(): { indicators: SavedIndicator[]; mainWeight: number } {
    return { indicators: this.engine.serialize(), mainWeight: this.mainWeight };
  }

  /** Each indicator's legend title ("EMA 9 close"), in order. */
  indicatorTitles(): { uid: string; title: string; visible: boolean; pane: boolean }[] {
    return this.engine.instances.map((i) => ({ uid: i.uid, title: legendTitle(i, false), visible: i.visible, pane: i.def.placement === "pane" }));
  }

  /** Puts the indicators in this order (unlisted ones keep their place at the end). */
  reorderIndicators(uids: string[]): void {
    const all = this.engine.serialize();
    const rank = new Map(uids.map((u, k) => [u, k]));
    const sorted = [...all].sort((a, b) => (rank.get(a.uid) ?? 1e9) - (rank.get(b.uid) ?? 1e9));
    if (sorted.every((x, k) => x.uid === all[k].uid)) return;
    this.loadIndicators(sorted, this.mainWeight);
    this.callbacks.onIndicatorsChange?.();
  }

  // ------------------------------------------------------------- sync hooks

  /** Fires when the user moves the crosshair on this chart (null when it leaves). */
  onCrosshair(cb: (c: CrosshairInfo | null) => void): () => void {
    this.crosshairCbs.add(cb);
    return () => this.crosshairCbs.delete(cb);
  }

  /** Fires after the user pans or zooms this chart (not for programmatic changes). */
  onViewport(cb: (v: ViewportInfo) => void): () => void {
    this.viewportCbs.add(cb);
    return () => this.viewportCbs.delete(cb);
  }

  /** Shows another chart's crosshair here (null to hide). */
  setExternalCrosshair(c: CrosshairInfo | null): void {
    this.external = c;
    this.requestOverlay();
  }

  getViewport(): ViewportInfo | null {
    if (!this.series || !this.series.length || this.timeScale.width <= 0) return null;
    const ts = this.timeScale;
    return {
      leftTime: this.indexToTime(ts.xToIndex(0)),
      rightTime: this.indexToTime(ts.xToIndex(ts.width)),
      atRealtime: ts.isAtRealtime(),
    };
  }

  /** Time sync: scroll so the right edge shows the same time; keeps this chart's zoom. */
  alignRightTime(v: ViewportInfo): void {
    if (!this.series || !this.series.length) return;
    this.kinetic.stop();
    const ts = this.timeScale;
    if (v.atRealtime) {
      if (ts.rightOffset < 0) ts.rightOffset = TimeScale.DEFAULT_RIGHT_OFFSET;
    } else {
      ts.rightOffset = this.timeToIndex(v.rightTime) - (ts.count - 1) - 0.5;
    }
    ts.clampOffset();
    this.requestRender();
    this.requestOverlay();
  }

  /** Date range sync: show the same time window (adjusts zoom and scroll). */
  alignRange(v: ViewportInfo): void {
    if (!this.series || !this.series.length) return;
    this.kinetic.stop();
    const ts = this.timeScale;
    const l = this.timeToIndex(v.leftTime);
    const r = this.timeToIndex(v.rightTime);
    if (!(r - l > 0) || ts.width <= 0) return;
    ts.barSpacing = clamp(ts.width / (r - l), TimeScale.MIN_SPACING, TimeScale.MAX_SPACING);
    ts.rightOffset = r - (ts.count - 1) - 0.5;
    ts.clampOffset();
    this.requestRender();
    this.requestOverlay();
  }

  /** Pixel mapping of the price pane for the drawing tools. */
  private drawView(): View | null {
    const s = this.series;
    const pane = this.panes[0];
    if (!s || !s.length || !pane || !this.tf || !this.spec) return null;
    const ts = this.timeScale;
    const ps = pane.ps;
    return {
      ctx: this.mainCtx,
      r: this.dpr,
      left: 0,
      right: this.paneW,
      top: pane.top,
      bottom: pane.top + pane.height,
      barSpacing: ts.barSpacing,
      x: (t) => ts.indexToX(this.timeToIndex(t)),
      ix: (x) => ts.xToIndex(x),
      y: (p) => pane.top + ps.priceToY(p),
      p: (y) => ps.yToPrice(y - pane.top),
      index: (t) => this.timeToIndex(t),
      time: (i) => this.indexToTime(i),
      bars: s,
      tf: this.tf,
      spec: this.spec,
      tz: this.tz,
      font: this.theme.font,
      fmtPrice: (p) => this.fmtPrice(p),
    };
  }

  /** Fractional bar index for a time (extrapolates one bar per timeframe beyond either end). */
  private timeToIndex(t: number): number {
    const s = this.series!;
    const tf = this.tf!.seconds;
    const n = s.length;
    if (t >= s.time[n - 1]) return n - 1 + (t - s.time[n - 1]) / tf;
    if (t < s.time[0]) return (t - s.time[0]) / tf;
    const i = s.indexAtOrBefore(t);
    return i + Math.min(1, (t - s.time[i]) / tf);
  }

  private indexToTime(idx: number): number {
    const s = this.series!;
    const tf = this.tf!.seconds;
    const n = s.length;
    if (idx >= n - 1) return s.time[n - 1] + (idx - (n - 1)) * tf;
    if (idx < 0) return s.time[0] + idx * tf;
    const i = Math.floor(idx);
    return Math.min(s.time[i + 1], s.time[i] + (idx - i) * tf);
  }

  private emitViewport(): void {
    if (!this.viewportCbs.size) return;
    const v = this.getViewport();
    if (v) for (const cb of this.viewportCbs) cb(v);
  }

  private emitCrosshair(): void {
    if (!this.crosshairCbs.size) return;
    const s = this.series;
    const spec = this.spec;
    if (!this.mouse || !s || !spec || !s.length) {
      if (this.crosshairSent) for (const cb of this.crosshairCbs) cb(null);
      this.crosshairSent = false;
      return;
    }
    const idx = Math.round(this.timeScale.xToIndex(this.mouse.x));
    const pane = this.panes[this.mouse.pane];
    const info: CrosshairInfo = {
      time: this.indexToTime(idx),
      price: this.mouse.pane === 0 ? pane.ps.yToPrice(this.mouse.y - pane.top) : NaN,
      symbol: spec.symbol,
      underlying: spec.underlying,
    };
    this.crosshairSent = true;
    for (const cb of this.crosshairCbs) cb(info);
  }

  // ------------------------------------------------------------------ layout

  private get paneW(): number {
    return Math.max(0, this.width - this.priceAxisW);
  }
  private get panesBottom(): number {
    return Math.max(0, this.height - TIME_AXIS_H);
  }

  /** Syncs the pane list with the indicator instances (one pane per pane-indicator). */
  private rebuildPanes(): void {
    const old = this.panes;
    const mainPs = old[0]?.ps ?? new PriceScale();
    const panes: Pane[] = [{ inst: null, ps: mainPs, top: 0, height: 0, legend: old[0]?.legend ?? this.makeLegend() }];
    for (const inst of this.engine.instances) {
      if (inst.def.placement !== "pane") continue;
      let ps = this.paneScales.get(inst.uid);
      if (!ps) {
        ps = new PriceScale();
        ps.marginTop = 0.12;
        ps.marginBottom = 0.08;
        this.paneScales.set(inst.uid, ps);
      }
      const prev = old.find((p) => p.inst?.uid === inst.uid);
      panes.push({ inst, ps, top: 0, height: 0, legend: prev?.legend ?? this.makeLegend() });
    }
    for (const p of old) if (!panes.some((q) => q.legend === p.legend)) p.legend.remove();
    this.panes = panes;
    this.layoutPanes();
    this.rebuildLegends();
    this.requestRender();
    this.requestOverlay();
  }

  private layoutPanes(): void {
    const total = this.panesBottom;
    const weights = this.panes.map((p) => (p.inst ? p.inst.paneWeight : this.mainWeight));
    const sum = weights.reduce((a, b) => a + b, 0) || 1;
    let y = 0;
    this.panes.forEach((p, i) => {
      const h = i === this.panes.length - 1 ? total - y : Math.round((weights[i] / sum) * total);
      p.top = y;
      p.height = Math.max(0, h);
      p.ps.height = p.height;
      p.legend.style.top = `${p.top + 6}px`;
      y += h;
    });
  }

  private resize(): void {
    const rect = this.root.getBoundingClientRect();
    this.width = Math.floor(rect.width);
    this.height = Math.floor(rect.height);
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [this.main, this.overlay]) {
      c.width = Math.round(this.width * this.dpr);
      c.height = Math.round(this.height * this.dpr);
      c.style.width = `${this.width}px`;
      c.style.height = `${this.height}px`;
    }
    this.timeScale.width = this.paneW;
    this.timeScale.clampOffset();
    this.root.classList.toggle("compact", this.width < 560);
    this.root.classList.toggle("short", this.height < 260);
    this.layoutPanes();
    this.layoutWidgets();
    this.renderMain();
    this.renderOverlay();
  }

  /** Re-render crisply when the window moves to a monitor with different scaling. */
  private watchDpr(): void {
    this.dprQuery?.removeEventListener("change", this.onDprChange);
    this.dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    this.dprQuery.addEventListener("change", this.onDprChange);
  }
  private onDprChange = () => {
    this.watchDpr();
    this.resize();
  };

  private layoutWidgets(): void {
    const main = this.panes[0];
    this.realtimeBtn.style.right = `${this.priceAxisW + 8}px`;
    this.realtimeBtn.style.top = `${Math.max(0, main.top + main.height - 34)}px`;
    this.autoBtn.style.width = `${this.priceAxisW}px`;
    this.autoBtn.style.height = `${TIME_AXIS_H}px`;
    this.progressEl.style.top = `${this.panesBottom - 1}px`;
    this.progressEl.style.width = `${this.paneW}px`;
  }

  private regionAt(x: number, y: number): Region | null {
    if (x < 0 || y < 0 || x > this.width || y > this.height) return null;
    const inPaneX = x < this.paneW;
    if (y >= this.panesBottom) return { kind: inPaneX ? "time" : "corner", pane: -1 };
    for (let i = 1; i < this.panes.length; i++) {
      if (Math.abs(y - this.panes[i].top) <= SEP_HIT) return { kind: "sep", pane: i };
    }
    let pane = 0;
    for (let i = 0; i < this.panes.length; i++) if (y >= this.panes[i].top) pane = i;
    return { kind: inPaneX ? "pane" : "price", pane };
  }

  // ------------------------------------------------------------------ events

  private bindEvents(): void {
    const el = this.overlay;
    const pos = (e: PointerEvent | WheelEvent | MouseEvent) => {
      const r = el.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    el.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      const p = pos(e);
      const region = this.regionAt(p.x, p.y);
      if (!region || region.kind === "corner") return;
      // A press catches a gliding chart.
      this.kinetic.stop();
      this.touched();
      // An alert line: drag it to a new price (or click it to edit).
      const al = (region.kind === "pane" || region.kind === "price") && region.pane === 0 ? this.alertLineAt(p.x, p.y) : null;
      if (al) {
        this.alertDrag = { id: al.id, pointerId: e.pointerId, moved: false, y0: p.y };
        el.setPointerCapture(e.pointerId);
        this.overlay.style.cursor = "ns-resize";
        return;
      }
      if (region.kind === "pane" && region.pane === 0 && this.drawings.pointerDown(p.x, p.y)) {
        this.drawPointer = e.pointerId;
        el.setPointerCapture(e.pointerId);
        this.overlay.style.cursor = this.drawings.cursorAt(p.x, p.y) ?? "crosshair";
        return;
      }
      this.drag = { region, lastX: p.x, lastY: p.y, totalDy: 0, totalDx: 0, axis: null, pointerId: e.pointerId, t0: performance.now(), vel: new VelocityTracker() };
      this.drag.vel.add(p.x, p.y, e.timeStamp);
      el.setPointerCapture(e.pointerId);
      this.updateCursor(region);
    });

    el.addEventListener("pointermove", (e) => {
      const p = pos(e);
      const ad = this.alertDrag;
      if (ad && ad.pointerId === e.pointerId) {
        const pane = this.panes[0];
        if (!ad.moved && Math.abs(p.y - ad.y0) < 3) return;
        ad.moved = true;
        const tick = this.spec?.tickSize ?? 0.01;
        const price = Math.round(pane.ps.yToPrice(p.y - pane.top) / tick) * tick;
        const l = this.alertLines.find((x) => x.id === ad.id);
        if (l) l.price = price;
        this.requestRender();
        return;
      }
      if (!this.drag) this.drawings.pointerMove(p.x, p.y);
      if (this.drag && this.drag.pointerId === e.pointerId) {
        const dx = p.x - this.drag.lastX;
        const dy = p.y - this.drag.lastY;
        this.drag.lastX = p.x;
        this.drag.lastY = p.y;
        this.drag.totalDy += Math.abs(dy);
        this.drag.totalDx += Math.abs(dx);
        this.drag.vel.add(p.x, p.y, e.timeStamp);
        this.touched();
        const { kind, pane } = this.drag.region;
        if (kind === "pane") {
          const ps = this.panes[pane].ps;
          this.timeScale.pan(dx);
          // The drag's direction is decided once it has moved 10 px. A mostly horizontal drag
          // keeps auto-fit (the price scale refits as bars scroll in, hand wobble ignored); a
          // clearly vertical one takes the price scale off auto, like TradingView.
          const d = this.drag;
          if (!d.axis && d.totalDx + d.totalDy >= 10) d.axis = d.totalDy > d.totalDx * 1.5 ? "v" : "h";
          if (!ps.auto || d.axis === "v") ps.panBy(dy);
          if (dx) this.emitViewport();
        } else if (kind === "price") {
          this.panes[pane].ps.scaleBy(dy);
        } else if (kind === "time") {
          this.timeScale.zoom(Math.exp(-dx * 0.01), this.paneW);
          this.emitViewport();
        } else if (kind === "sep") {
          this.resizeSeparator(pane, p.y);
        }
        this.requestRender();
      }
      const region = this.regionAt(p.x, p.y);
      const axisDrag = this.drag && this.drag.region.kind !== "pane";
      this.mouse = !axisDrag && region?.kind === "pane" ? { x: p.x, y: p.y, pane: region.pane } : null;
      if (!this.drag) {
        const dc = region?.kind === "pane" && region.pane === 0 ? this.drawings.cursorAt(p.x, p.y) : null;
        if ((region?.kind === "pane" || region?.kind === "price") && region.pane === 0 && this.alertLineAt(p.x, p.y)) this.overlay.style.cursor = "ns-resize";
        else if (dc) this.overlay.style.cursor = dc;
        else this.updateCursor(region);
        const mark = this.alertMarks.length ? this.alertMarkAt(e.clientX, e.clientY) : null;
        const tip = mark ? mark.text : "";
        if (this.overlay.title !== tip) this.overlay.title = tip;
      }
      this.emitCrosshair();
      this.requestOverlay();
    });

    const endDrag = (e: PointerEvent) => {
      const ad = this.alertDrag;
      if (ad && ad.pointerId === e.pointerId) {
        this.alertDrag = null;
        el.releasePointerCapture(e.pointerId);
        const l = this.alertLines.find((x) => x.id === ad.id);
        if (e.type === "pointerup") {
          if (ad.moved && l) this.callbacks.onAlertMove?.(ad.id, l.price);
          else if (!ad.moved) this.callbacks.onAlertClick?.(ad.id);
        }
        this.updateCursor(this.regionAt(pos(e).x, pos(e).y));
        return;
      }
      if (this.drawPointer === e.pointerId) {
        const p = pos(e);
        this.drawings.pointerUp(p.x, p.y);
        el.releasePointerCapture(e.pointerId);
        this.drawPointer = null;
        this.updateCursor(this.regionAt(p.x, p.y));
        return;
      }
      if (this.drag && this.drag.pointerId === e.pointerId) {
        el.releasePointerCapture(e.pointerId);
        if (this.drag.region.kind === "sep") this.callbacks.onIndicatorsChange?.();
        // A plain click: barely moved, quickly released, in a pane (not an axis or a divider).
        const d = this.drag;
        if (e.type === "pointerup" && d.region.kind === "pane" && d.totalDx + d.totalDy < 4 && performance.now() - d.t0 < 400) this.callbacks.onPlainClick?.(e.clientX, e.clientY);
        // Let go while moving: the chart keeps gliding (the price scale too, if the drag was moving it).
        if (e.type === "pointerup" && d.region.kind === "pane" && d.totalDx + d.totalDy >= 4 && motionOn.momentum()) {
          const ps = this.panes[d.region.pane]?.ps;
          const v = d.vel.velocity(e.timeStamp);
          const vertical = ps && (!ps.auto || d.axis === "v");
          this.kinetic.fling(v.vx, v.vy, vertical ? (dy) => ps.panBy(dy) : null);
        }
        this.drag = null;
        const p = pos(e);
        this.updateCursor(this.regionAt(p.x, p.y));
      }
    };
    el.addEventListener("pointerup", endDrag);
    el.addEventListener("pointercancel", endDrag);

    el.addEventListener("pointerleave", () => {
      if (this.drag) return;
      this.mouse = null;
      this.emitCrosshair();
      this.requestOverlay();
    });

    el.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        this.touched();
        const p = pos(e);
        const region = this.regionAt(p.x, p.y);
        if (region?.kind === "price") {
          this.panes[region.pane].ps.scaleBy(e.deltaY * 0.5);
        } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          this.kinetic.stop();
          this.timeScale.pan(-e.deltaX);
          this.emitViewport();
        } else {
          const scale = e.deltaMode === 1 ? 33 : 1; // line vs pixel deltas
          const f = -e.deltaY * scale * 0.0015;
          const at = region?.kind === "pane" ? p.x : this.paneW;
          // A mouse wheel moves in notches (100 px or a few lines each): those ease. A trackpad
          // sends many small steps that are smooth already, so they apply as they come.
          const notch = e.deltaMode === 1 || Math.abs(e.deltaY) >= 50;
          if (notch && motionOn.smoothChart()) this.kinetic.zoom(f, at);
          else {
            this.kinetic.stop();
            this.timeScale.zoom(Math.exp(f), at);
            this.emitViewport();
          }
        }
        this.emitCrosshair();
        this.requestRender();
        this.requestOverlay();
      },
      { passive: false },
    );

    el.addEventListener("dblclick", (e) => {
      this.kinetic.stop();
      this.touched();
      const p = pos(e);
      const region = this.regionAt(p.x, p.y);
      if (region?.kind === "pane" && region.pane === 0 && this.drawings.dblClick(p.x, p.y)) return;
      if (region?.kind === "price") this.panes[region.pane].ps.auto = true;
      if (region?.kind === "time") {
        this.timeScale.barSpacing = TimeScale.DEFAULT_SPACING;
        this.timeScale.clampOffset();
        this.emitViewport();
      }
      this.requestRender();
    });

    this.realtimeBtn.addEventListener("click", () => {
      if (motionOn.smoothChart() && this.timeScale.width > 0) {
        this.kinetic.scrollTo(TimeScale.DEFAULT_RIGHT_OFFSET);
        return;
      }
      this.timeScale.scrollToRealtime();
      this.emitViewport();
      this.requestRender();
    });
    this.autoBtn.addEventListener("click", () => {
      this.touched();
      const ps = this.panes[0].ps;
      ps.auto = !ps.auto;
      this.requestRender();
    });
  }

  /** Drags the separator above pane `i`, trading height between panes i-1 and i. */
  private resizeSeparator(i: number, y: number): void {
    const a = this.panes[i - 1];
    const b = this.panes[i];
    const total = a.height + b.height;
    const newA = clamp(y - a.top, MIN_PANE_H, total - MIN_PANE_H);
    const wa = a.inst ? a.inst.paneWeight : this.mainWeight;
    const wb = b.inst ? b.inst.paneWeight : this.mainWeight;
    const sum = wa + wb;
    const fa = (newA / total) * sum;
    if (a.inst) a.inst.paneWeight = fa;
    else this.mainWeight = fa;
    if (b.inst) b.inst.paneWeight = sum - fa;
    else this.mainWeight = sum - fa;
    this.layoutPanes();
    this.layoutWidgets();
  }

  private updateCursor(region: Region | null): void {
    const dragging = !!this.drag;
    const k = region?.kind;
    const paneCursor = drawingState.tool || drawingState.cursor === "cross" ? "crosshair" : "default";
    this.overlay.style.cursor = k === "pane" ? (dragging ? "grabbing" : paneCursor) : k === "price" || k === "sep" ? "ns-resize" : k === "time" ? "ew-resize" : "default";
  }

  // --------------------------------------------------------------- rendering

  /** The background: the theme's color, or see-through to the animated background behind. */
  private paintBg(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number): void {
    if (chartBackdrop) {
      ctx.clearRect(x, y, w, h);
      return;
    }
    ctx.fillStyle = this.theme.background;
    ctx.fillRect(x, y, w, h);
  }

  private requestRender(): void {
    if (this.mainQueued) return;
    this.mainQueued = true;
    requestAnimationFrame(() => {
      this.mainQueued = false;
      const tDraw = performance.now();
      this.renderMain();
      this.noteDraw(performance.now() - tDraw);
    });
  }

  private requestOverlay(): void {
    if (this.overlayQueued) return;
    this.overlayQueued = true;
    requestAnimationFrame(() => {
      this.overlayQueued = false;
      this.renderOverlay();
    });
  }

  private fmtPrice(p: number): string {
    return p.toFixed(this.decimals);
  }

  /** Formats a value for an indicator's legend / axis. */
  private fmtValue(v: number, format: ValueFormat | undefined): string {
    if (v !== v) return "∅";
    if (format === "price") return this.fmtPrice(v);
    if (format === "volume") return fmtVolume(v);
    if (format === "percent") return `${v.toFixed(2)}%`;
    if (typeof format === "number") return v.toFixed(format);
    return Math.abs(v) >= 1000 ? fmtVolume(v) : v.toFixed(2);
  }

  private visibleRange(): { from: number; to: number } {
    return this.timeScale.visibleRange();
  }

  private renderMain(): void {
    const ctx = this.mainCtx;
    const r = this.dpr;
    const th = this.theme;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.paintBg(ctx, 0, 0, this.main.width, this.main.height);
    const s = this.series;
    const spec = this.spec;
    const tf = this.tf;
    if (!s || !spec || !tf || this.width === 0) return;
    const smooth = motionOn.smoothChart();
    for (const p of this.panes) p.ps.smooth = smooth;

    ctx.setTransform(r, 0, 0, r, 0, 0);
    ctx.font = `${th.fontSize}px ${th.font}`;

    const ts = this.timeScale;
    const mainPs = this.panes[0].ps;
    // The axis width must not follow the fit: digits differ in width ("1" is narrow), so a scale
    // top crossing 58,999 / 59,011 changed the width, which moved the bars on screen, which
    // changed the fit back: the chart shook with auto fit on. Measured as zeros (only the number
    // of characters counts); wider at once, narrower only after 3 s of not needing the room.
    const sample = this.fmtPrice(Math.max(Math.abs(mainPs.max), Math.abs(mainPs.min), s.length ? s.close[s.length - 1] : 0)).replace(/[0-9]/g, "0");
    const need = Math.max(MIN_PRICE_AXIS_W, Math.ceil(ctx.measureText(sample).width) + 22);
    let axisW = this.priceAxisW;
    if (need > axisW) {
      axisW = need;
      this.axisShrinkSince = 0;
    } else if (need < axisW) {
      const now = performance.now();
      if (this.axisShrinkSince === -1 || (this.axisShrinkSince > 0 && now - this.axisShrinkSince >= 3000)) {
        axisW = need;
        this.axisShrinkSince = 0;
      } else if (this.axisShrinkSince === 0) this.axisShrinkSince = now;
    } else this.axisShrinkSince = 0;
    if (axisW !== this.priceAxisW) {
      this.priceAxisW = axisW;
      this.root.style.setProperty("--axis-w", `${axisW}px`);
      this.layoutWidgets();
    }
    const paneW = this.paneW;
    ts.width = paneW;
    ts.count = s.length;
    const { from, to } = this.visibleRange();
    this.engine.setVisible(from, to);

    // Time grid shared by all panes.
    const tTicks = timeTicks(s, ts, this.axisSeconds(), this.tz);

    this.panes.forEach((pane, idx) => {
      if (pane.height <= 0) return;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, pane.top, paneW, pane.height);
      ctx.clip();
      if (idx === 0) this.renderPricePane(pane, from, to, tTicks);
      else this.renderIndicatorPane(pane, from, to, tTicks);
      ctx.restore();
      this.renderPaneAxis(pane, idx === 0);
      if (idx > 0) {
        ctx.fillStyle = th.border;
        ctx.fillRect(0, pane.top, this.width, 1 / r);
      }
    });

    // Time axis
    const bottom = this.panesBottom;
    this.paintBg(ctx, 0, bottom, this.width, TIME_AXIS_H);
    ctx.fillStyle = th.border;
    ctx.fillRect(paneW, 0, 1 / r, this.height);
    ctx.fillRect(0, bottom, this.width, 1 / r);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const t of tTicks) {
      if (t.x < 20 || t.x > paneW - 20) continue;
      ctx.fillStyle = t.major ? th.textStrong : th.text;
      ctx.font = `${t.major ? "600 " : ""}${th.fontSize}px ${th.font}`;
      ctx.fillText(t.label, t.x, bottom + TIME_AXIS_H / 2);
    }
    ctx.font = `${th.fontSize}px ${th.font}`;

    this.autoBtn.classList.toggle("active", mainPs.auto);
    this.realtimeBtn.style.display = ts.isAtRealtime() ? "none" : "block";
    if (!this.mouse && !this.external) this.updateLegendValues(s.length - 1);
    // Auto-fit still gliding to its range: another frame (the crosshair's price label follows).
    // At full rate while the user works the chart; otherwise (live ticks moving the range) at
    // the live rate, so busy charts don't draw every frame.
    if (this.panes.some((p) => p.ps.settling)) {
      if (performance.now() < this.fastUntil) {
        this.requestRender();
        this.requestOverlay();
      } else this.requestLiveRender();
    }
  }

  private env(pane: Pane, from: number, to: number): DrawEnv {
    return {
      ctx: this.mainCtx,
      r: this.dpr,
      ts: this.timeScale,
      y: (p: number) => pane.top + pane.ps.priceToY(p),
      top: pane.top,
      height: pane.height,
      width: this.paneW,
      from,
      to,
      bars: this.series!,
      font: this.theme.font,
      pop: this.popFn,
    };
  }

  // ------------------------------------------------- price flash and big print ripples
  // Drawn on the overlay (the crosshair layer), so the fade never redraws candles or indicators.

  /** Bubbles seen on the live bar (key → bar), so only new ones ripple. */
  private popSeen = new Map<string, number>();
  /** When this chart got its data: bubbles already there when it loads don't ripple. */
  private popSince = 0;
  private ripples: { x: number; y: number; r: number; color: string; t0: number }[] = [];
  /** The last price the axis tag showed, and the flash for a change. */
  private flash = { price: NaN, series: null as BarSeries | null, t0: 0, up: true, rect: null as null | { x: number; y: number; w: number; h: number } };

  // Live market cues (Settings → Animations → Live market cues, Opening and closing bell).
  /** A bar that just opened: a short highlight on it. */
  private newBar: { t0: number; index: number } | null = null;
  /** The open / close bell sweeping across the chart. */
  private bell: { t0: number; label: string } | null = null;
  private bellChecked = NaN;
  /** Footprint cells that just turned imbalanced, or the POC's new row (device px). */
  private glints: { x: number; y: number; w: number; h: number; color: string; t0: number; poc: boolean }[] = [];
  /** The live footprint bar as last drawn: which cells were imbalanced, where the POC was. */
  private fpLive = { series: null as BarSeries | null, bar: -1, ticks: 0, seen: new Set<string>(), poc: NaN };
  /** The countdown pulse: the second last shown, and when the clock last moved (replay pauses). */
  private pulse = { sec: -1, clock: NaN, at: 0 };

  private readonly fpLiveFn = (c: LiveFootprint): void => {
    const st = this.fpLive;
    // Another chart, or rows of another height: these are different rows, nothing is new.
    if (st.series !== this.series || st.ticks !== c.ticks) {
      st.series = this.series;
      st.ticks = c.ticks;
      st.bar = c.bar;
      st.seen = new Set(c.imb.map((x) => x.key));
      st.poc = c.poc?.price ?? NaN;
      return;
    }
    if (c.bar !== st.bar) {
      st.bar = c.bar;
      st.seen.clear();
      st.poc = NaN;
    }
    const now = performance.now();
    const on = motionOn.liveCues() && now - this.popSince > 1500;
    const m = this.mainCtx.getTransform();
    const add = (q: { x: number; y: number; w: number; h: number; color: string }, poc: boolean) => {
      this.glints.push({ x: m.a * q.x + m.e, y: m.d * q.y + m.f, w: m.a * q.w, h: m.d * q.h, color: q.color, t0: now, poc });
      if (this.glints.length > 30) this.glints.shift();
    };
    for (const cell of c.imb) {
      if (st.seen.has(cell.key)) continue;
      st.seen.add(cell.key);
      if (on) add(cell, false);
    }
    if (c.poc) {
      // The bar's first POC isn't a move.
      if (on && st.poc === st.poc && c.poc.price !== st.poc) add(c.poc, true);
      st.poc = c.poc.price;
    }
    if (this.glints.length) this.requestOverlay();
  };

  /** Seconds until the live bar closes (intraday, countdown shown); NaN otherwise. */
  private countdownLeft(): number {
    const s = this.series;
    const tf = this.tf;
    if (!s || !s.length || !tf || tf.seconds >= 86400 || tf.nonTime || !this.settings.countdown) return NaN;
    return s.time[s.length - 1] + tf.seconds - clock.now();
  }

  /** The 9:30 ET open and 16:00 ET close (weekdays): a line sweeps across the chart. */
  private checkBell(): void {
    const now = clock.now();
    const last = this.bellChecked;
    this.bellChecked = now;
    // A jump (a replay skipping ahead, the computer waking up) isn't a bell.
    if (!(last === last) || now <= last || now - last > 120 || !motionOn.bell() || !this.series?.length) return;
    const w = wallClock(now, DEFAULT_DISPLAY_TZ);
    if (w.dow === 0 || w.dow === 6) return;
    const midnight = now - w.secOfDay;
    for (const [sec, label] of BELLS) {
      const t = midnight + sec;
      if (last < t && now >= t) {
        this.bell = { t0: performance.now(), label };
        this.requestOverlay();
      }
    }
  }

  /** Anything still animating on the overlay. */
  private motionPending(): boolean {
    if (!this.series?.length) return false;
    const now = performance.now();
    const left = this.countdownLeft();
    return !!(this.ripples.length || now - this.flash.t0 < FLASH_MS || this.newBar || this.bell || this.glints.length || (left > 0 && left <= 6.5));
  }

  private readonly popFn = (key: string, x: number, y: number, r: number, color: string): void => {
    const bar = this.series ? this.series.length - 1 : -1;
    const k = `${bar}|${key}`;
    if (this.popSeen.has(k)) return;
    // A new bar: the last one's bubbles are history.
    for (const [kk, b] of this.popSeen) if (b !== bar) this.popSeen.delete(kk);
    this.popSeen.set(k, bar);
    const now = performance.now();
    if (!motionOn.bigPrints() || now - this.popSince < 1500) return;
    // Into the overlay's pixels (the indicator may draw translated).
    const m = this.mainCtx.getTransform();
    this.ripples.push({ x: m.a * x + m.c * y + m.e, y: m.b * x + m.d * y + m.f, r: r * m.a, color, t0: now });
    if (this.ripples.length > 40) this.ripples.shift();
    this.requestOverlay();
  };

  /** The last-price tag was drawn here (device pixels): flash it if the price changed. */
  private noteLastPrice(price: number, rect: { x: number; y: number; w: number; h: number }): void {
    const f = this.flash;
    f.rect = rect;
    if (f.series !== this.series) {
      // New data (symbol, timeframe, reload): no flash for that.
      f.series = this.series;
      f.price = price;
      return;
    }
    if (price === f.price || !(f.price === f.price)) {
      f.price = price;
      return;
    }
    const up = price > f.price;
    f.price = price;
    if (!motionOn.priceFlash()) return;
    // A busy market ticks many times a second: at most one flash a second, so it pulses
    // with the activity instead of glowing nonstop.
    const now = performance.now();
    if (now - f.t0 < 1000) return;
    f.up = up;
    f.t0 = now;
    this.requestOverlay();
  }

  /** Draws the flash and ripples on the overlay; asks for another frame while they last. */
  private drawMotion(ctx: CanvasRenderingContext2D): void {
    const now = performance.now();
    let more = false;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const f = this.flash;
    const fa = now - f.t0;
    if (f.rect && fa < FLASH_MS) {
      const k = 1 - fa / FLASH_MS;
      const col = f.up ? this.theme.up : this.theme.down;
      const { x, y, w, h } = f.rect;
      ctx.shadowColor = col;
      ctx.shadowBlur = 18 * k * this.dpr;
      ctx.strokeStyle = setAlpha(col, 0.9 * k);
      ctx.lineWidth = 2 * this.dpr;
      ctx.beginPath();
      ctx.roundRect(x - 1 * this.dpr, y - 1 * this.dpr, w + 2 * this.dpr, h + 2 * this.dpr, 3 * this.dpr);
      ctx.stroke();
      ctx.shadowBlur = 0;
      ctx.fillStyle = `rgba(255, 255, 255, ${0.28 * k * k})`;
      ctx.beginPath();
      ctx.roundRect(x, y, w, h, 2 * this.dpr);
      ctx.fill();
      more = true;
    }
    const RIP = 650;
    this.ripples = this.ripples.filter((p) => now - p.t0 < RIP);
    for (const p of this.ripples) {
      const k = (now - p.t0) / RIP;
      const e = 1 - (1 - k) ** 3;
      // A ring spreading out, and a quick bright pop on the bubble itself.
      ctx.strokeStyle = setAlpha(p.color, 0.85 * (1 - k));
      ctx.lineWidth = (2.2 * (1 - k) + 0.6) * this.dpr;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r * (1 + 1.9 * e), 0, Math.PI * 2);
      ctx.stroke();
      if (k < 0.25) {
        ctx.fillStyle = `rgba(255, 255, 255, ${0.45 * (1 - k / 0.25)})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r * 1.05, 0, Math.PI * 2);
        ctx.fill();
      }
      more = true;
    }
    if (this.drawLiveCues(ctx, now)) more = true;
    ctx.restore();
    if (more) this.requestOverlay();
  }

  /** Countdown pulse, new-bar highlight, footprint glints and the bell (device px). True while any lasts. */
  private drawLiveCues(ctx: CanvasRenderingContext2D, now: number): boolean {
    const r = this.dpr;
    const th = this.theme;
    const s = this.series!;
    const main = this.panes[0];
    let more = false;

    // The last 5 seconds of a bar: the price tag pulses on each second, harder as the close nears.
    const left = this.countdownLeft();
    const f = this.flash;
    if (left > 0 && left <= 6.5) {
      const c = clock.now();
      const p = this.pulse;
      if (c !== p.clock) {
        p.clock = c;
        p.at = now;
      }
      // A paused replay: the clock stands still, so does the pulse.
      const moving = now - p.at < 300;
      const sec = Math.ceil(left);
      if (sec !== p.sec) {
        p.sec = sec;
        // Redraw the tag so its text changes with the pulse.
        this.requestRender();
      }
      if (moving) more = true;
      if (moving && left <= 5 && f.rect && motionOn.liveCues()) {
        const e = 1 - (left - Math.floor(left)); // seconds since the last whole second
        if (e < 0.5) {
          const k = 1 - e / 0.5;
          const strength = 0.45 + 0.14 * (5 - sec);
          const col = lastColor(s, this.style, s.length - 1);
          const { x, y, w, h } = f.rect;
          ctx.shadowColor = col;
          ctx.shadowBlur = 14 * k * strength * r;
          ctx.strokeStyle = setAlpha(col, k * strength);
          ctx.lineWidth = 2 * r;
          ctx.beginPath();
          ctx.roundRect(x - r, y - r, w + 2 * r, h + 2 * r, 3 * r);
          ctx.stroke();
          ctx.shadowBlur = 0;
        }
      }
    }

    // A bar that just opened: a soft column of light on it, fading.
    const nb = this.newBar;
    if (nb) {
      const k = (now - nb.t0) / NEW_BAR_MS;
      if (k >= 1 || nb.index >= s.length + 1) this.newBar = null;
      else {
        const x = this.timeScale.indexToX(nb.index) * r;
        const w = Math.max(3, this.timeScale.barSpacing * 0.9) * r;
        if (x > -w && x < this.paneW * r + w) {
          const y0 = main.top * r;
          const y1 = (main.top + main.height) * r;
          const a = 0.26 * (1 - k) ** 2;
          const g = ctx.createLinearGradient(0, y0, 0, y1);
          g.addColorStop(0, setAlpha(th.accent, 0));
          g.addColorStop(0.5, setAlpha(th.accent, a));
          g.addColorStop(1, setAlpha(th.accent, 0));
          ctx.fillStyle = g;
          ctx.fillRect(x - w / 2, y0, w, y1 - y0);
          // A bright tick at the open.
          const yo = (main.top + main.ps.priceToY(s.open[Math.min(nb.index, s.length - 1)])) * r;
          ctx.fillStyle = `rgba(255, 255, 255, ${0.8 * (1 - k)})`;
          ctx.fillRect(x - w * 0.8, yo - r, w * 1.6, 2 * r);
        }
        more = true;
      }
    }

    // Footprint cells that just turned imbalanced flash white then settle; a new POC glows.
    this.glints = this.glints.filter((q) => now - q.t0 < GLINT_MS);
    for (const q of this.glints) {
      const k = (now - q.t0) / GLINT_MS;
      if (q.poc) {
        ctx.shadowColor = q.color;
        ctx.shadowBlur = 16 * (1 - k) * r;
        ctx.strokeStyle = setAlpha(q.color, 1 - k);
        ctx.lineWidth = 2.5 * r;
        ctx.strokeRect(q.x, q.y, q.w, q.h);
        ctx.shadowBlur = 0;
      } else {
        ctx.fillStyle = `rgba(255, 255, 255, ${0.55 * (1 - k) ** 2})`;
        ctx.fillRect(q.x, q.y, q.w, q.h);
        ctx.strokeStyle = setAlpha(q.color, 1 - k);
        ctx.lineWidth = 1.5 * r;
        ctx.strokeRect(q.x, q.y, q.w, q.h);
      }
      more = true;
    }

    // The bell: a line sweeps left to right across every pane, the label shows a moment longer.
    const b = this.bell;
    if (b) {
      const age = now - b.t0;
      if (age >= BELL_MS) this.bell = null;
      else {
        const W = this.paneW * r;
        const H = this.panesBottom * r;
        const k = Math.min(1, age / BELL_SWEEP_MS);
        if (k < 1) {
          const x = W * (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);
          const trail = 140 * r;
          const g = ctx.createLinearGradient(x - trail, 0, x, 0);
          g.addColorStop(0, setAlpha(th.accent, 0));
          g.addColorStop(1, setAlpha(th.accent, 0.16));
          ctx.fillStyle = g;
          ctx.fillRect(x - trail, 0, trail, H);
          ctx.fillStyle = setAlpha(th.accent, 0.75);
          ctx.fillRect(x - r, 0, 2 * r, H);
        }
        // The label fades in, holds, fades out.
        const la = Math.min(1, age / 200, (BELL_MS - age) / 500);
        ctx.font = `600 ${(th.fontSize + 1) * r}px ${th.font}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const tw = ctx.measureText(b.label).width + 20 * r;
        const lx = W / 2;
        const ly = (main.top + 34) * r;
        ctx.globalAlpha = la;
        ctx.fillStyle = setAlpha(th.accent, 0.9);
        ctx.beginPath();
        ctx.roundRect(lx - tw / 2, ly - 11 * r, tw, 22 * r, 11 * r);
        ctx.fill();
        ctx.fillStyle = textOn(th.accent);
        ctx.fillText(b.label, lx, ly);
        ctx.globalAlpha = 1;
        more = true;
      }
    }
    return more;
  }

  private drawGrid(pane: Pane, minStep: number, tTicks: { x: number }[]): void {
    const ctx = this.mainCtx;
    const r = this.dpr;
    const st = this.settings;
    const color = (op: number | null) => (op === null ? this.theme.grid : setAlpha(this.theme.grid, op / 100));
    if (st.hGrid) {
      ctx.fillStyle = color(st.hGridOpacity);
      for (const p of pane.ps.ticks(minStep)) {
        const y = Math.round((pane.top + pane.ps.priceToY(p)) * r) / r;
        ctx.fillRect(0, y, this.paneW, 1 / r);
      }
    }
    if (st.vGrid) {
      ctx.fillStyle = color(st.vGridOpacity);
      for (const t of tTicks) ctx.fillRect(Math.round(t.x * r) / r, pane.top, 1 / r, pane.height);
    }
  }

  /** Visible min/max of an indicator's plots (and candles), honoring offsets. */
  private indicatorRange(inst: Instance, from: number, to: number, acc: { lo: number; hi: number }): void {
    const out = inst.out;
    if (!out || !inst.visible) return;
    for (const p of inst.def.plots ?? []) {
      const data = out.plots?.[p.id];
      if (!data || !plotStyle(inst, p).visible) continue;
      const off = out.offsets?.[p.id] ?? 0;
      const lo = Math.max(0, from - off);
      const hi = Math.min(data.length - 1, to - off);
      for (let i = lo; i <= hi; i++) {
        const v = data[i];
        if (v < acc.lo) acc.lo = v;
        if (v > acc.hi) acc.hi = v;
      }
      if (p.style === "histogram" || p.style === "columns" || p.style === "area") {
        const b = p.base ?? 0;
        if (b < acc.lo) acc.lo = b;
        if (b > acc.hi) acc.hi = b;
      }
    }
    if (out.candles) {
      for (let i = Math.max(0, from); i <= Math.min(out.candles.high.length - 1, to); i++) {
        if (out.candles.low[i] < acc.lo) acc.lo = out.candles.low[i];
        if (out.candles.high[i] > acc.hi) acc.hi = out.candles.high[i];
      }
    }
  }

  private renderPricePane(pane: Pane, from: number, to: number, tTicks: { x: number }[]): void {
    const s = this.series!;
    // Live recalculation pauses while the latest bar is off screen.
    this.engine.setLivePaused(to < s.length - 1 && !this.timeScale.isAtRealtime());
    const spec = this.spec!;
    const tf = this.tf!;
    const ctx = this.mainCtx;
    const th = this.theme;
    const overlays = this.engine.instances.filter((x) => x.def.placement === "overlay" && x.visible && x.out);

    // Autoscale: candles plus overlay plots that ask for it.
    const acc = { lo: Infinity, hi: -Infinity };
    seriesRange(s, this.style, from, to, acc);
    for (const inst of overlays) if (inst.def.autoscale !== false && !inst.def.ownScale && !inst.def.strip) this.indicatorRange(inst, from, to, acc);
    if (to < from && s.length) acc.lo = acc.hi = s.close[s.length - 1];
    // Footprint statistics rows take the bottom of the pane: keep bars above them.
    const statsH = footprintStatsHeight(this.style);
    if (statsH && acc.hi > acc.lo) acc.lo -= ((acc.hi - acc.lo) * statsH) / Math.max(40, pane.height - statsH - 24);
    pane.ps.fit(acc.lo, acc.hi, spec.tickSize * 8);

    this.drawGrid(pane, spec.tickSize, tTicks);

    // Watermark
    ctx.save();
    if (!this.settings.watermark) ctx.globalAlpha = 0;
    ctx.fillStyle = this.settings.watermarkOpacity === null ? th.watermark : setAlpha(th.textStrong, this.settings.watermarkOpacity / 100);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const mark = `${spec.symbol}, ${tf.label}${this.settings.session === "RTH" && this.sessionApplies() ? " · RTH" : ""}`;
    let size = Math.round(Math.min(72, this.paneW / 9));
    ctx.font = `600 ${size}px ${th.font}`;
    const w = ctx.measureText(mark).width;
    if (w > this.paneW * 0.9) {
      size = Math.max(14, Math.floor((size * this.paneW * 0.9) / w));
      ctx.font = `600 ${size}px ${th.font}`;
    }
    ctx.fillText(mark, this.paneW / 2, pane.top + pane.height / 2);
    ctx.restore();

    const env = this.env(pane, from, to);
    for (const inst of overlays) if (inst.out!.background) drawBackground(env, inst.out!.background);
    // Pane indicators that also highlight bars on the price chart (Pine's bgcolor with force_overlay).
    for (const inst of this.engine.instances) if (inst.visible && inst.out?.priceBackground) drawBackground(env, inst.out.priceBackground);
    for (const inst of overlays) if (inst.out!.draw?.below) inst.out!.draw.below(env);
    // Drawings that sit behind the candles: boxes and profiles.
    for (const inst of overlays) {
      const o = inst.out!;
      if (o.boxes || o.profiles) drawDrawings(env, { ...inst, out: { boxes: o.boxes, profiles: o.profiles } });
    }
    // Own-scale overlays (volume) along the bottom.
    for (const inst of overlays) if (inst.def.ownScale) this.drawOwnScale(env, inst);
    this.drawStrips(env, overlays);

    // Fills and glows behind the candles, so they never tint them.
    for (const inst of overlays) if (!inst.def.ownScale && !inst.def.strip) this.drawInstancePlots(env, inst, "behind");

    let barColors: (string | null)[] | undefined;
    for (const inst of overlays) if (inst.out!.barColors) barColors = inst.out!.barColors;
    const fpEnv = { ctx, r: this.dpr, ts: this.timeScale, ps: pane.ps, top: pane.top, height: pane.height, width: this.paneW, theme: th, live: this.fpLiveFn };
    const fp = this.style.kind === "footprint" ? this.footprint() : null;
    if (to >= from) {
      if (this.style.kind === "footprint") drawFootprint(fpEnv, s, from, to, this.style, fp);
      else drawSeries({ ctx, r: this.dpr, ts: this.timeScale, ps: pane.ps, top: pane.top, height: pane.height }, s, from, to, this.style, barColors);
    }

    for (const inst of overlays) {
      if (inst.def.ownScale || inst.def.strip) continue;
      this.drawInstancePlots(env, inst, "front");
      const o = inst.out!;
      drawDrawings(env, { ...inst, out: { lines: o.lines, labels: o.labels, markers: o.markers, vlines: o.vlines } });
    }
    for (const inst of overlays) if (inst.out!.draw?.above) inst.out!.draw.above(env);

    // Drawing tools, clipped to the price pane.
    const dv = this.drawView();
    if (dv) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, pane.top, this.paneW, pane.height);
      ctx.clip();
      this.drawings.render(dv);
      ctx.restore();
    }
    if (this.alertLines.length || this.alertMarks.length) this.drawAlerts(ctx, pane);

    // Best bid / ask lines.
    const ba = this.settings.bidAsk ? this.bidAsk() : null;
    if (ba) {
      const r = this.dpr;
      ctx.save();
      ctx.lineWidth = 1 / r;
      ctx.setLineDash([4, 3]);
      for (const [p, c] of [
        [ba.bid, th.up],
        [ba.ask, th.down],
      ] as const) {
        const y = Math.round((pane.top + pane.ps.priceToY(p)) * r) / r + 0.5 / r;
        ctx.strokeStyle = setAlpha(c, 0.85);
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(this.paneW, y);
        ctx.stroke();
      }
      // Labels at the right end, just inside the plot: ask above its line, bid below its line.
      ctx.setLineDash([]);
      ctx.font = `${Math.max(9, th.fontSize - 1)}px ${th.font}`;
      ctx.textBaseline = "middle";
      ctx.textAlign = "right";
      for (const [p, c, txt, above] of [
        [ba.ask, th.down, `Ask ${this.fmtPrice(ba.ask)}`, true],
        [ba.bid, th.up, `Bid ${this.fmtPrice(ba.bid)}`, false],
      ] as const) {
        const y = pane.top + pane.ps.priceToY(p);
        const w = ctx.measureText(txt).width + 8;
        const hgt = 14;
        const top = above ? y - hgt - 1 : y + 1;
        ctx.fillStyle = setAlpha(c, 0.9);
        roundRect(ctx, this.paneW - w - 4, top, w, hgt, 2);
        ctx.fill();
        ctx.fillStyle = textOn(c);
        ctx.fillText(txt, this.paneW - 8, top + hgt / 2);
      }
      ctx.restore();
    }

    // Last price line
    if (s.length) {
      const r = this.dpr;
      const i = s.length - 1;
      const y = Math.round((pane.top + pane.ps.priceToY(s.close[i])) * r) / r;
      ctx.save();
      ctx.strokeStyle = lastColor(s, this.style, i);
      ctx.lineWidth = 1 / r;
      ctx.setLineDash([1, 2]);
      ctx.beginPath();
      ctx.moveTo(0, y + 0.5 / r);
      ctx.lineTo(this.paneW, y + 0.5 / r);
      ctx.stroke();
      ctx.restore();
    }
    if (statsH) drawFootprintStats(fpEnv, s, from, to, this.style, fp);
  }

  private renderIndicatorPane(pane: Pane, from: number, to: number, tTicks: { x: number }[]): void {
    const inst = pane.inst!;
    const def = inst.def;
    const acc = { lo: Infinity, hi: -Infinity };
    this.indicatorRange(inst, from, to, acc);
    for (const h of def.hlines ?? []) {
      const st = hlineStyle(inst, h);
      if (!st.visible) continue;
      if (st.value < acc.lo) acc.lo = st.value;
      if (st.value > acc.hi) acc.hi = st.value;
    }
    if (!isFinite(acc.lo)) {
      acc.lo = 0;
      acc.hi = 1;
    }
    const span = Math.abs(acc.hi - acc.lo);
    pane.ps.fit(acc.lo, acc.hi, Math.max(span * 0.01, Math.abs(acc.hi) * 1e-6, 1e-9));
    this.drawGrid(pane, def.format === "price" ? this.spec!.tickSize : 1e-9, tTicks);
    if (!inst.visible || !inst.out) return;
    const env = this.env(pane, from, to);
    const out = inst.out;
    if (out.background) drawBackground(env, out.background);
    if (out.boxes || out.profiles) drawDrawings(env, { ...inst, out: { boxes: out.boxes, profiles: out.profiles } });
    this.drawInstancePlots(env, inst);
    if (out.candles) drawPaneCandles(env, out.candles.open, out.candles.high, out.candles.low, out.candles.close, this.theme.up, this.theme.down);
    drawDrawings(env, { ...inst, out: { lines: out.lines, labels: out.labels, markers: out.markers, vlines: out.vlines } });
  }

  /**
   * Fills, levels and plots of one indicator. On the price chart it's called twice: "behind"
   * (fills and plots marked behind) before the candles, "front" (levels and lines) after.
   * An indicator set to draw below the candles (Style tab) puts all of them in "behind".
   */
  private drawInstancePlots(env: DrawEnv, inst: Instance, part: "all" | "behind" | "front" = "all"): void {
    const def = inst.def;
    const below = (inst.styles[LAYER_KEY]?.order ?? def.order) === "below";
    const out = inst.out!;
    const ctx = this.mainCtx;
    ctx.save();
    // Fills first, so lines sit on top.
    if (part !== "front") (def.fills ?? []).forEach((f, k) => {
      const st = fillStyle(inst, k, f.color);
      if (!st.visible) return;
      const ha = def.hlines?.find((h) => h.id === f.a);
      const hb = def.hlines?.find((h) => h.id === f.b);
      if (ha && hb) {
        const sa = hlineStyle(inst, ha);
        const sb = hlineStyle(inst, hb);
        if (!sa.visible || !sb.visible) return;
        const y1 = env.y(sa.value);
        const y2 = env.y(sb.value);
        ctx.fillStyle = tc(st.color);
        ctx.fillRect(0, Math.min(y1, y2), env.width, Math.abs(y2 - y1));
        return;
      }
      const a = out.plots?.[f.a];
      const b = out.plots?.[f.b];
      const pa = def.plots?.find((p) => p.id === f.a);
      const pb = def.plots?.find((p) => p.id === f.b);
      // Helper plots (display none) never block a fill; hidden visible plots do.
      const shown = (p?: PlotDef) => !p || p.display === "none" || plotStyle(inst, p).visible;
      if (!a || !b || !shown(pa) || !shown(pb)) return;
      const g = f.gradient ? out.fillGradients?.[k] : undefined;
      if (g) drawGradientFill(env, a, b, g, out.offsets?.[f.a] ?? 0);
      else drawPlotFill(env, a, b, st.color, out.fillColors?.[k], out.offsets?.[f.a] ?? 0);
    });
    if (part === "all" || (part === "behind") === below) {
      for (const h of def.hlines ?? []) {
        const st = hlineStyle(inst, h);
        if (st.visible) drawHLine(env, st.value, st.color, !!h.dashed);
      }
    }
    for (const p of def.plots ?? []) {
      if (part !== "all" && (below || !!p.behind) !== (part === "behind")) continue;
      const data = out.plots?.[p.id];
      if (data) drawPlot(env, inst, p, data, out.offsets?.[p.id] ?? 0);
    }
    ctx.restore();
  }

  /**
   * Strip overlays (e.g. squeeze dots): one row of dots per strip along the
   * bottom of the price pane, stacked just above any own-scale overlay (volume).
   */
  private drawStrips(env: DrawEnv, overlays: Instance[]): void {
    const strips = overlays.filter((x) => x.def.strip);
    if (!strips.length) return;
    const volumeFrac = Math.max(0, ...overlays.filter((x) => x.def.ownScale).map((x) => x.def.ownScale!.heightFraction));
    const ctx = this.mainCtx;
    const ts = this.timeScale;
    const r = Math.max(1.5, Math.min(3, ts.barSpacing * 0.3));
    let y = env.top + env.height * (1 - volumeFrac) - r - 4;
    for (const inst of strips) {
      for (const p of inst.def.plots ?? []) {
        const st = plotStyle(inst, p);
        const data = inst.out?.plots?.[p.id];
        if (!data || !st.visible) continue;
        const colors = st.overridden ? undefined : inst.out?.colors?.[p.id];
        for (let i = Math.max(0, env.from); i <= Math.min(data.length - 1, env.to); i++) {
          if (data[i] !== data[i]) continue;
          ctx.fillStyle = (colors && colors[i]) || st.color;
          ctx.beginPath();
          ctx.arc(ts.indexToX(i), y, r, 0, Math.PI * 2);
          ctx.fill();
        }
        y -= 2 * r + 3;
      }
    }
  }

  /** Overlay with its own scale in the bottom part of the price pane (volume). */
  private drawOwnScale(env: DrawEnv, inst: Instance): void {
    const frac = inst.def.ownScale!.heightFraction;
    const acc = { lo: 0, hi: -Infinity };
    this.indicatorRange(inst, env.from, env.to, acc);
    if (!(acc.hi > 0)) return;
    const bottom = env.top + env.height;
    const h = env.height * frac;
    const yMap = (v: number) => bottom - (v / acc.hi) * h;
    const out = inst.out!;
    const ctx = this.mainCtx;
    ctx.save();
    for (const p of inst.def.plots ?? []) {
      const data = out.plots?.[p.id];
      if (data) drawPlot(env, inst, p, data, out.offsets?.[p.id] ?? 0, yMap);
    }
    ctx.restore();
  }

  /** Seconds per bar for time-axis labels; for bars that aren't time-based, the visible average. */
  private axisSeconds(): number {
    const tf = this.tf!;
    if (!tf.nonTime) return tf.seconds;
    const s = this.series!;
    const { from, to } = this.timeScale.visibleRange();
    const a = Math.max(0, from);
    const b = Math.min(s.length - 1, to);
    return b > a ? Math.max(1, (s.time[b] - s.time[a]) / (b - a)) : 60;
  }

  /** Price axis of one pane: grid labels, last-value tags, and (price pane) the last price label. */
  private renderPaneAxis(pane: Pane, isPrice: boolean): void {
    const ctx = this.mainCtx;
    const th = this.theme;
    const r = this.dpr;
    const paneW = this.paneW;
    const s = this.series!;
    const tf = this.tf!;
    this.paintBg(ctx, paneW, pane.top, this.priceAxisW, pane.height);
    ctx.font = `${th.fontSize}px ${th.font}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";

    // Tags first so grid labels can avoid them.
    const tags: { y: number; h: number; color: string; lines: string[] }[] = [];
    if (isPrice && s.length) {
      const i = s.length - 1;
      const countdown = this.settings.countdown && tf.seconds < 86400 && !tf.nonTime ? fmtCountdown(s.time[i] + tf.seconds - clock.now()) : "";
      tags.push({ y: pane.top + pane.ps.priceToY(s.close[i]), h: countdown ? 34 : 20, color: lastColor(s, this.style, i), lines: countdown ? [this.fmtPrice(s.close[i]), countdown] : [this.fmtPrice(s.close[i])] });
    }
    if (isPrice) {
      for (const t of this.drawings.axisTags()) tags.push({ y: pane.top + pane.ps.priceToY(t.price), h: 20, color: t.color, lines: [this.fmtPrice(t.price)] });
      for (const l of this.alertLines) tags.push({ y: pane.top + pane.ps.priceToY(l.price), h: 20, color: l.active ? ALERT_COLOR : setAlpha(th.text, 0.45), lines: [this.fmtPrice(l.price)] });
    }
    const insts = isPrice ? this.engine.instances.filter((x) => x.def.placement === "overlay" && !x.def.ownScale && !x.def.strip) : pane.inst ? [pane.inst] : [];
    for (const inst of insts) {
      if (!inst.visible || !inst.out) continue;
      for (const p of inst.def.plots ?? []) {
        if (p.noLegend) continue;
        const data = inst.out.plots?.[p.id];
        const st = plotStyle(inst, p);
        if (!data || !st.visible || !data.length) continue;
        let i = data.length - 1;
        while (i >= 0 && data[i] !== data[i]) i--;
        if (i < 0 || data.length - 1 - i > 3) continue;
        const color = (!st.overridden && inst.out.colors?.[p.id]?.[i]) || st.color;
        tags.push({ y: pane.top + pane.ps.priceToY(data[i]), h: 18, color, lines: [this.fmtValue(data[i], inst.def.format)] });
      }
      if (inst.out.candles) {
        const c = inst.out.candles.close;
        const i = c.length - 1;
        if (i >= 0 && c[i] === c[i]) tags.push({ y: pane.top + pane.ps.priceToY(c[i]), h: 18, color: c[i] >= inst.out.candles.open[i] ? th.up : th.down, lines: [this.fmtValue(c[i], inst.def.format)] });
      }
    }
    const visibleTags = tags.filter((t) => t.y >= pane.top && t.y <= pane.top + pane.height);

    // Grid labels
    const minStep = isPrice ? this.spec!.tickSize : pane.inst?.def.format === "price" ? this.spec!.tickSize : 1e-9;
    const fmt = (v: number) => (isPrice ? this.fmtPrice(v) : this.fmtAxis(v, pane));
    ctx.fillStyle = th.text;
    for (const p of pane.ps.ticks(minStep)) {
      const y = pane.top + pane.ps.priceToY(p);
      if (y < pane.top + 8 || y > pane.top + pane.height - 8) continue;
      if (visibleTags.some((t) => y > t.y - 10 - 8 && y < t.y - 10 + t.h + 8)) continue;
      ctx.fillRect(paneW, Math.round(y * r) / r, 4, 1 / r);
      ctx.fillText(fmt(p), paneW + 9, y);
    }
    // Reverse order: the price tag (first) is drawn last so it stays on top.
    for (const t of [...visibleTags].reverse()) {
      const top = clamp(t.y - 10, pane.top, pane.top + pane.height - t.h);
      const tagC = tc(t.color);
      ctx.fillStyle = tagC;
      roundRect(ctx, paneW + 1, top, this.priceAxisW - 2, t.h, 2);
      ctx.fill();
      if (isPrice && t === tags[0] && s.length) {
        const m = ctx.getTransform();
        this.noteLastPrice(s.close[s.length - 1], { x: m.a * (paneW + 1) + m.e, y: m.d * top + m.f, w: m.a * (this.priceAxisW - 2), h: m.d * t.h });
      }
      ctx.fillStyle = textOn(tagC);
      ctx.fillText(t.lines[0], paneW + 9, top + (t.h === 18 ? 9 : 10));
      if (t.lines[1]) {
        ctx.globalAlpha = 0.85;
        ctx.fillText(t.lines[1], paneW + 9, top + 25);
        ctx.globalAlpha = 1;
      }
    }
  }

  private fmtAxis(v: number, pane: Pane): string {
    const f = pane.inst?.def.format;
    if (f === "volume" || Math.abs(v) >= 10000) return fmtVolume(v);
    if (f === "price") return this.fmtPrice(v);
    const span = Math.abs(pane.ps.max - pane.ps.min);
    const dec = span >= 50 ? 0 : span >= 5 ? 1 : span >= 0.5 ? 2 : span >= 0.05 ? 3 : 4;
    return v.toFixed(dec);
  }

  private readonly onDebugToggle = () => this.requestOverlay();
  private drawTimes: { t: number; ms: number }[] = [];

  private noteDraw(ms: number): void {
    const now = performance.now();
    this.drawTimes.push({ t: now, ms });
    while (this.drawTimes.length && this.drawTimes[0].t < now - 2000) this.drawTimes.shift();
  }

  private renderOverlay(): void {
    this.renderOverlayInner();
    if (this.motionPending()) this.drawMotion(this.overlayCtx);
    if (this.series?.length) this.drawFootprintTooltip();
    if (debugState.on) this.drawDebug();
  }

  /** Footprint chart: details of the row under the cursor (sells x buys, delta, imbalance). */
  private drawFootprintTooltip(): void {
    const m = this.mouse;
    if (!m || m.pane !== 0 || this.style.kind !== "footprint" || drawingState.tool) return;
    const fp = this.footprint();
    const s = this.series!;
    const idx = Math.round(this.timeScale.xToIndex(m.x));
    if (!fp || idx < 0 || idx >= s.length) return;
    const set = this.style.settings;
    const ticks = fp.rowTicks(String(set.rowMode ?? "Auto"), Number(set.rowTicks ?? 4));
    const rows = tooltipRows;
    if (!mergeRows(fp, idx, ticks, rows)) return;
    const pane = this.panes[0];
    const price = pane.ps.yToPrice(m.y - pane.top);
    const j = Math.floor(price / (ticks * fp.tickSize)) - rows.k0;
    if (j < 0 || j >= rows.n) return;
    const b = rows.buy[j];
    const sv = rows.sell[j];
    const vol = b + sv;
    let barVol = 0;
    for (let q = 0; q < rows.n; q++) barVol += rows.buy[q] + rows.sell[q];
    const ratio = Number(set.imb ?? 300) / 100;
    const below = j > 0 ? rows.sell[j - 1] : 0;
    const above = j < rows.n - 1 ? rows.buy[j + 1] : 0;
    const pr = profileOf(rows);
    const fmtP = (p: number) => this.fmtPrice(p);
    const lines: [string, string, string?][] = [
      [`${fmtP(rows.dn(j))} – ${fmtP(rows.up(j))}`, j === pr.poc ? "POC" : j >= pr.va0 && j <= pr.va1 ? "in VA" : ""],
      ["Sell (bid) × Buy (ask)", `${fmtVol(sv)} × ${fmtVol(b)}`],
      ["Delta", fmtDelta(b - sv), b - sv >= 0 ? "#26A69A" : "#EF5350"],
      ["Volume", `${fmtVol(vol)} (${barVol > 0 ? ((100 * vol) / barVol).toFixed(0) : 0}% of bar)`],
      ["Buys vs sells below", below > 0 ? `${(b / below).toFixed(1)}×${b >= below * ratio ? "  imbalance" : ""}` : "–", below > 0 && b >= below * ratio ? "#00E676" : undefined],
      ["Sells vs buys above", above > 0 ? `${(sv / above).toFixed(1)}×${sv >= above * ratio ? "  imbalance" : ""}` : "–", above > 0 && sv >= above * ratio ? "#FF1744" : undefined],
    ];
    const ctx = this.overlayCtx;
    const r = this.dpr;
    ctx.setTransform(r, 0, 0, r, 0, 0);
    ctx.font = `11px ${this.theme.font}`;
    const w = 236;
    const h = lines.length * 15 + 8;
    let x = m.x + 16;
    let y = m.y + 16;
    if (x + w > this.paneW) x = m.x - w - 16;
    if (y + h > pane.top + pane.height) y = m.y - h - 16;
    ctx.fillStyle = "rgba(19,23,34,0.94)";
    ctx.strokeStyle = this.theme.border;
    ctx.lineWidth = 1;
    ctx.fillRect(x, y, w, h);
    ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
    ctx.textBaseline = "middle";
    lines.forEach(([k, v, c], q) => {
      const yy = y + 11 + q * 15;
      ctx.textAlign = "left";
      ctx.fillStyle = q === 0 ? "#fff" : this.theme.text;
      ctx.fillText(k, x + 8, yy);
      ctx.textAlign = "right";
      ctx.fillStyle = c ?? (q === 0 ? "#FFD600" : "#fff");
      ctx.fillText(v, x + w - 8, yy);
    });
  }

  /** Debug box (top right of the price pane): redraws per second, draw time, each indicator's cost. */
  private drawDebug(): void {
    const ctx = this.overlayCtx;
    const r = this.dpr;
    const now = performance.now();
    const recent = this.drawTimes.filter((d) => d.t >= now - 1000);
    const avg = recent.length ? recent.reduce((a, d) => a + d.ms, 0) / recent.length : 0;
    const max = recent.reduce((a, d) => Math.max(a, d.ms), 0);
    const rows: [string, string][] = [
      ["Redraws / s", String(recent.length)],
      ["Draw (avg / max)", `${avg.toFixed(1)} / ${max.toFixed(1)} ms`],
    ];
    const inst = [...this.engine.instances].sort((a, b) => b.costMs - a.costMs);
    for (const i of inst) rows.push([i.def.short ?? i.def.name, `${i.costMs.toFixed(1)} ms`]);
    const mem = (performance as unknown as { memory?: { usedJSHeapSize: number } }).memory;
    if (mem) rows.push(["JS memory", `${Math.round(mem.usedJSHeapSize / 1048576)} MB`]);
    if (inst.some((i) => i.def.id === "cvd-zones-heatmap")) {
      const hc = heatCost();
      const f = (v: number) => (v === v ? v.toFixed(2) : "–");
      rows.push(["Heatmap ms/1k cells", hc.available ? `GPU ${f(hc.gpu)} · CPU ${f(hc.cpu)}` : `CPU ${f(hc.cpu)} (no GPU)`]);
    }
    ctx.setTransform(r, 0, 0, r, 0, 0);
    ctx.font = `11px ${this.theme.font}`;
    const w = 220;
    const h = rows.length * 15 + 10;
    const x = this.paneW - w - 8;
    const y = 34;
    ctx.fillStyle = "rgba(0,0,0,0.72)";
    ctx.fillRect(x, y, w, h);
    ctx.textBaseline = "middle";
    rows.forEach(([k, v], j) => {
      const yy = y + 12 + j * 15;
      ctx.textAlign = "left";
      ctx.fillStyle = j < 2 ? "#FFD54F" : "#d1d4dc";
      ctx.fillText(k.length > 24 ? k.slice(0, 23) + "…" : k, x + 8, yy);
      ctx.textAlign = "right";
      const ms = parseFloat(v);
      ctx.fillStyle = j >= 2 && v.endsWith("ms") ? (ms >= 16 ? "#FF5252" : ms >= 4 ? "#FFB74D" : "#69F0AE") : "#fff";
      ctx.fillText(v, x + w - 8, yy);
    });
  }

  private renderOverlayInner(): void {
    const ctx = this.overlayCtx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.overlay.width, this.overlay.height);
    const s = this.series;
    const tf = this.tf;
    const spec = this.spec;
    if (!s || !tf || !spec || !s.length) return;
    const ts = this.timeScale;

    if (this.mouse) {
      const idx = Math.round(ts.xToIndex(this.mouse.x));
      const pane = this.panes[this.mouse.pane];
      this.drawCrosshair(idx, this.mouse.y, pane);
      this.updateLegendValues(idx >= 0 && idx < s.length ? idx : s.length - 1);
      return;
    }

    const ext = this.external;
    if (ext && ext.time >= s.time[0]) {
      const n = s.length;
      const idx = ext.time >= s.time[n - 1] + tf.seconds ? Math.floor(this.timeToIndex(ext.time)) : s.indexAtOrBefore(ext.time);
      const main = this.panes[0];
      const samePrice = ext.underlying === spec.underlying && ext.price === ext.price;
      this.drawCrosshair(idx, samePrice ? main.top + main.ps.priceToY(ext.price) : null, main);
      this.updateLegendValues(idx >= 0 && idx < n ? idx : n - 1);
      return;
    }
    this.updateLegendValues(s.length - 1);
  }

  /** Vertical line across all panes; horizontal line + label in `pane` when y is given. */
  private drawCrosshair(idx: number, y: number | null, pane: Pane): void {
    const ctx = this.overlayCtx;
    const r = this.dpr;
    const th = this.theme;
    const s = this.series!;
    const tf = this.tf!;
    const ts = this.timeScale;
    const paneW = this.paneW;
    const bottom = this.panesBottom;
    const x = Math.round(ts.indexToX(idx) * r) / r;
    const showV = x >= 0 && x <= paneW;
    const showH = y !== null && y >= pane.top && y <= pane.top + pane.height;
    const yy = showH ? Math.round(y! * r) / r : 0;

    ctx.setTransform(r, 0, 0, r, 0, 0);
    // Cursor modes: cross draws the crosshair lines; dot draws a dot; arrow / eraser draw none (labels stay).
    const mode = drawingState.tool || !this.mouse ? "cross" : drawingState.cursor;
    if (mode === "cross") {
      ctx.strokeStyle = th.crosshair;
      ctx.lineWidth = 1 / r;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      if (showV) {
        ctx.moveTo(x + 0.5 / r, 0);
        ctx.lineTo(x + 0.5 / r, bottom);
      }
      if (showH) {
        ctx.moveTo(0, yy + 0.5 / r);
        ctx.lineTo(paneW, yy + 0.5 / r);
      }
      ctx.stroke();
      ctx.setLineDash([]);
    } else if (mode === "dot" && showH && this.mouse) {
      ctx.fillStyle = th.crosshairLabel;
      ctx.beginPath();
      ctx.arc(this.mouse.x, yy, 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.font = `${th.fontSize}px ${th.font}`;
    ctx.textBaseline = "middle";

    if (showH) {
      const v = pane.ps.yToPrice(yy - pane.top);
      let text: string;
      if (!pane.inst) {
        const tick = this.spec?.tickSize ?? 0.01;
        text = this.fmtPrice(Math.round(v / tick) * tick);
      } else text = this.fmtAxis(v, pane);
      ctx.fillStyle = th.crosshairLabel;
      const ly = clamp(yy - 10, pane.top, pane.top + pane.height - 20);
      roundRect(ctx, paneW + 1, ly, this.priceAxisW - 2, 20, 2);
      ctx.fill();
      ctx.fillStyle = th.textStrong;
      ctx.textAlign = "left";
      ctx.fillText(text, paneW + 9, ly + 10);
    }

    if (showV) {
      const t = idx < s.length ? s.time[Math.max(0, idx)] : s.time[s.length - 1] + (idx - (s.length - 1)) * tf.seconds;
      const label = crosshairTimeLabel(t, tf.nonTime ? 1 : tf.seconds, this.tz);
      const w = ctx.measureText(label).width + 16;
      const lx = clamp(x - w / 2, 0, paneW - w);
      ctx.fillStyle = th.crosshairLabel;
      roundRect(ctx, lx, bottom + 2, w, TIME_AXIS_H - 4, 2);
      ctx.fill();
      ctx.fillStyle = th.textStrong;
      ctx.textAlign = "center";
      ctx.fillText(label, lx + w / 2, bottom + TIME_AXIS_H / 2);
    }
  }

  // ---------------------------------------------------------------- legends

  private makeLegend(): HTMLDivElement {
    const el = document.createElement("div");
    el.className = "chart-legend";
    this.legendLayer.append(el);
    return el;
  }

  /** Rebuilds legend rows (structure); values are filled by updateLegendValues. */
  private rebuildLegends(): void {
    for (const pane of this.panes) {
      pane.legend.innerHTML = "";
      if (!pane.inst) {
        const row = document.createElement("div");
        row.className = "row sym-row";
        row.innerHTML = `<span class="feed-dot hidden"></span><span class="sym"></span><span class="ohlc"></span>`;
        pane.legend.append(row);
        this.applyFeedStatus();
        const overlays = this.engine.instances.filter((inst) => inst.def.placement === "overlay");
        if (!this.legendCollapsed) for (const inst of overlays) pane.legend.append(this.makeIndicatorRow(inst));
        if (overlays.length) pane.legend.append(this.makeLegendToggle(overlays.length));
      } else {
        pane.legend.append(this.makeIndicatorRow(pane.inst));
      }
    }
    this.updateLegendValues(this.series ? this.series.length - 1 : -1);
  }

  /** Collapses / expands the indicator rows in the price pane legend. */
  setLegendCollapsed(collapsed: boolean): void {
    if (collapsed === this.legendCollapsed) return;
    this.legendCollapsed = collapsed;
    this.rebuildLegends();
  }

  private makeLegendToggle(count: number): HTMLElement {
    const b = document.createElement("button");
    b.className = `legend-toggle${this.legendCollapsed ? " collapsed" : ""}`;
    b.innerHTML = this.legendCollapsed ? `<span class="lt-arrow">▼</span><span class="lt-count">${count}</span>` : `<span class="lt-arrow">▲</span>`;
    b.title = this.legendCollapsed ? `Show the indicator list (${count})` : "Hide the indicator list";
    b.addEventListener("pointerdown", (e) => e.stopPropagation());
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      this.setLegendCollapsed(!this.legendCollapsed);
      this.callbacks.onLegendCollapsed?.(this.legendCollapsed);
    });
    return b;
  }

  private makeIndicatorRow(inst: Instance): HTMLDivElement {
    const row = document.createElement("div");
    row.className = `row ind-row${inst.visible ? "" : " off"}`;
    row.dataset.uid = inst.uid;
    const name = document.createElement("span");
    name.className = "ind-name";
    name.textContent = legendTitle(inst);
    const vals = document.createElement("span");
    vals.className = "ind-vals";
    const btns = document.createElement("span");
    btns.className = "ind-btns";
    const mk = (label: string, title: string, fn: () => void) => {
      const b = document.createElement("button");
      b.textContent = label;
      b.title = title;
      b.addEventListener("pointerdown", (e) => e.stopPropagation());
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        fn();
      });
      btns.append(b);
    };
    mk(inst.visible ? "◉" : "○", inst.visible ? "Hide" : "Show", () => this.setIndicatorVisible(inst.uid, !inst.visible));
    mk("⚙", "Settings", () => this.callbacks.onIndicatorSettings?.(inst.uid));
    mk("✕", "Remove", () => this.removeIndicator(inst.uid));
    row.append(name, vals, btns);
    return row;
  }

  private updateLegendValues(i: number): void {
    const s = this.series;
    const spec = this.spec;
    const tf = this.tf;
    if (!s || !spec || !tf || i < 0 || i >= s.length) return;
    if (i !== this.legendIndex || this.barCbs.size) {
      this.legendIndex = i;
      for (const cb of this.barCbs) cb(i);
    }
    // Price row
    const legend = this.panes[0].legend;
    const sym = legend.querySelector<HTMLElement>(".sym");
    const ohlc = legend.querySelector<HTMLElement>(".ohlc");
    if (sym && ohlc) {
      sym.textContent = `${spec.symbol} · ${tf.label}${this.settings.session === "RTH" && this.sessionApplies() ? " · RTH" : ""} · ${spec.exchange}`;
      const o = s.open[i];
      const h = s.high[i];
      const l = s.low[i];
      const c = s.close[i];
      const prev = i > 0 ? s.close[i - 1] : o;
      const chg = c - prev;
      const pct = prev ? (chg / prev) * 100 : 0;
      const sign = chg >= 0 ? "+" : "";
      const f = (p: number) => this.fmtPrice(p);
      ohlc.className = `ohlc ${c >= o ? "up" : "down"}`;
      ohlc.innerHTML = `<span class="ohl"><i>O</i>${f(o)} <i>H</i>${f(h)} <i>L</i>${f(l)} </span><i>C</i>${f(c)} <span>${sign}${f(chg)} (${sign}${pct.toFixed(2)}%)</span>`;
    }
    // Indicator rows.
    for (const inst of this.engine.instances) {
      const nm = this.legendLayer.querySelector<HTMLElement>(`.ind-row[data-uid="${inst.uid}"] .ind-name`);
      if (nm) {
        const title = legendTitle(inst);
        if (nm.textContent !== title) nm.textContent = title;
      }
      const row = this.legendLayer.querySelector<HTMLElement>(`.ind-row[data-uid="${inst.uid}"] .ind-vals`);
      if (!row) continue;
      if (inst.error) {
        row.innerHTML = `<span class="err" title="${escapeHtml(inst.error)}">${escapeHtml(inst.error)}</span>`;
        continue;
      }
      if (!inst.visible || !inst.out) {
        row.innerHTML = "";
        continue;
      }
      const parts: string[] = [];
      for (const p of inst.def.plots ?? []) {
        if (p.noLegend) continue;
        const data = inst.out.plots?.[p.id];
        const st = plotStyle(inst, p);
        if (!data || !st.visible) continue;
        const j = i - (inst.out.offsets?.[p.id] ?? 0);
        const v = j >= 0 && j < data.length ? data[j] : NaN;
        // Skip plots that are switched off by an input (no values anywhere recent).
        if (v !== v && !hasRecentValue(data)) continue;
        const color = (!st.overridden && inst.out.colors?.[p.id]?.[j]) || st.color;
        parts.push(`<span style="color:${tc(color)}">${this.fmtValue(v, inst.def.format)}</span>`);
      }
      // Candle outputs can be a bar behind while live bars arrive.
      if (inst.out.candles && i < inst.out.candles.close.length) {
        const c = inst.out.candles.close[i];
        parts.push(`<span class="${c >= inst.out.candles.open[i] ? "up" : "down"}">${this.fmtValue(c, inst.def.format)}</span>`);
      }
      row.innerHTML = parts.join(" ");
    }
  }
}

/** "EMA 9 close" style title from an instance's main inputs. */
/** Placeholder candles for the loading state: a random walk, drawn once (scaled to the chart). */
const SKELETON_SVG = (() => {
  let p = 50;
  let path = "";
  for (let i = 0; i < 64; i++) {
    const o = p;
    p = Math.max(15, Math.min(85, p + (Math.sin(i * 1.7) * 0.6 + Math.sin(i * 0.31) * 0.9 + Math.cos(i * 4.3) * 0.5) * 4));
    const top = Math.min(o, p) - 2 - ((i * 7) % 5);
    const bot = Math.max(o, p) + 2 + ((i * 3) % 4);
    const x = i * 10 + 3;
    path += `M${x + 2} ${top}V${bot}M${x} ${Math.min(o, p)}h4v${Math.max(1, Math.abs(p - o))}h-4z`;
  }
  return `<svg viewBox="0 0 640 100" preserveAspectRatio="none"><path d="${path}"/></svg>`;
})();

/** How long the last-price flash takes to fade (ms). */
const FLASH_MS = 550;
/** Live market cues (ms). */
const NEW_BAR_MS = 800;
const GLINT_MS = 650;
const BELL_SWEEP_MS = 1200;
const BELL_MS = 3000;
/** The bell: seconds after midnight New York time, and its label. */
const BELLS: [number, string][] = [
  [9.5 * 3600, "9:30  RTH open"],
  [16 * 3600, "16:00  RTH close"],
];

/** An animated background shows behind the charts: they leave their background see-through. */
let chartBackdrop = false;
export function setChartBackdrop(on: boolean): void {
  chartBackdrop = on;
}

function legendTitle(inst: Instance, withStatus = true): string {
  const bits: string[] = [];
  for (const d of inst.def.inputs) {
    if (bits.length >= 4) break;
    const v = inst.inputs[d.id];
    if (d.type === "int" || d.type === "float" || d.type === "source" || d.type === "select" || d.type === "symbol" || d.type === "timeframe") {
      if (d.type === "select" && (v === "None" || String(v).length > 10)) continue;
      if (d.id === "count" || d.id.startsWith("enh_")) continue;
      bits.push(String(v));
    }
  }
  const status = withStatus && inst.out?.status ? ` · ${inst.out.status}` : "";
  return `${inst.def.short ?? inst.def.name} ${bits.join(" ")}`.trim() + status;
}

function hasRecentValue(data: Float64Array): boolean {
  for (let i = data.length - 1; i >= Math.max(0, data.length - 300); i--) if (data[i] === data[i]) return true;
  return false;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function fmtVolume(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e6) return (v / 1e6).toFixed(2) + "M";
  if (a >= 1e4) return (v / 1e3).toFixed(1) + "K";
  return fmtSmall(v);
}

function fmtCountdown(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p = (n: number) => (n < 10 ? "0" + n : String(n));
  return h > 0 ? `${p(h)}:${p(m)}:${p(ss)}` : `${p(m)}:${p(ss)}`;
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, rad: number): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, rad);
}

/** A small bell (filled), centered at x, y, about 2.2 × size tall. */
function bell(ctx: CanvasRenderingContext2D, x: number, y: number, size: number): void {
  const k = size;
  ctx.beginPath();
  ctx.moveTo(x - k, y + 0.6 * k);
  ctx.quadraticCurveTo(x - k * 0.75, y + 0.3 * k, x - k * 0.75, y - 0.2 * k);
  ctx.quadraticCurveTo(x - k * 0.75, y - k, x, y - k);
  ctx.quadraticCurveTo(x + k * 0.75, y - k, x + k * 0.75, y - 0.2 * k);
  ctx.quadraticCurveTo(x + k * 0.75, y + 0.3 * k, x + k, y + 0.6 * k);
  ctx.closePath();
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x, y + 0.85 * k, 0.28 * k, 0, Math.PI * 2);
  ctx.fill();
}
