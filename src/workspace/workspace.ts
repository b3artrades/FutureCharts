/**
 * Multi-chart workspace: lays out chart slots in a split tree, tracks the
 * active chart, handles divider dragging, and applies the sync settings.
 *
 * Each slot owns one Chart and its own symbol + timeframe. Slot state is kept
 * when the layout shrinks, so going from 4 charts to 1 and back restores them.
 */
import { Chart } from "../chart/chart";
import { DEFAULT_CHART_TYPE, chartTypeSettings, findChartType, seriesFor, styleFor, type ChartTypeDef } from "../chart/chartTypes";
import type { Inputs, SavedIndicator } from "../indicators/types";
import type { DataFeed } from "../data/feed";
import { SeriesHub } from "../data/seriesHub";
import { history, type Target } from "../history";
import { findSymbol, findTimeframe } from "../data/symbols";
import type { SymbolSpec, Timeframe } from "../data/types";
import type { ChartTemplate } from "./templates";
import { defaultChartSettings, type ChartSettings } from "../chart/chartSettings";
import { parseDerivedKey } from "../data/seriesHub";
import { newUid } from "../indicators/engine";
import { DEFAULT_LAYOUT, applySizes, countLeaves, getSizes, isKnownLayout, parseLayout, type LayoutNode } from "./layouts";

export interface SlotState {
  symbol: string;
  tf: string;
  /** Indicators on this chart; undefined = a new chart (gets Volume). */
  indicators?: SavedIndicator[];
  /** Height weight of the price pane relative to indicator panes. */
  mainWeight?: number;
  /** Chart type id (default candles) and the settings used per type. */
  type?: string;
  typeSettings?: Record<string, Inputs>;
  /** Last chart type that uses the interval, to return to when a timeframe is picked on a renko / tick chart. */
  lastTimeType?: string;
  /** Link group (index into LINK_GROUPS, 0 = not linked): charts in a group show the same symbol. */
  link?: number;
  /** Indicator list in the price pane legend collapsed. */
  legendCollapsed?: boolean;
  /** Display settings (right-click → Settings); unset = the saved defaults. */
  chartSettings?: ChartSettings;
}

/** Link groups by color, like Quantower / Sierra Chart. Index 0 = not linked. */
export const LINK_GROUPS: { name: string; color: string }[] = [
  { name: "Not linked", color: "" },
  { name: "Red", color: "#f23645" },
  { name: "Orange", color: "#ff9800" },
  { name: "Yellow", color: "#fdd835" },
  { name: "Green", color: "#4caf50" },
  { name: "Blue", color: "#2979ff" },
  { name: "Purple", color: "#ab47bc" },
];

const DEFAULT_INDICATORS: Partial<SavedIndicator>[] = [{ id: "volume" }];

export interface SyncSettings {
  symbol: boolean;
  interval: boolean;
  crosshair: boolean;
  time: boolean;
  dateRange: boolean;
}

export type SyncKey = keyof SyncSettings;

export interface WorkspaceState {
  layout: string;
  /** Saved divider positions per layout id. */
  sizes: Record<string, number[][]>;
  slots: SlotState[];
  active: number;
  sync: SyncSettings;
}

/**
 * Series key for regular trading hours only: time bars become "rth:@2m",
 * smoothed candles are built on them ("ha:@rth:@2m"). Trade-built bars and
 * daily+ charts keep the full session.
 */
function rthKey(key: string, kind: string, tf: Timeframe): string {
  if (kind === "built" || tf.nonTime || tf.seconds >= 86400) return key;
  if (findTimeframe(key)) return `rth:@${key}`;
  const d = parseDerivedKey(key);
  if (!d || !d.tf || !findTimeframe(d.tf)) return key;
  return key.slice(0, key.length - d.tf.length) + `rth:@${d.tf}`;
}

export const DEFAULT_SYNC: SyncSettings = { symbol: false, interval: false, crosshair: true, time: false, dateRange: false };

const MIN_PANE_PX = 120;

interface Slot {
  el: HTMLDivElement;
  linkChip: HTMLButtonElement;
  chart: Chart;
  state: SlotState;
  unsubFeed: (() => void) | null;
  loadSeq: number;
  /** Indicators as last saved, the "before" state for undo. */
  lastInd: string;
  indTarget: Target;
  typeTarget: Target;
}

let slotCounter = 0;

export interface WorkspaceEvents {
  /** Active chart changed, or its symbol / timeframe changed. */
  onActiveChange(): void;
  /** Something worth saving changed. */
  onPersist(): void;
  /** The gear button of an indicator on `chart` was pressed. */
  onIndicatorSettings(chart: Chart, uid: string): void;
  /** Indicators on a chart were added, removed or changed. */
  onIndicatorsChanged?(chart: Chart): void;
  /** Right-click on a chart (it is already the active chart). */
  onContextMenu?(chart: Chart, x: number, y: number): void;
  /** A plain click in a chart (window coordinates): click effects. */
  onChartClick?(clientX: number, clientY: number): void;
  /** A price alert line was dragged to a new price. */
  onAlertMove?(id: string, price: number): void;
  /** A price alert line was clicked. */
  onAlertClick?(id: string): void;
}

export class Workspace {
  private layoutId: string;
  private tree: LayoutNode;
  private sizes: Record<string, number[][]>;
  private slotStates: SlotState[];
  private slots: Slot[] = [];
  private active: number;
  private sync: SyncSettings;
  private tz: string;
  private hub: SeriesHub;
  /** Slot index shown alone (Alt+Enter), or -1. */
  private maxIndex = -1;
  private linkMenu: HTMLDivElement | null = null;
  /** Layout editing: indicator changes don't go to the undo history one by one (the edit is one step). */
  private quietHistory = false;

  constructor(
    private readonly root: HTMLElement,
    private feed: DataFeed,
    saved: WorkspaceState,
    tz: string,
    private readonly events: WorkspaceEvents,
  ) {
    this.hub = new SeriesHub(feed);
    this.layoutId = isKnownLayout(saved.layout) ? saved.layout : DEFAULT_LAYOUT;
    this.sizes = { ...saved.sizes };
    this.slotStates = saved.slots.filter((s) => findSymbol(s.symbol) && findTimeframe(s.tf)).map((s) => ({ ...s }));
    if (!this.slotStates.length) this.slotStates = [{ symbol: "MNQ", tf: "2m" }];
    this.sync = { ...DEFAULT_SYNC, ...saved.sync };
    this.tz = tz;
    this.tree = parseLayout(this.layoutId);
    applySizes(this.tree, this.sizes[this.layoutId]);
    this.active =Math.min(Math.max(0, saved.active | 0), countLeaves(this.tree) - 1);
    this.build();
  }

  // ------------------------------------------------------------------ public

  get layout(): string {
    return this.layoutId;
  }

  get syncSettings(): SyncSettings {
    return { ...this.sync };
  }

  get activeSpec(): SymbolSpec {
    return findSymbol(this.slots[this.active].state.symbol)!;
  }

  get activeTimeframe(): Timeframe {
    return findTimeframe(this.slots[this.active].state.tf)!;
  }

  /** Chart type of the active chart and its settings. */
  get activeChartType(): { def: ChartTypeDef; settings: Inputs; label: string } {
    const st = this.slots[this.active].state;
    const def = findChartType(st.type);
    const settings = chartTypeSettings(def, st.typeSettings?.[def.id]);
    const { tf } = seriesFor(def, settings, st.tf);
    return { def, settings, label: def.key ? tf.label : def.name };
  }

  setChartType(id: string): void {
    const slot = this.slots[this.active];
    const def = findChartType(id);
    if (def.id !== findChartType(slot.state.type).id) history.record(slot.typeTarget, `Change chart type to ${def.name}`);
    slot.state.type = def.id;
    if (def.usesInterval && def.kind !== "built") slot.state.lastTimeType = def.id;
    void this.loadSlot(slot);
    this.events.onActiveChange();
    this.events.onPersist();
  }

  /** The data source charts load from. */
  get dataFeed(): DataFeed {
    return this.feed;
  }

  /**
   * Switches every chart to another data source (sample data, a replay). Charts
   * on a symbol the feed doesn't have move to its first symbol.
   */
  /** Live series shared by the charts (alerts read from it too). */
  get seriesHub(): SeriesHub {
    return this.hub;
  }

  setFeed(feed: DataFeed): void {
    this.feed = feed;
    this.hub = new SeriesHub(feed);
    for (const slot of this.slots) {
      if (feed.symbols && !feed.symbols.includes(slot.state.symbol)) slot.state.symbol = feed.symbols[0];
      slot.chart.resetCaches();
      void this.loadSlot(slot);
    }
    this.events.onActiveChange();
  }

  /** Changes the active chart type's settings (applied live from the settings dialog). */
  setChartTypeSettings(settings: Inputs): void {
    const slot = this.slots[this.active];
    const def = findChartType(slot.state.type);
    const tfId = slot.state.tf;
    const oldKey = seriesFor(def, chartTypeSettings(def, slot.state.typeSettings?.[def.id]), tfId).key;
    history.record(slot.typeTarget, `Change ${def.name} settings`, { coalesce: true });
    (slot.state.typeSettings ??= {})[def.id] = { ...settings };
    const merged = chartTypeSettings(def, settings);
    if (seriesFor(def, merged, tfId).key === oldKey) slot.chart.setStyle(styleFor(def, merged));
    else void this.loadSlot(slot);
    this.events.onActiveChange();
    this.events.onPersist();
  }

  serialize(): WorkspaceState {
    this.sizes[this.layoutId] = getSizes(this.tree);
    return {
      layout: this.layoutId,
      sizes: this.sizes,
      slots: this.slotStates.map((s) => ({ ...s })),
      active: this.active,
      sync: { ...this.sync },
    };
  }

  setSymbol(symbol: string): void {
    if (this.feed.symbols && !this.feed.symbols.includes(symbol)) {
      alert(`This data source has ${this.feed.symbols.join(", ")} only.`);
      return;
    }
    const act = this.slots[this.active];
    const link = act.state.link ?? 0;
    const targets = this.sync.symbol ? this.slots : link ? this.slots.filter((s) => (s.state.link ?? 0) === link) : [act];
    for (const slot of targets) {
      slot.state.symbol = symbol;
      void this.loadSlot(slot);
    }
    this.events.onActiveChange();
    this.events.onPersist();
  }

  setTimeframe(tfId: string): void {
    for (const slot of this.sync.interval ? this.slots : [this.slots[this.active]]) {
      slot.state.tf = tfId;
      // Renko, tick, range... ignore the interval: picking one goes back to a time-based chart (like TradingView).
      if (!findChartType(slot.state.type).usesInterval) slot.state.type = slot.state.lastTimeType ?? DEFAULT_CHART_TYPE;
      void this.loadSlot(slot);
    }
    this.events.onActiveChange();
    this.events.onPersist();
  }

  setLayout(id: string): void {
    if (!isKnownLayout(id) || id === this.layoutId) return;
    this.sizes[this.layoutId] = getSizes(this.tree);
    this.layoutId = id;
    this.tree = parseLayout(id);
    applySizes(this.tree, this.sizes[id]);
    this.active = Math.min(this.active, countLeaves(this.tree) - 1);
    this.build();
    this.events.onActiveChange();
    this.events.onPersist();
  }

  setSync(key: SyncKey, on: boolean): void {
    this.sync[key] = on;
    // Time and date range are alternatives: date range already includes time.
    if (on && key === "dateRange") this.sync.time = false;
    if (on && key === "time") this.sync.dateRange = false;
    if (!this.sync.crosshair) for (const s of this.slots) s.chart.setExternalCrosshair(null);
    this.events.onPersist();
  }

  setTimeZone(tz: string): void {
    this.tz = tz;
    for (const s of this.slots) s.chart.setTimeZone(tz);
  }

  /** The active chart as a template (indicators, chart type and its settings). */
  templateOfActive(name: string): Omit<ChartTemplate, "id"> {
    const slot = this.slots[this.active];
    const ind = slot.chart.serializeIndicators();
    return { name, indicators: ind.indicators, mainWeight: ind.mainWeight, type: slot.state.type, typeSettings: slot.state.typeSettings };
  }

  /** Applies a template to the active chart (undoable): its indicators replace the chart's, and its chart type is used. */
  applyTemplate(t: ChartTemplate): void {
    const slot = this.slots[this.active];
    // One undo step for both the indicators and the chart type.
    const both: Target = {
      key: `${slot.indTarget.key}+type`,
      capture: () => JSON.stringify({ ind: slot.indTarget.capture(), type: slot.typeTarget.capture() }),
      restore: (state) => {
        const v = JSON.parse(state) as { ind: string; type: string };
        slot.indTarget.restore(v.ind);
        slot.typeTarget.restore(v.type);
      },
    };
    history.record(both, `Apply template ${t.name}`);
    const fresh = t.indicators.map((x) => ({ ...JSON.parse(JSON.stringify(x)), uid: newUid() }));
    slot.chart.loadIndicators(fresh, t.mainWeight);
    slot.lastInd = JSON.stringify(slot.chart.serializeIndicators());
    slot.chart.callbacks.onIndicatorsChange?.();
    if (t.type) {
      slot.state.type = t.type;
      slot.state.typeSettings = { ...(slot.state.typeSettings ?? {}), ...(t.typeSettings ?? {}) };
      const def = findChartType(t.type);
      if (def.usesInterval && def.kind !== "built") slot.state.lastTimeType = def.id;
      void this.loadSlot(slot);
    }
    this.events.onActiveChange();
    this.events.onPersist();
  }

  /** Display settings of chart `i` (default: the active one). */
  chartSettingsOf(i = this.active): ChartSettings {
    return { ...(this.slots[i]?.state.chartSettings ?? defaultChartSettings()) };
  }

  /** Changes a chart's display settings; `all` applies them to every chart in the layout. */
  setChartSettings(s: ChartSettings, all = false, i = this.active): void {
    for (const slot of all ? this.slots : [this.slots[i]]) {
      if (!slot) continue;
      const before = slot.state.chartSettings ?? defaultChartSettings();
      slot.state.chartSettings = { ...s };
      slot.chart.setChartSettings(s);
      if (before.session !== s.session) void this.loadSlot(slot);
    }
    this.events.onPersist();
  }

  /** Puts chart `i` (default: the active one) in a link group; it takes the group's symbol. */
  setLink(group: number, i = this.active): void {
    const slot = this.slots[i];
    if (!slot) return;
    group = Math.max(0, Math.min(LINK_GROUPS.length - 1, group | 0));
    slot.state.link = group || undefined;
    if (group) {
      const other = this.slots.find((s) => s !== slot && (s.state.link ?? 0) === group);
      if (other && other.state.symbol !== slot.state.symbol) {
        slot.state.symbol = other.state.symbol;
        void this.loadSlot(slot);
      }
    }
    this.updateLinkChips();
    this.events.onActiveChange();
    this.events.onPersist();
  }

  get activeLink(): number {
    return this.slots[this.active]?.state.link ?? 0;
  }

  /** Shows the active chart alone, or brings the layout back (Alt+Enter). */
  toggleMaximize(): void {
    this.maxIndex = this.maxIndex >= 0 || this.slots.length < 2 ? -1 : this.active;
    this.applyMaximize();
  }

  get maximized(): boolean {
    return this.maxIndex >= 0;
  }

  /** Makes the next / previous chart active (wraps around). */
  cycleActive(d: number): void {
    if (this.slots.length < 2) return;
    this.setActive((this.active + d + this.slots.length) % this.slots.length);
  }

  /** Chart roots with a title line each, for screenshots (all charts, or the active one). */
  snapshotTargets(all: boolean): { chart: Chart; title: string }[] {
    const list = all && this.maxIndex < 0 ? this.slots : [this.slots[this.active]];
    return list.map((s) => {
      const spec = findSymbol(s.state.symbol);
      const def = findChartType(s.state.type);
      const { tf } = seriesFor(def, chartTypeSettings(def, s.state.typeSettings?.[def.id]), s.state.tf);
      return { chart: s.chart, title: `${spec?.symbol ?? s.state.symbol} · ${tf.label}${spec ? ` · ${spec.exchange}` : ""}` };
    });
  }

  /** The element holding every chart (for whole-layout screenshots). */
  get rootElement(): HTMLElement {
    return this.root;
  }

  /** Loads another saved workspace (a layout tab) in place of the current one. */
  replaceState(saved: WorkspaceState): void {
    for (const slot of this.slots) this.destroySlot(slot);
    this.slots = [];
    this.maxIndex = -1;
    this.layoutId = isKnownLayout(saved.layout) ? saved.layout : DEFAULT_LAYOUT;
    this.sizes = { ...saved.sizes };
    this.slotStates = saved.slots.filter((s) => findSymbol(s.symbol) && findTimeframe(s.tf)).map((s) => ({ ...s }));
    if (!this.slotStates.length) this.slotStates = [{ symbol: "MNQ", tf: "2m" }];
    this.sync = { ...DEFAULT_SYNC, ...saved.sync };
    this.tree = parseLayout(this.layoutId);
    applySizes(this.tree, this.sizes[this.layoutId]);
    this.active = Math.min(Math.max(0, saved.active | 0), countLeaves(this.tree) - 1);
    this.build();
    this.events.onActiveChange();
  }

  // ---------------------------------------------------------- layout editing

  /** While on, indicator changes skip the undo history (layout editing keeps its own). */
  setQuietHistory(on: boolean): void {
    this.quietHistory = on;
  }

  /** The chart cells, in slot order. */
  get slotElements(): HTMLElement[] {
    return this.slots.map((s) => s.el);
  }

  /** What layout editing shows on a chart's card. */
  slotInfo(i: number): { title: string; type: string; link: string; indicators: ReturnType<Chart["indicatorTitles"]> } | null {
    const s = this.slots[i];
    if (!s) return null;
    const spec = findSymbol(s.state.symbol);
    const def = findChartType(s.state.type);
    const { tf } = seriesFor(def, chartTypeSettings(def, s.state.typeSettings?.[def.id]), s.state.tf);
    return { title: `${spec?.symbol ?? s.state.symbol} · ${tf.label}`, type: def.name, link: LINK_GROUPS[s.state.link ?? 0]?.color ?? "", indicators: s.chart.indicatorTitles() };
  }

  /** Swaps two charts' places (each keeps its symbol, timeframe, indicators and settings). */
  swapCharts(i: number, j: number): void {
    if (i === j || !this.slots[i] || !this.slots[j]) return;
    [this.slots[i], this.slots[j]] = [this.slots[j], this.slots[i]];
    [this.slotStates[i], this.slotStates[j]] = [this.slotStates[j], this.slotStates[i]];
    if (this.active === i) this.active = j;
    else if (this.active === j) this.active = i;
    this.build();
    this.events.onActiveChange();
    this.events.onPersist();
  }

  /** Makes chart `j` a copy of chart `i` (symbol, timeframe, chart type, indicators, settings). */
  copyChart(i: number, j: number): void {
    const src = this.slots[i];
    if (i === j || !src || !this.slots[j]) return;
    const ind = src.chart.serializeIndicators();
    const state: SlotState = JSON.parse(JSON.stringify({ ...src.state, indicators: ind.indicators, mainWeight: ind.mainWeight, link: this.slotStates[j].link }));
    state.indicators = state.indicators!.map((x) => ({ ...x, uid: newUid() }));
    this.destroySlot(this.slots[j]);
    this.slotStates[j] = state;
    this.slots[j] = this.createSlot(j);
    this.build();
    this.events.onActiveChange();
    this.events.onPersist();
  }

  /** Copies (or moves) an indicator from chart `i` to chart `j`, before `before` there (default: at the end). */
  transferIndicator(i: number, uid: string, j: number, move: boolean, before?: string | null, skipSame = false): void {
    const from = this.slots[i]?.chart;
    const to = this.slots[j]?.chart;
    const saved = from?.serializeIndicators().indicators.find((x) => x.uid === uid);
    if (!from || !to || !saved) return;
    // Bulk copies leave out what the chart already has with the same settings (its Volume, say).
    if (skipSame && i !== j && to.serializeIndicators().indicators.some((x) => x.id === saved.id && JSON.stringify(x.inputs) === JSON.stringify(saved.inputs))) return;
    if (i === j) {
      if (move) this.reorderIndicator(i, uid, before ?? null);
      else {
        const nu = to.addIndicator(saved.id, { inputs: saved.inputs, styles: saved.styles, visible: saved.visible, paneWeight: saved.paneWeight });
        if (nu) this.reorderIndicator(j, nu, before ?? null);
      }
      return;
    }
    // The settings, styles, visibility and pane size go with it (a new id, not the user's defaults).
    const nu = to.addIndicator(saved.id, { inputs: JSON.parse(JSON.stringify(saved.inputs)), styles: JSON.parse(JSON.stringify(saved.styles)), visible: saved.visible, paneWeight: saved.paneWeight });
    if (nu && before) this.reorderIndicator(j, nu, before);
    if (move && nu) from.removeIndicator(uid);
  }

  /** Moves an indicator before another on the same chart (null: to the end). */
  reorderIndicator(i: number, uid: string, before: string | null): void {
    const chart = this.slots[i]?.chart;
    if (!chart || uid === before) return;
    const order = chart.indicatorTitles().map((x) => x.uid).filter((u) => u !== uid);
    const at = before ? order.indexOf(before) : -1;
    order.splice(at < 0 ? order.length : at, 0, uid);
    chart.reorderIndicators(order);
  }

  removeIndicatorAt(i: number, uid: string): void {
    this.slots[i]?.chart.removeIndicator(uid);
  }

  setIndicatorVisibleAt(i: number, uid: string, visible: boolean): void {
    this.slots[i]?.chart.setIndicatorVisible(uid, visible);
  }

  /** Every chart in the layout the same size. */
  equalizeSizes(): void {
    const walk = (n: LayoutNode) => {
      if (n.kind !== "split") return;
      n.sizes = n.sizes.map(() => 1 / n.sizes.length);
      n.children.forEach(walk);
    };
    walk(this.tree);
    this.build();
    this.events.onPersist();
  }

  /** Re-applies chart-type colors and redraws every chart after the theme changed. */
  refreshTheme(): void {
    for (const slot of this.slots) {
      const def = findChartType(slot.state.type);
      slot.chart.setStyle(styleFor(def, chartTypeSettings(def, slot.state.typeSettings?.[def.id])));
      slot.chart.refreshTheme();
    }
  }

  /** Adds an indicator to the active chart. */
  addIndicator(id: string): void {
    this.slots[this.active]?.chart.addIndicator(id);
  }

  /** Every chart in the current layout. */
  get charts(): Chart[] {
    return this.slots.map((s) => s.chart);
  }

  get activeChart(): Chart {
    return this.slots[this.active].chart;
  }

  setActive(i: number): void {
    if (i === this.active || i < 0 || i >= this.slots.length) return;
    this.active = i;
    if (this.maxIndex >= 0) {
      this.maxIndex = i;
      this.applyMaximize();
    }
    this.updateActiveClass();
    this.events.onActiveChange();
    this.events.onPersist();
  }

  // ---------------------------------------------------------------- building

  /** (Re)builds the DOM for the current layout, reusing existing chart slots. */
  private build(): void {
    const count = countLeaves(this.tree);
    // Grow: reuse remembered slot state, else copy the active chart.
    while (this.slotStates.length < count) {
      const src = this.slotStates[this.active] ?? this.slotStates[0];
      this.slotStates.push(JSON.parse(JSON.stringify(src)) as SlotState);
    }
    while (this.slots.length < count) this.slots.push(this.createSlot(this.slots.length));
    while (this.slots.length > count) this.destroySlot(this.slots.pop()!);

    this.root.innerHTML = "";
    let next = 0;
    const make = (node: LayoutNode): HTMLElement => {
      if (node.kind === "leaf") return this.slots[next++].el;
      const box = document.createElement("div");
      box.className = `split split-${node.dir}`;
      node.children.forEach((child, i) => {
        if (i > 0) box.append(this.makeDivider(node, i - 1, box));
        const el = make(child);
        el.style.flex = `${node.sizes[i]} 1 0px`;
        box.append(el);
      });
      return box;
    };
    const top = make(this.tree);
    top.style.flex = "1 1 0px";
    this.root.append(top);
    this.root.classList.toggle("multi", count > 1);
    this.maxIndex = -1;
    this.applyMaximize();
    this.updateActiveClass();
    this.updateLinkChips();
  }

  private applyMaximize(): void {
    const on = this.maxIndex >= 0 && this.maxIndex < this.slots.length;
    this.root.classList.toggle("max", on);
    for (const el of this.root.querySelectorAll(".max-path")) el.classList.remove("max-path");
    this.slots.forEach((s, i) => s.el.classList.toggle("max-slot", on && i === this.maxIndex));
    if (!on) return;
    for (let el: HTMLElement | null = this.slots[this.maxIndex].el; el && el !== this.root; el = el.parentElement) el.classList.add("max-path");
  }

  private updateLinkChips(): void {
    for (const s of this.slots) {
      const g = LINK_GROUPS[s.state.link ?? 0] ?? LINK_GROUPS[0];
      s.linkChip.style.setProperty("--link", g.color || "transparent");
      s.linkChip.classList.toggle("on", !!g.color);
      s.linkChip.title = g.color ? `Linked: ${g.name} (charts with the same color show the same symbol). Click to change.` : "Link this chart to others by color: charts with the same color show the same symbol";
    }
  }

  private openLinkMenu(slot: Slot): void {
    this.linkMenu?.remove();
    const m = document.createElement("div");
    m.className = "link-menu";
    const cur = slot.state.link ?? 0;
    LINK_GROUPS.forEach((g, i) => {
      const b = document.createElement("button");
      b.className = `link-item${i === cur ? " active" : ""}`;
      b.innerHTML = `<span class="link-dot" style="--link:${g.color || "transparent"}"></span>${g.name}`;
      b.addEventListener("click", () => {
        m.remove();
        this.linkMenu = null;
        this.setLink(i, this.slots.indexOf(slot));
      });
      m.append(b);
    });
    const r = slot.linkChip.getBoundingClientRect();
    m.style.left = `${Math.max(4, r.right - 150)}px`;
    m.style.top = `${r.bottom + 4}px`;
    document.body.append(m);
    this.linkMenu = m;
    const close = (e: PointerEvent) => {
      if (m.contains(e.target as Node)) return;
      m.remove();
      if (this.linkMenu === m) this.linkMenu = null;
      window.removeEventListener("pointerdown", close, true);
    };
    setTimeout(() => window.addEventListener("pointerdown", close, true), 0);
  }

  private createSlot(index: number): Slot {
    const el = document.createElement("div");
    el.className = "slot";
    const chart = new Chart(el, (symbol, key) => this.hub.get(symbol, key));
    chart.setTimeZone(this.tz);
    const id = ++slotCounter;
    const linkChip = document.createElement("button");
    linkChip.className = "slot-link";
    chart.element.append(linkChip);
    const slot: Slot = {
      el,
      linkChip,
      chart,
      state: this.slotStates[index],
      unsubFeed: null,
      loadSeq: 0,
      lastInd: "",
      indTarget: {
        key: `ind:${id}`,
        capture: () => JSON.stringify(chart.serializeIndicators()),
        restore: (state) => {
          const s = JSON.parse(state) as ReturnType<Chart["serializeIndicators"]>;
          chart.loadIndicators(s.indicators, s.mainWeight);
          chart.callbacks.onIndicatorsChange?.();
        },
      },
      typeTarget: {
        key: `type:${id}`,
        capture: () => JSON.stringify({ type: slot.state.type ?? null, typeSettings: slot.state.typeSettings ?? null, lastTimeType: slot.state.lastTimeType ?? null }),
        restore: (state) => {
          const v = JSON.parse(state) as { type: string | null; typeSettings: SlotState["typeSettings"] | null; lastTimeType: string | null };
          slot.state.type = v.type ?? undefined;
          slot.state.typeSettings = v.typeSettings ?? undefined;
          slot.state.lastTimeType = v.lastTimeType ?? undefined;
          if (!this.slots.includes(slot)) return;
          void this.loadSlot(slot);
          this.events.onActiveChange();
          this.events.onPersist();
        },
      },
    };
    chart.loadIndicators(slot.state.indicators ?? DEFAULT_INDICATORS, slot.state.mainWeight);
    slot.lastInd = slot.indTarget.capture();
    chart.callbacks = {
      onPlainClick: (x, y) => this.events.onChartClick?.(x, y),
      onAlertMove: (id, price) => this.events.onAlertMove?.(id, price),
      onAlertClick: (id) => this.events.onAlertClick?.(id),
      onIndicatorsChange: () => {
        const s = chart.serializeIndicators();
        // Undo history: compare with the last saved state.
        const now = JSON.stringify(s);
        if (now !== slot.lastInd && !this.quietHistory) {
          const before = (JSON.parse(slot.lastInd || "{}").indicators ?? []) as unknown[];
          const label = s.indicators.length > before.length ? "Add indicator" : s.indicators.length < before.length ? "Remove indicator" : "Change indicator";
          history.record(slot.indTarget, label, { state: slot.lastInd, coalesce: label === "Change indicator" });
          slot.lastInd = now;
        }
        slot.state.indicators = s.indicators;
        slot.state.mainWeight = s.mainWeight;
        this.events.onIndicatorsChanged?.(chart);
        this.events.onPersist();
      },
      onIndicatorSettings: (uid) => this.events.onIndicatorSettings(chart, uid),
      onLegendCollapsed: (v) => {
        slot.state.legendCollapsed = v || undefined;
        this.events.onPersist();
      },
    };
    chart.setLegendCollapsed(!!slot.state.legendCollapsed);
    chart.setChartSettings(slot.state.chartSettings ?? defaultChartSettings());
    el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      if (!this.slots.includes(slot)) return;
      this.events.onContextMenu?.(chart, e.clientX, e.clientY);
    });
    if (!slot.state.indicators) slot.state.indicators = chart.serializeIndicators().indicators;

    linkChip.addEventListener("pointerdown", (e) => e.stopPropagation());
    linkChip.addEventListener("click", () => this.openLinkMenu(slot));

    // Clicking anywhere in a chart makes it active (capture runs before the chart's own handlers).
    el.addEventListener("pointerdown", () => this.setActive(this.slots.indexOf(slot)), true);

    chart.onCrosshair((c) => {
      if (!this.sync.crosshair) return;
      for (const other of this.slots) if (other !== slot) other.chart.setExternalCrosshair(c);
    });
    chart.onViewport((v) => {
      // Scrolled to the start: older history, where the feed has more (live data).
      const tf = findTimeframe(slot.state.tf);
      if (this.feed.loadOlder && tf && v.leftTime <= chart.barTimeFromStart(10)) void this.feed.loadOlder(slot.state.symbol, tf);
      if (!this.sync.time && !this.sync.dateRange) return;
      for (const other of this.slots) {
        if (other === slot) continue;
        if (this.sync.dateRange) other.chart.alignRange(v);
        else other.chart.alignRightTime(v);
      }
    });

    void this.loadSlot(slot);
    return slot;
  }

  private destroySlot(slot: Slot): void {
    slot.unsubFeed?.();
    slot.chart.destroy();
    slot.el.remove();
  }

  private async loadSlot(slot: Slot): Promise<void> {
    const seq = ++slot.loadSeq;
    const spec = findSymbol(slot.state.symbol)!;
    const def = findChartType(slot.state.type);
    const settings = chartTypeSettings(def, slot.state.typeSettings?.[def.id]);
    const { key: fullKey, tf } = seriesFor(def, settings, slot.state.tf);
    const key = (slot.state.chartSettings ?? defaultChartSettings()).session === "RTH" && spec.kind !== "crypto" ? rthKey(fullKey, def.kind, tf) : fullKey;
    // A note over the chart until the data is in (shown if it takes more than a moment).
    const what = `${spec.symbol} · ${tf.label}`;
    slot.chart.setLoading(`Loading ${what}…`, this.feed.isSample ? "" : `History from ${this.feed.name}`);
    // Let the UI paint before a first-time history build.
    await new Promise((r) => setTimeout(r, 0));
    let series;
    try {
      series = await this.hub.get(spec.symbol, key);
    } catch (e) {
      console.error(`Could not load ${spec.symbol} ${key}:`, e);
      if (seq === slot.loadSeq) slot.chart.setLoading(`Couldn't load ${what}`, e instanceof Error ? e.message : String(e), true);
      return;
    }
    let trades = null;
    let depth = null;
    try {
      trades = this.feed.getTrades ? await this.feed.getTrades(spec.symbol) : null;
      depth = this.feed.getDepth ? await this.feed.getDepth(spec.symbol) : null;
    } catch {
      trades = trades ?? null;
    }
    if (seq !== slot.loadSeq || !this.slots.includes(slot)) return;
    slot.chart.setLoading(null);
    slot.unsubFeed?.();
    slot.chart.setTrades(trades);
    slot.chart.setDepth(depth);
    slot.chart.setStyle(styleFor(def, settings));
    slot.chart.setData(series, spec, tf);
    slot.unsubFeed = this.hub.subscribe(spec.symbol, key, (u) => slot.chart.onDataUpdate(u));
    if (slot === this.slots[this.active]) this.events.onActiveChange();
  }

  private updateActiveClass(): void {
    this.slots.forEach((s, i) => {
      s.el.classList.toggle("active", i === this.active);
      s.chart.setActive(i === this.active || this.slots.length === 1);
    });
  }

  // ---------------------------------------------------------------- dividers

  /** Divider between child `k` and `k + 1` of a split; drag to resize, double-click to equalize. */
  private makeDivider(node: Extract<LayoutNode, { kind: "split" }>, k: number, box: HTMLElement): HTMLElement {
    const div = document.createElement("div");
    div.className = `divider divider-${node.dir}`;
    const horizontal = node.dir === "h";

    div.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      div.setPointerCapture(e.pointerId);
      div.classList.add("dragging");
      const rect = box.getBoundingClientRect();
      const dividers = node.children.length - 1;
      const total = (horizontal ? rect.width : rect.height) - dividers;
      const start = horizontal ? e.clientX : e.clientY;
      const a0 = node.sizes[k];
      const b0 = node.sizes[k + 1];
      const minFrac = Math.min((a0 + b0) / 2, MIN_PANE_PX / Math.max(1, total));
      const kids = Array.from(box.children).filter((c) => !c.classList.contains("divider")) as HTMLElement[];

      const move = (ev: PointerEvent) => {
        const delta = ((horizontal ? ev.clientX : ev.clientY) - start) / Math.max(1, total);
        const a = Math.min(Math.max(a0 + delta, minFrac), a0 + b0 - minFrac);
        node.sizes[k] = a;
        node.sizes[k + 1] = a0 + b0 - a;
        kids[k].style.flex = `${node.sizes[k]} 1 0px`;
        kids[k + 1].style.flex = `${node.sizes[k + 1]} 1 0px`;
      };
      const up = (ev: PointerEvent) => {
        div.releasePointerCapture(ev.pointerId);
        div.classList.remove("dragging");
        div.removeEventListener("pointermove", move);
        div.removeEventListener("pointerup", up);
        div.removeEventListener("pointercancel", up);
        this.events.onPersist();
      };
      div.addEventListener("pointermove", move);
      div.addEventListener("pointerup", up);
      div.addEventListener("pointercancel", up);
    });

    div.addEventListener("dblclick", () => {
      node.sizes = node.sizes.map(() => 1 / node.sizes.length);
      const kids = Array.from(box.children).filter((c) => !c.classList.contains("divider")) as HTMLElement[];
      kids.forEach((c, i) => (c.style.flex = `${node.sizes[i]} 1 0px`));
      this.events.onPersist();
    });
    return div;
  }
}
