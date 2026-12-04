import { clock } from "./clock";
import { scripts } from "./chartscript/scripts";
import { ChartscriptEditor } from "./ui/chartscriptEditor";
import { WhatsNew, currentVersion } from "./ui/whatsNew";
import { applyStarterOnFirstRun, starterTabs } from "./starter/starter";
import { McpConnection } from "./mcp/connection";
import { AiPanel } from "./ai/panel";
import { ConnectionBanner } from "./ui/connBanner";
import "./styles.css";
import "./fonts";
import { appearance, onAppearanceChange, setAppearance, THEME_PRESETS } from "./ui/themes";
import type { DataFeed } from "./data/feed";
import { SampleFeed } from "./data/sampleFeed";
import { BRIDGE_CHANNEL, FeedHost, RemoteFeed } from "./data/remoteFeed";
import { resetMemos } from "./indicators/incremental";
import { heatGLConfig, heatCost } from "./indicators/heatGL";
import { cvdWorkerConfig } from "./indicators/defs/cvdHeatmap";
import { debugState } from "./chart/debug";
import { ReplayFeed, parseDeepBook, parseReplayCache } from "./data/replayFeed";
import { OrderFlowPanel } from "./ui/orderFlowPanel";
import { DataSourceMenu, ReplayBar, inDesktopApp, loadSavedSource, openReplayFolder, rememberSource } from "./ui/dataSource";
import { INDICATORS } from "./indicators/registry";
import { DEFAULT_DISPLAY_TZ, setSessionProfile } from "./time";
import { LiveFeed, VENUES, setVenueTiming, categoryOf, fakeTransport, loadVenueSymbols, registerCachedProducts, symbolsIn, tauriTransport, venueLabel, type MarketCategory } from "./data/liveFeed";
import { ChartTypeMenu } from "./ui/chartTypeMenu";
import { DrawStyleBar } from "./ui/drawStyleBar";
import { DrawToolbar } from "./ui/drawToolbar";
import { defaultProps, drawingUi } from "./drawings/layer";
import { TOOLS, findTool } from "./drawings/registry";
import { drawingStore } from "./drawings/store";
import { drawingState } from "./drawings/state";
import { history } from "./history";
import { IndicatorsDialog } from "./ui/indicatorsDialog";
import { CHART_TYPES, chartTypeSettings, findChartType } from "./chart/chartTypes";
import { LayoutPicker } from "./ui/layoutPicker";
import { SettingsDialog } from "./ui/settingsDialog";
import { StatusBar } from "./ui/statusbar";
import { Toolbar } from "./ui/toolbar";
import { DEFAULT_LAYOUT, LAYOUT_GROUPS, layoutName } from "./workspace/layouts";
import { DEFAULT_SYNC, LINK_GROUPS, Workspace, type SyncKey, type WorkspaceState } from "./workspace/workspace";
import { SYMBOLS, TIMEFRAMES } from "./data/symbols";
import { keymap, type Action } from "./ui/keymap";
import { CommandPalette, type Command } from "./ui/palette";
import { AppSettings } from "./ui/appSettings";
import { installMenuFit } from "./ui/fitMenus";
import { initLoadingImage } from "./ui/loadingImage";
import { copyShot, saveShot } from "./ui/screenshot";
import { exportSettings, importSettings } from "./ui/backup";
import { LayoutTabs, newTabId, type TabState } from "./ui/layoutTabs";
import { PopoutClient, PopoutManager, popoutTabId } from "./ui/popout";
import { toast } from "./ui/toast";
import { ChartPanel } from "./ui/chartPanel";
import { ChartSettingsDialog } from "./ui/chartSettingsDialog";
import { TemplatesMenu } from "./ui/templatesMenu";
import { LayoutEditor } from "./ui/layoutEditor";
import { Ambient } from "./ui/ambient";
import { crossfade } from "./ui/motion";
import { setChartBackdrop } from "./chart/chart";
import { chartTemplates } from "./workspace/templates";
import { installDropdowns } from "./ui/dropdown";
import { dataSetting, hasDataKey, loadDataKeys, onDataKeysChange, renderDataKeys } from "./ui/dataKeys";
import { ALERT_DRAWINGS, AlertEngine, autoName, fmtNum } from "./alerts/engine";
import { AlertDialog } from "./alerts/dialog";
import { AlertPanel, deletedToast } from "./alerts/panel";
import { blankRule, priceLine, type AlertRule, type Leaf } from "./alerts/model";
import { playSound, unlockAudio } from "./alerts/sounds";
import type { AlertLine, AlertMark } from "./chart/chart";

// App-drawn dropdown lists for every <select> (WebView2's native popup has bugs).
installDropdowns();

interface AppState {
  tz: string;
  tabs: TabState[];
  activeTab: string;
}

const STORAGE_KEY = "b3ar-charts:v1";
const LEGACY_KEY = "b3ar-charts:v0";

const blankWorkspace = (symbol = "MNQ", tf = "2m"): WorkspaceState => ({ layout: DEFAULT_LAYOUT, sizes: {}, slots: [{ symbol, tf }], active: 0, sync: { ...DEFAULT_SYNC } });

function defaultState(): AppState {
  const id = newTabId();
  return { tz: DEFAULT_DISPLAY_TZ, tabs: [{ id, name: "Layout 1", workspace: blankWorkspace() }], activeTab: id };
}

function loadState(): AppState {
  const state = defaultState();
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const saved = JSON.parse(raw) as Partial<AppState> & { workspace?: WorkspaceState };
      if (typeof saved.tz === "string") state.tz = saved.tz;
      if (Array.isArray(saved.tabs) && saved.tabs.length) {
        state.tabs = saved.tabs.filter((t) => t && t.id && t.workspace).map((t) => ({ ...t, workspace: { ...blankWorkspace(), ...t.workspace } }));
        state.activeTab = state.tabs.some((t) => t.id === saved.activeTab) ? String(saved.activeTab) : state.tabs[0].id;
      } else if (saved.workspace) {
        // Before layout tabs (v1.5 and earlier): one workspace becomes the first tab.
        state.tabs[0].workspace = { ...state.tabs[0].workspace, ...saved.workspace };
      }
      if (!state.tabs.length) return defaultState();
      return state;
    }
    // Carry over the single-chart settings from v0.
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) {
      const v0 = JSON.parse(legacy) as { symbol?: string; tf?: string; tz?: string };
      if (v0.tz) state.tz = v0.tz;
      if (v0.symbol && v0.tf) state.tabs[0].workspace.slots = [{ symbol: v0.symbol, tf: v0.tf }];
    }
  } catch {
    /* storage unavailable or corrupt: use defaults */
  }
  return state;
}

// ---------------------------------------------------------------- window role

/** Pop-outs and the main window talk over this channel (data, tab state). */
/** Set once the alert engine exists (called from code that can run before it does). */
const alertHooks = { visuals: () => {}, feedChanged: () => {} };

const bridge: BroadcastChannel | null = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(BRIDGE_CHANNEL) : null;
const popId = bridge ? await popoutTabId() : null;
const isPopout = !!popId;

// Live sources' product lists from last time: charts saved on any of their symbols restore.
registerCachedProducts();
// A new install opens with the example layouts.
if (!isPopout) applyStarterOnFirstRun();
const state = loadState();
let popTab: TabState | null = null;
let feed: DataFeed;
if (isPopout) {
  try {
    const joined = await PopoutClient.join(bridge!, popId!);
    if (!joined.state) throw new Error("This layout tab no longer exists in the main window.");
    popTab = joined.state;
    state.tz = joined.tz;
    feed = await RemoteFeed.connect(bridge!);
  } catch (e) {
    document.getElementById("chart-root")!.innerHTML = `<div class="popout-error">${e instanceof Error ? e.message : String(e)}<br>Close this window and pop the tab out again from the main window.</div>`;
    throw e;
  }
} else {
  // Tabs that were popped out reopen below; a browser can't reopen windows by itself.
  if (!inDesktopApp()) for (const t of state.tabs) t.popped = false;
  if (state.tabs.every((t) => t.popped)) state.tabs[0].popped = false;
  if (state.tabs.find((t) => t.id === state.activeTab)?.popped) state.activeTab = state.tabs.find((t) => !t.popped)!.id;
  feed = new SampleFeed();
}
document.documentElement.classList.toggle("is-popout", isPopout);
setSessionProfile(feed.session ?? "cme");
const feedHost = !isPopout && bridge ? new FeedHost(bridge, feed, (f) => f instanceof ReplayFeed) : null;

const ofPanel = new OrderFlowPanel();
const chartPanel = new ChartPanel({
  chart: () => workspace.activeChart,
  openSettings: (chart, uid) => openIndicatorSettings(chart, uid),
});
document.getElementById("workarea")!.append(chartPanel.root, ofPanel.root);
const templatesMenu = new TemplatesMenu({
  save: (name) => chartTemplates.add(workspace.templateOfActive(name)),
  apply: (t) => {
    workspace.applyTemplate(t);
    toast(`Template "${t.name}" applied`);
  },
  editLayout: () => layoutEditor?.enter(),
});

function openIndicatorSettings(chart: import("./chart/chart").Chart, uid: string): void {
  const inst = chart.getIndicator(uid);
  if (inst) settingsDialog.open(inst, (inputs, styles) => chart.updateIndicator(uid, inputs, styles));
}

const activeTab = (): TabState => state.tabs.find((t) => t.id === state.activeTab) ?? state.tabs[0];

// ---------------------------------------------------------------- saving

let saveTimer: ReturnType<typeof setTimeout> | null = null;
/** Set while importing settings: nothing may overwrite the imported state. */
let frozen = false;

function saveNow(): void {
  if (frozen) return;
  if (isPopout) {
    popClient?.sendState();
    return;
  }
  activeTab().workspace = workspace.serialize();
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch {
    /* ignore */
  }
}

function persist(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}
window.addEventListener("beforeunload", saveNow);

// ---------------------------------------------------------------- toolbar

const layoutPicker = new LayoutPicker({
  onEdit: () => layoutEditor?.enter(),
  onLayout: (id) => workspace.setLayout(id),
  onSync: (key, on) => {
    workspace.setSync(key, on);
    refreshToolbar();
  },
});

const indicatorsDialog = new IndicatorsDialog(
  (id) => workspace.addIndicator(id),
  (scriptId) => void chartscriptEditor?.open(scriptId),
);
const settingsDialog = new SettingsDialog();
const indicatorsBtn = document.createElement("button");
indicatorsBtn.className = "tb-indicators";
indicatorsBtn.title = "Indicators (/)";
indicatorsBtn.innerHTML = `<span class="fx">ƒx</span>Indicators`;
indicatorsBtn.addEventListener("click", () => indicatorsDialog.open());

const chartTypeMenu = new ChartTypeMenu({
  onPick: (id) => workspace.setChartType(id),
  onSettings: (id) => {
    if (workspace.activeChartType.def.id !== id) workspace.setChartType(id);
    const { def, settings } = workspace.activeChartType;
    settingsDialog.openInputs(def.name, def.settings, settings, (v) => workspace.setChartTypeSettings(chartTypeSettings(findChartType(def.id), v)));
  },
});

const icon = (d: string, size = 20) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;
const iconBtn = (d: string, title: string, onClick: () => void) => {
  const b = document.createElement("button");
  b.className = "tb-icon";
  b.title = title;
  b.innerHTML = icon(d);
  b.addEventListener("click", onClick);
  return b;
};

// Back / Forward: undo and redo the last change (drawings, indicators, chart type).
const undoBtn = iconBtn("M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11", "", () => history.undo());
const redoBtn = iconBtn("M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 0 0 0 11H13", "", () => history.redo());
const historyGroup = document.createElement("div");
historyGroup.className = "tb-history";
historyGroup.append(undoBtn, redoBtn);
const keyHint = (id: string) => {
  const k = keymap.keys(id)[0];
  return k ? ` (${k})` : "";
};
function refreshHistory(): void {
  undoBtn.disabled = !history.canUndo;
  redoBtn.disabled = !history.canRedo;
  undoBtn.title = history.canUndo ? `Undo ${history.undoLabel}${keyHint("undo")}` : "Nothing to undo";
  redoBtn.title = history.canRedo ? `Redo ${history.redoLabel}${keyHint("redo")}` : "Nothing to redo";
}
history.onChange(refreshHistory);
refreshHistory();

// Maximize, screenshot, settings.
const maxBtn = iconBtn("M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5", "", () => keymap.run("maximize"));
const shotBtn = iconBtn("M4 8h3l2-3h6l2 3h3v11H4zM12 17a4 4 0 1 0 0-8 4 4 0 0 0 0 8z", "", () => keymap.run("shot-chart"));
const shotMenuBtn = document.createElement("button");
shotMenuBtn.className = "tb-icon tb-caret";
shotMenuBtn.title = "More screenshot options";
shotMenuBtn.textContent = "▾";
const shotGroup = document.createElement("div");
shotGroup.className = "tb-history";
shotGroup.append(shotBtn, shotMenuBtn);
shotMenuBtn.addEventListener("click", () => {
  popupMenu(shotMenuBtn, [
    ["Copy chart image", () => keymap.run("shot-chart"), keymap.keys("shot-chart")[0]],
    ["Copy layout image (all charts)", () => keymap.run("shot-layout"), keymap.keys("shot-layout")[0]],
    ["Save chart image…", () => keymap.run("shot-save")],
  ]);
});
const gearBtn = iconBtn("M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z", "", () => appSettings.open("appearance"));
const paletteBtn = iconBtn("M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15zM21 21l-5-5", "", () => keymap.run("palette"));
function refreshIconTitles(): void {
  maxBtn.title = `${workspace?.maximized ? "Restore the layout" : "Maximize the active chart"}${keyHint("maximize")}`;
  shotBtn.title = `Copy chart image to the clipboard${keyHint("shot-chart")}`;
  gearBtn.title = `Settings: theme, shortcuts, backup${keyHint("settings")}`;
  paletteBtn.title = `Command palette${keyHint("palette")}`;
  indicatorsBtn.title = `Indicators${keyHint("indicators")}`;
  refreshHistory();
}

/** Small dropdown menu under a button. */
function popupMenu(anchor: HTMLElement, items: [string, () => void, string?][]): void {
  const m = document.createElement("div");
  m.className = "link-menu";
  for (const [label, fn, key] of items) {
    const b = document.createElement("button");
    b.className = "link-item";
    b.innerHTML = `<span>${label}</span>${key ? `<kbd>${key}</kbd>` : ""}`;
    b.addEventListener("click", () => {
      m.remove();
      fn();
    });
    m.append(b);
  }
  const r = anchor.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(window.innerWidth - 260, r.left))}px`;
  m.style.top = `${r.bottom + 4}px`;
  document.body.append(m);
  const close = (e: PointerEvent) => {
    if (m.contains(e.target as Node)) return;
    m.remove();
    window.removeEventListener("pointerdown", close, true);
  };
  setTimeout(() => window.addEventListener("pointerdown", close, true), 0);
}

installMenuFit();
void initLoadingImage();

const toolbar = new Toolbar(
  document.getElementById("toolbar")!,
  {
    onSymbol: (symbol) => workspace.setSymbol(symbol),
    onTimeframe: (tf) => workspace.setTimeframe(tf),
  },
  [chartTypeMenu.button, indicatorsBtn, templatesMenu.button, layoutPicker.button, maxBtn, historyGroup, shotGroup, ofPanel.button, chartPanel.button],
  [paletteBtn, gearBtn],
);

// ---------------------------------------------------------------- layout tabs (main window)

const tabBar = isPopout ? null : new LayoutTabs({
  onSwitch: (id) => switchTab(id),
  onNew: () => newTab(),
  onRename: (id, name) => {
    const t = state.tabs.find((x) => x.id === id);
    if (!t) return;
    t.name = name;
    if (t.popped) popouts?.rename(id, name);
    renderTabs();
    persist();
  },
  onDuplicate: (id) => duplicateTab(id),
  onClose: (id) => closeTab(id),
  onPopOut: (id) => void popOut(id),
  onMove: (id, to) => {
    const t = state.tabs.find((x) => x.id === id);
    if (!t) return;
    state.tabs = state.tabs.filter((x) => x !== t);
    state.tabs.splice(Math.max(0, Math.min(state.tabs.length, to)), 0, t);
    renderTabs();
    persist();
  },
});
if (tabBar) document.getElementById("app")!.insertBefore(tabBar.root, document.getElementById("workarea"));

function renderTabs(): void {
  tabBar?.update(state.tabs, state.activeTab);
}

function nextTabName(): string {
  for (let k = state.tabs.length + 1; ; k++) if (!state.tabs.some((t) => t.name === `Layout ${k}`)) return `Layout ${k}`;
}

function switchTab(id: string): void {
  layoutEditor?.done();
  const t = state.tabs.find((x) => x.id === id);
  if (!t) return;
  if (t.popped) {
    void popouts?.focus(id);
    return;
  }
  if (id === state.activeTab) return;
  activeTab().workspace = workspace.serialize();
  state.activeTab = id;
  workspace.replaceState(t.workspace);
  history.drop((k) => k.startsWith("ind:") || k.startsWith("type:") || k.startsWith("layout:"));
  renderTabs();
  refreshToolbar();
  persist();
}

/** Adds the example layout tabs (what a new install opens with) after the user's own. */
function addExampleLayouts(): void {
  const tabs = starterTabs();
  if (!tabs.length) return;
  const first = tabs[0].id;
  state.tabs.push(...tabs);
  switchTab(first);
  renderTabs();
  persist();
  toast(tabs.length === 1 ? `Added the example layout: ${tabs[0].name}` : `Added ${tabs.length} example layouts`);
}

function newTab(ws?: WorkspaceState, name?: string, after?: string): TabState {
  const t: TabState = { id: newTabId(), name: name ?? nextTabName(), workspace: ws ?? blankWorkspace(workspace.activeSpec.symbol, workspace.activeTimeframe.id) };
  const at = after ? state.tabs.findIndex((x) => x.id === after) + 1 : state.tabs.length;
  state.tabs.splice(at || state.tabs.length, 0, t);
  switchTab(t.id);
  renderTabs();
  return t;
}

function duplicateTab(id: string): void {
  const t = state.tabs.find((x) => x.id === id);
  if (!t) return;
  const ws = id === state.activeTab ? workspace.serialize() : t.workspace;
  newTab(JSON.parse(JSON.stringify(ws)) as WorkspaceState, `${t.name} copy`, id);
}

function closeTab(id: string): void {
  layoutEditor?.done();
  const t = state.tabs.find((x) => x.id === id);
  if (!t || state.tabs.length < 2) return;
  const wasActive = id === state.activeTab;
  if (wasActive) t.workspace = workspace.serialize();
  if (t.popped) popouts?.close(id);
  t.popped = false;
  const i = state.tabs.indexOf(t);
  state.tabs.splice(i, 1);
  if (id === state.activeTab) {
    const next = state.tabs.slice(i).concat(state.tabs.slice(0, i).reverse()).find((x) => !x.popped);
    if (next) {
      state.activeTab = next.id;
      workspace.replaceState(next.workspace);
    } else {
      const fresh: TabState = { id: newTabId(), name: nextTabName(), workspace: blankWorkspace() };
      state.tabs.push(fresh);
      state.activeTab = fresh.id;
      workspace.replaceState(fresh.workspace);
    }
    history.drop((k) => k.startsWith("ind:") || k.startsWith("type:") || k.startsWith("layout:"));
  }
  renderTabs();
  refreshToolbar();
  persist();
  // Closing is immediate; the toast brings the tab back where it was.
  toast(`Closed "${t.name}"`, "ok", 6000, {
    label: "Undo",
    run: () => {
      if (state.tabs.includes(t)) return;
      state.tabs.splice(Math.min(i, state.tabs.length), 0, t);
      if (wasActive) {
        // switchTab bails on the active id, so go through it from the current tab.
        switchTab(t.id);
      }
      renderTabs();
      refreshToolbar();
      persist();
    },
  });
}

/** Removals get a toast with Undo (only that step: anything done since keeps it from undoing something else). */
const UNDO_TOASTS: Record<string, string> = {
  "Remove drawing": "Drawing removed",
  "Remove all drawings": "Drawings removed",
  "Remove indicator": "Indicator removed",
};
history.onRecord((label, step) => {
  const text = UNDO_TOASTS[label];
  if (!text) return;
  toast(text, "ok", 6000, {
    label: "Undo",
    run: () => {
      if (!history.undoStep(step)) toast("Can't undo that now: something else changed since.", "error");
    },
  });
});

async function popOut(id: string): Promise<void> {
  const t = state.tabs.find((x) => x.id === id);
  if (!t || !popouts) return;
  if (t.popped) {
    void popouts.focus(id);
    return;
  }
  if (id === state.activeTab) {
    t.workspace = workspace.serialize();
    // The main window needs a tab of its own: make a new one if this was the last.
    const other = state.tabs.find((x) => x.id !== id && !x.popped);
    if (other) switchTab(other.id);
    else newTab();
  }
  t.popped = true;
  renderTabs();
  persist();
  if (!(await popouts.open(t))) {
    t.popped = false;
    renderTabs();
    toast("Couldn't open a new window (pop-ups blocked?)", "error");
  }
}

const popouts =
  !isPopout && bridge
    ? new PopoutManager(bridge, {
        tab: (id) => state.tabs.find((t) => t.id === id),
        tz: () => state.tz,
        onState: (id, ws, b) => {
          const t = state.tabs.find((x) => x.id === id);
          if (!t || !ws) return;
          t.workspace = ws;
          if (b && b.w > 100 && b.h > 100) t.bounds = b;
          persist();
        },
        onClosed: (id) => {
          const t = state.tabs.find((x) => x.id === id);
          if (!t || !t.popped) return;
          t.popped = false;
          renderTabs();
          persist();
        },
        onTz: (tz) => setTz(tz),
      })
    : null;

// ---------------------------------------------------------------- workspace

/** Layout editing (set once the workspace exists). */
let layoutEditor: LayoutEditor | null = null;
/** The animated background (click effects go to it). */
let ambient: Ambient | null = null;
const workspace: Workspace = new Workspace(document.getElementById("chart-root")!, feed, isPopout ? popTab!.workspace : activeTab().workspace, state.tz, {
  onActiveChange: () => {
    refreshToolbar();
    layoutEditor?.refresh();
  },
  onPersist: () => persist(),
  onIndicatorSettings: (chart, uid) => openIndicatorSettings(chart, uid),
  onIndicatorsChanged: (chart) => {
    if (chart === workspace.activeChart) chartPanel.refresh();
    layoutEditor?.refresh();
  },
  onChartClick: (x, y) => ambient?.poke(x, y),
  onContextMenu: (chart, x, y) => chartMenu(chart, x, y),
  onAlertMove: (id, price) => moveAlert(id, price),
  onAlertClick: (id) => {
    const r = alerts?.get(id);
    if (r) alertDialog?.open(r, false);
  },
});

/** A price alert's line was dragged: the alert moves there (and is armed again). */
function moveAlert(id: string, price: number): void {
  const r = alerts?.get(id);
  if (!alerts || !r) return;
  const before = JSON.parse(JSON.stringify(r)) as AlertRule;
  const next = JSON.parse(JSON.stringify(r)) as AlertRule;
  const l = priceLine(next);
  if (!l || l.right?.kind !== "value") return;
  const wasAuto = r.name === autoName(r);
  l.right.value = toTick(price, r.symbol);
  if (wasAuto) next.name = "";
  next.enabled = true;
  delete next.ended;
  alerts.upsert(next);
  toast(`Alert moved to ${fmtNum(l.right.value, SYMBOLS.find((s) => s.symbol === r.symbol)?.tickSize)}`, "ok", 5000, { label: "Undo", run: () => alerts.upsert(before) });
}

layoutEditor = new LayoutEditor({
  workspace,
  changed: () => {
    refreshToolbar();
    persist();
  },
});

const chartSettings = new ChartSettingsDialog({
  get: () => workspace.chartSettingsOf(),
  set: (s, all) => workspace.setChartSettings(s, all),
  title: () => `${workspace.activeSpec.symbol} · ${workspace.activeChartType.label}`,
});

/** Right-click menu on a chart. */
function chartMenu(chart: import("./chart/chart").Chart, x: number, y: number): void {
  const sym = chart.symbolSpec?.symbol ?? "";
  const nDraw = sym ? drawingStore.list(sym).length : 0;
  const nInd = chart.engine.instances.length;
  const alertItems: ([string, () => void, string?, boolean?] | null)[] = [];
  if (alerts) {
    const p = chart.priceAtClient(x, y);
    const tick = chart.symbolSpec?.tickSize;
    alertItems.push(p !== null ? [`Add alert at ${fmtNum(toTick(p, sym), tick)}…`, () => newAlert(p), keymap.keys("alert-add")[0]] : ["Add alert…", () => newAlert(), keymap.keys("alert-add")[0]]);
    const d = chart.drawings.selectedDrawing;
    if (d && ALERT_DRAWINGS[d.tool]) alertItems.push([`Add alert on ${findTool(d.tool)?.name ?? "drawing"}…`, () => drawingAlert(sym, d)]);
    alertItems.push(null);
  }
  menuAt(x, y, [
    ...alertItems,
    ["Object tree", () => chartPanel.show("objects"), keymap.keys("object-tree")[0]],
    [
      `Remove drawings${nDraw ? ` (${nDraw})` : ""}`,
      () => {
        if (!sym || !nDraw) return;
        drawingStore.removeAll(sym);
      },
      undefined,
      !nDraw,
    ],
    [
      `Remove indicators${nInd ? ` (${nInd})` : ""}`,
      () => {
        if (!nInd) return;
        chart.loadIndicators([]);
        chart.callbacks.onIndicatorsChange?.();
      },
      undefined,
      !nInd,
    ],
    null,
    ["Settings…", () => chartSettings.open(), keymap.keys("chart-settings")[0]],
  ]);
}

/** Small menu at a point (right-click menus). Null items are separators. */
function menuAt(x: number, y: number, items: ([string, () => void, string?, boolean?] | null)[]): void {
  document.querySelectorAll(".ctx-menu").forEach((m) => m.remove());
  const m = document.createElement("div");
  m.className = "link-menu ctx-menu";
  for (const it of items) {
    if (!it) {
      m.append(Object.assign(document.createElement("div"), { className: "menu-sep" }));
      continue;
    }
    const [label, fn, key, disabled] = it;
    const b = document.createElement("button");
    b.className = "link-item";
    b.disabled = !!disabled;
    b.innerHTML = `<span>${label}</span>${key ? `<kbd>${key}</kbd>` : ""}`;
    b.addEventListener("click", () => {
      m.remove();
      fn();
    });
    m.append(b);
  }
  document.body.append(m);
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.min(x, window.innerWidth - r.width - 4)}px`;
  m.style.top = `${Math.min(y, window.innerHeight - r.height - 4)}px`;
  const close = (e: Event) => {
    if (e instanceof PointerEvent && m.contains(e.target as Node)) return;
    m.remove();
    window.removeEventListener("pointerdown", close, true);
    window.removeEventListener("keydown", close, true);
    window.removeEventListener("blur", close);
  };
  setTimeout(() => {
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", close, true);
    window.addEventListener("blur", close);
  }, 0);
}
renderTabs();

const popClient = isPopout
  ? new PopoutClient(bridge!, popId!, () => workspace.serialize(), {
      onTz: (tz) => applyTz(tz),
      onRename: (name) => void popClient?.setTitle(name),
    })
  : null;
if (popClient && popTab) void popClient.setTitle(popTab.name);

onAppearanceChange(() => workspace.refreshTheme());
// Animated background behind the charts (Settings → Appearance → Animations).
ambient = new Ambient(document.getElementById("chart-root")!, (on) => {
  setChartBackdrop(on);
  workspace.refreshTheme();
});

// Chartscript: the user's own indicators, and the editor (button at the bottom of the left
// toolbar, Alt+E). Pop-out windows run scripts but don't have the editor.
scripts.onDefChanged((defId, codeChanged) => {
  for (const c of workspace.charts) c.refreshIndicatorDef(defId, codeChanged);
});
void scripts.ready();
// Scripts edited in another editor: picked up when the app gets focus back.
window.addEventListener("focus", () => void scripts.reload());
const chartscriptEditor = isPopout
  ? null
  : new ChartscriptEditor(document.getElementById("script-panel")!, {
      activeContext: () => workspace.activeChart.computeContext(),
      onAnyChart: (defId) => workspace.charts.some((c) => c.hasIndicator(defId)),
      addToChart: (defId) => workspace.addIndicator(defId),
    });
if (chartscriptEditor) {
  document.getElementById("leftbar-foot")!.append(chartscriptEditor.button);
  onAppearanceChange(() => chartscriptEditor.refreshTheme());
} else document.getElementById("leftbar-foot")!.remove();

// Drawing tools: left toolbar, floating style bar, settings.
const drawToolbar = new DrawToolbar(document.getElementById("drawbar")!, () => workspace.activeChart.drawings);
const styleBar = new DrawStyleBar((layer) => workspace.charts.find((c) => c.drawings === layer)?.element ?? null);
drawingUi.selection = (layer) => {
  styleBar.show(layer);
  chartPanel.refresh();
};
drawingUi.edit = (layer, d) => {
  const tool = findTool(d.tool);
  const sym = layer.symbol;
  if (!tool || !sym || !tool.props.length) return;
  drawingStore.checkpoint(sym, `Change ${tool.name}`);
  settingsDialog.openInputs(tool.name, tool.props, { ...defaultProps(tool), ...d.props }, (v) => {
    const cur = drawingStore.find(sym, d.id);
    if (!cur) return;
    cur.props = { ...v };
    drawingStore.changed(sym);
  });
};

const connBanner = new ConnectionBanner(document.getElementById("chart-root")!);

function refreshToolbar(): void {
  if (!workspace) return;
  const spec = workspace.activeSpec;
  void ofPanel.attach(feed, spec);
  chartPanel.attach();
  alertHooks.visuals();
  const ct = workspace.activeChartType;
  const source = feed instanceof ReplayFeed || (feed instanceof RemoteFeed && feed.replay) ? "replay" : feed.isSample ? "sample" : "live";
  toolbar.setSymbols(feed.symbols);
  const live = feed instanceof LiveFeed || (feed instanceof RemoteFeed && feed.live);
  for (const c of workspace.charts) {
    const sym = c.symbolSpec?.symbol;
    c.setFeedStatus(live && sym ? { state: feed.state(sym), detail: feed.stateDetail?.(sym) ?? "" } : null);
    // Past trades loading: a thin bar along the time axis.
    const bf = feed instanceof LiveFeed && sym ? feed.backfillFraction(sym) : null;
    c.setBackfill(bf, bf === null ? "" : bf < 0 ? "Past trades: waiting for the first live trade" : `Loading past trades: ${Math.round(bf * 100)}%`);
  }
  connBanner.update(live ? feed.state(spec.symbol) : null, feed.stateDetail?.(spec.symbol) ?? "", feed.name);
  toolbar.update(spec, workspace.activeTimeframe, source, feed.state(spec.symbol), ct.def.usesInterval, feed.stateDetail?.(spec.symbol) ?? "", feed instanceof LiveFeed ? feed.progress(spec.symbol) : "", feed.connection);
  chartTypeMenu.update(ct.def, ct.label);
  layoutPicker.update(workspace.layout, workspace.syncSettings);
  maxBtn.classList.toggle("active", workspace.maximized);
  maxBtn.disabled = workspace.charts.length < 2;
  refreshIconTitles();
}

function applyTz(tz: string): void {
  state.tz = tz;
  workspace.setTimeZone(tz);
  ofPanel.setTimeZone(tz);
  statusbar.setTz(tz);
}

/** Time zone picked in this window: every window follows. */
function setTz(tz: string): void {
  applyTz(tz);
  if (isPopout) popClient?.setTz(tz);
  else popouts?.sendTz(tz);
  persist();
}

const statusbar = new StatusBar(document.getElementById("statusbar")!, state.tz, (tz) => setTz(tz));
const noteFor = (f: DataFeed) => (f.isSample ? "Sample feed: synthetic prices for development, not real market data" : f.name);
statusbar.setNote(noteFor(feed));

// ---------------------------------------------------------------- data source (sample / replay)

/** Swaps the data source under every chart. */
function useFeed(next: DataFeed): void {
  const old = feed;
  feed = next;
  // Bars and session indicators follow the new feed's calendar (crypto: days from 00:00 UTC).
  setSessionProfile(next.session ?? "cme");
  workspace.setFeed(next);
  alertHooks.feedChanged();
  if (old !== next) old.dispose();
  replayBar?.attach(next);
  feedHost?.setFeed(next);
  statusbar.setNote(noteFor(next));
  if (next instanceof ReplayFeed) next.onCursor(() => refreshToolbar());
  if (next instanceof LiveFeed) {
    next.onStatus(() => refreshToolbar());
    // Past trades arrived for a symbol: reload the charts (and pop-outs) on the new data.
    next.onReset(() => {
      if (feed !== next) return;
      workspace.setFeed(next);
      alertHooks.feedChanged();
      feedHost?.setFeed(next);
      ofPanel.reset();
      refreshToolbar();
    });
  }
  refreshToolbar();
}

/**
 * Live data from a venue through the Rust core (desktop app). `category`: the menu
 * category it was picked from; a venue in several (futures and perps) opens on that
 * category's most traded symbol unless the chart already shows one of them.
 */
async function useLive(venueId: string, category?: MarketCategory, transport = tauriTransport()): Promise<void> {
  const venue = VENUES.find((v) => v.id === venueId);
  if (!venue) return;
  // Sources on your own account: ask for the key first.
  if (venue.key && transport.needsKeys !== false) {
    await loadDataKeys();
    if (!hasDataKey(venue.key)) {
      toast(`${venue.name} needs your API key: add it in Settings → Data sources, then pick ${venue.name} again.`, "error", 8000);
      appSettings.open("data");
      return;
    }
  }
  rememberSource({ kind: "live", venue: venue.id, category, dir: loadSavedSource().dir });
  const pickIn = () => {
    if (!category || !(feed instanceof LiveFeed) || feed.venue.id !== venue.id) return;
    if (categoryOf(workspace.activeSpec) === category && feed.symbols.includes(workspace.activeSpec.symbol)) return;
    const first = symbolsIn(venue, category)[0];
    if (first) workspace.setSymbol(first.symbol);
  };
  if (feed instanceof LiveFeed && feed.venue.id === venue.id) return pickIn();
  // Its full symbol list first (saved one at once; the first time, from the venue).
  await loadVenueSymbols(venue, transport, () => refreshToolbar());
  // Open on the category's symbols: the feed's first symbol is where charts without one of its symbols land.
  const lead = category ? symbolsIn(venue, category)[0]?.symbol : undefined;
  useFeed(new LiveFeed(venue, transport, lead));
  pickIn();
}

/** Starts or stops recording the live feed's raw messages (desktop app). */
async function toggleRecording(on: boolean): Promise<void> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const r = await invoke<{ path: string; messages: number; active: boolean } | null>("live_record", { on });
    if (!r) toast("Not recording");
    else if (r.active) toast(`Recording live messages to ${r.path}`);
    else toast(`Saved ${r.messages.toLocaleString()} messages to ${r.path}`);
  } catch (e) {
    toast(`Recording failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function useSample(): void {
  rememberSource({ kind: "sample", dir: loadSavedSource().dir });
  if (!(feed instanceof SampleFeed)) useFeed(new SampleFeed());
}

async function useReplay(dir?: string): Promise<void> {
  try {
    const res = await openReplayFolder(dir);
    if (!res) return;
    rememberSource({ kind: "replay", dir: res.dir });
    useFeed(new ReplayFeed(res.days, { source: res.dir }));
  } catch (e) {
    console.error(e);
    alert(`Couldn't open the replay data:\n${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Rebuilds the replay at another time, keeping speed and play state. */
function seekReplay(cursor: number): void {
  const cur = feed;
  if (!(cur instanceof ReplayFeed)) return;
  const next = new ReplayFeed(cur.days, { cursor, source: cur.name.replace(/^Replay: /, "") });
  next.setSpeed(cur.speed);
  const wasPlaying = cur.playing;
  useFeed(next);
  if (wasPlaying) next.play();
}

const replayBar = isPopout ? null : new ReplayBar(document.getElementById("statusbar")!, () => state.tz, seekReplay, useSample);
if (!isPopout) {
  new DataSourceMenu(toolbar.badgeElement, { feed: () => feed, symbol: () => workspace.activeSpec.symbol, useSample, useReplay, useLive, openDataKeys: () => appSettings.open("data") });
  const saved = loadSavedSource();
  if (saved.kind === "replay" && inDesktopApp()) void useReplay(saved.dir);
  if (saved.kind === "live" && saved.venue && inDesktopApp()) void useLive(saved.venue, saved.category);
} else {
  toolbar.badgeElement.addEventListener("click", () => toast("This window uses the main window's connection: change it there."));
  // The main window changed data source: reconnect.
  bridge!.addEventListener("message", (e: MessageEvent<{ t: string }>) => {
    if (e.data?.t !== "feed") return;
    void RemoteFeed.connect(bridge!).then((next) => {
      const old = feed;
      feed = next;
      setSessionProfile(next.session ?? "cme");
      workspace.setFeed(next);
      old.dispose();
      statusbar.setNote(noteFor(next));
      refreshToolbar();
    });
  });
}

// Reopen tabs that were in their own windows last time.
if (popouts) for (const t of state.tabs) if (t.popped) void popouts.open(t);

// Refresh open/closed status once a minute (pop-outs of a live feed: every 2 s, they get no status events).
setInterval(refreshToolbar, 60_000);
if (isPopout) setInterval(() => feed instanceof RemoteFeed && feed.live && refreshToolbar(), 2000);
refreshToolbar();

// Detect whether we're inside the desktop app or a plain browser.
async function detectRuntime(): Promise<void> {
  const suffix = isPopout ? " · pop-out window" : "";
  if (!inDesktopApp()) {
    statusbar.setRuntime(`Browser preview${suffix}`);
    return;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const info = await invoke<{ version: string; feed: string }>("core_info");
    statusbar.setRuntime(`Desktop v${currentVersion() ?? info.version}${suffix}`);
  } catch {
    statusbar.setRuntime(`Desktop${suffix}`);
  }
}
void detectRuntime();

// ---------------------------------------------------------------- settings, shortcuts, palette

// AI apps (MCP): tools run here, on what this window shows. Only the main window serves them.
const mcp = new McpConnection({ workspace, source: () => (feed instanceof ReplayFeed || (feed instanceof RemoteFeed && feed.replay) ? "replay" : feed.isSample ? "sample" : "live"), feedSymbols: () => feed.symbols ?? null, alerts: () => alerts, tz: () => state.tz });
if (!isPopout) void mcp.init();

// The AI panel: a chat beside the charts, on the user's own API key, using the same tools.
const aiPanel = isPopout
  ? null
  : new AiPanel({
      runTool: (name, args, agent) => mcp.call(name, args, agent),
      context: () => {
        const ws = workspace;
        const i = ws.charts.indexOf(ws.activeChart);
        const ctx = ws.activeChart.computeContext();
        const st = ws.serialize().slots[i];
        const inds = ws.activeChart.engine.instances.map((x) => x.def.name).join(", ");
        const src = feed instanceof ReplayFeed || (feed instanceof RemoteFeed && feed.replay) ? "replay" : feed.isSample ? "sample data (simulated)" : "live";
        return `Active chart: ${i} of ${ws.charts.length} (indexes from 0): ${ctx?.spec.symbol ?? st.symbol} ${ctx?.tf.label ?? st.tf}, ${findChartType(st.type).name}; indicators: ${inds || "none"}. Data: ${src}. Local time: ${new Date().toLocaleString()}.`;
      },
      openSettings: () => appSettings.open("ai"),
    });
if (aiPanel) {
  document.getElementById("workarea")!.insertBefore(aiPanel.root, chartPanel.root);
  chartPanel.button.after(aiPanel.button);
}

// ---------------------------------------------------------------- alerts (main window only)

/** Checks the rules on live data. Pop-outs don't run one (it would fire twice). */
const alerts = isPopout
  ? null
  : new AlertEngine({
      hub: () => workspace.seriesHub,
      feed: () => feed,
      tz: () => state.tz,
      drawing: (sym, id) => drawingStore.find(sym, id),
      notify: (title, body) => {
        if (!inDesktopApp()) return;
        void import("@tauri-apps/api/core").then(({ invoke }) => invoke("alert_notify", { title, body })).catch(() => {});
      },
    });

const alertDialog = alerts
  ? new AlertDialog({
      engine: alerts,
      chart: () => workspace.activeChart,
      symbols: () => feed.symbols ?? null,
      tz: () => state.tz,
      onDelete: (r) => deletedToast(alerts, r),
    })
  : null;

const alertPanel = alerts
  ? new AlertPanel({
      engine: alerts,
      create: () => newAlert(),
      edit: (r) => alertDialog?.open(r, false),
      showSymbol: (sym) => {
        if (workspace.activeSpec.symbol !== sym) workspace.setSymbol(sym);
      },
    })
  : null;
if (alertPanel) {
  document.getElementById("workarea")!.insertBefore(alertPanel.root, chartPanel.root);
  chartPanel.button.after(alertPanel.button);
}

/** Rounds to the symbol's tick. */
function toTick(price: number, symbol: string): number {
  const tick = SYMBOLS.find((s) => s.symbol === symbol)?.tickSize ?? 0;
  return tick > 0 ? Math.round(Math.round(price / tick) * tick * 1e8) / 1e8 : price;
}

/** Opens the dialog on a new rule for the active chart (price alert at `price`, or the last price). */
function newAlert(price?: number, when?: AlertRule["when"]): void {
  if (!alertDialog) return;
  const chart = workspace.activeChart;
  const sym = workspace.activeSpec.symbol;
  const ctx = chart.computeContext();
  const last = ctx && ctx.n && ctx.spec.symbol === sym ? ctx.bars.close[ctx.n - 1] : 0;
  const p = toTick(price ?? last, sym);
  const rule = blankRule(sym, workspace.activeTimeframe.id, when);
  if (!when && rule.when.kind === "group") {
    const l = rule.when.items[0] as Leaf;
    l.right = { kind: "value", value: p };
  }
  alertDialog.open(rule, true);
}

/** An alert on a drawing: crossing a line or Fibonacci level, entering a channel or box. */
function drawingAlert(symbol: string, d: import("./drawings/types").Drawing): void {
  const shape = ALERT_DRAWINGS[d.tool];
  if (!shape || !alertDialog) return;
  const label = findTool(d.tool)?.name ?? d.tool;
  const right = { kind: "drawing" as const, drawing: { id: d.id, tool: d.tool, label } };
  const leaf: Leaf = shape === "band" ? { kind: "cond", left: { kind: "close" }, op: "enter", right } : { kind: "cond", left: { kind: "close" }, op: "cross", right };
  const rule = blankRule(symbol, workspace.activeTimeframe.id, { kind: "group", join: "and", items: [leaf] });
  // The drawing's style bar would sit over the dialog.
  for (const c of workspace.charts) c.drawings.select(null);
  alertDialog.open(rule, true);
}
drawingUi.alert = alerts ? drawingAlert : undefined;
drawingUi.canAlert = (d) => !!ALERT_DRAWINGS[d.tool];

/** Alert lines and bells on every chart. */
const alertVisualKeys = new WeakMap<object, string>();
function refreshAlertVisuals(): void {
  if (!alerts) return;
  for (const c of workspace.charts) {
    const sym = c.symbolSpec?.symbol;
    const lines: AlertLine[] = [];
    const marks: AlertMark[] = [];
    if (sym) {
      for (const r of alerts.rules) {
        if (r.symbol !== sym) continue;
        const l = priceLine(r);
        if (l && l.right?.kind === "value" && Number.isFinite(l.right.value)) lines.push({ id: r.id, price: l.right.value!, label: r.name, active: r.enabled });
      }
      for (const ev of alerts.log) {
        if (ev.symbol !== sym) continue;
        marks.push({ time: ev.bar, text: `${ev.name}\n${ev.message}\n${new Date(ev.time).toLocaleString()}` });
        if (marks.length >= 200) break;
      }
    }
    const key = JSON.stringify([lines, marks.length, marks[0]?.text]);
    if (alertVisualKeys.get(c) === key) continue;
    alertVisualKeys.set(c, key);
    c.setAlertLines(lines);
    c.setAlertMarks(marks);
  }
}

if (alerts) {
  alerts.onChange(refreshAlertVisuals);
  alerts.onFire((rule, ev) => {
    if (rule.sound !== "none") playSound(rule.sound);
    const named = rule.name !== autoName(rule) && !ev.message.includes(rule.name);
    toast(`🔔 ${named ? `${rule.name}: ` : ""}${ev.message}`, "ok", 9000, { label: "Log", run: () => alertPanel?.showLog() });
  });
  // Browsers only let sound play after a click or key press.
  const unlock = () => {
    unlockAudio();
    window.removeEventListener("pointerdown", unlock, true);
    window.removeEventListener("keydown", unlock, true);
  };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
  alerts.start();
  alertHooks.visuals = refreshAlertVisuals;
  alertHooks.feedChanged = () => alerts.resetData();
  refreshAlertVisuals();
}

const appSettings = new AppSettings({
  data: { render: (el, rerender) => renderDataKeys(el, rerender) },
  ai: {
    render: (el) => {
      el.innerHTML = "";
      aiPanel?.renderSettings(el);
      const mcpEl = document.createElement("div");
      el.append(mcpEl);
      mcp.render(mcpEl);
    },
    onChange: (fn) => {
      const a = mcp.onChange(fn);
      const b = aiPanel?.onSettingsChange(fn);
      return () => {
        a();
        b?.();
      };
    },
  },
  exportSettings: () => void exportSettings(saveNow),
  importSettings: (file) =>
    void importSettings(file, () => {
      frozen = true;
      for (const t of state.tabs) if (t.popped) popouts?.close(t.id);
    }),
});

// Keys changed: an open keyed source reconnects in the core; reload its symbols and history here.
const massiveTiming = () => {
  const t = dataSetting("massive", "timing") || "realtime";
  for (const id of ["massive", "massive-futures"]) setVenueTiming(id, t === "realtime" ? "realtime" : "delayed");
};
void loadDataKeys().then(massiveTiming);
onDataKeysChange(massiveTiming);
onDataKeysChange(() => {
  if (!(feed instanceof LiveFeed) || !feed.venue.key) return;
  const live = feed;
  void loadVenueSymbols(live.venue, tauriTransport(), () => refreshToolbar());
  live.reloadAll();
});

const whatsNew = new WhatsNew();
if (!isPopout) setTimeout(() => whatsNew.checkOnStart(), 900);

const shot = (all: boolean) => void copyShot(workspace.snapshotTargets(all), all && !workspace.maximized && workspace.charts.length > 1 ? workspace.rootElement : null);

const actions: Action[] = [
  { id: "palette", label: "Command palette", group: "General", defaults: ["Ctrl+K"], anywhere: true, noPalette: true, run: () => palette.toggle() },
  { id: "shortcuts", label: "Keyboard shortcuts", group: "General", defaults: ["?"], run: () => appSettings.open("keyboard"), keywords: "keys hotkeys cheat sheet" },
  { id: "settings", label: "Settings (theme, text size)", group: "General", defaults: ["Ctrl+,"], run: () => appSettings.open("appearance"), keywords: "appearance colors preferences" },
  { id: "undo", label: "Undo", group: "General", defaults: ["Ctrl+Z"], run: () => history.undo(), enabled: () => history.canUndo },
  { id: "redo", label: "Redo", group: "General", defaults: ["Ctrl+Y", "Ctrl+Shift+Z"], run: () => history.redo(), enabled: () => history.canRedo },
  { id: "indicators", label: "Indicators…", group: "General", defaults: ["/"], run: () => indicatorsDialog.open(), keywords: "add indicator study" },
  { id: "symbol-search", label: "Symbol search…", group: "General", defaults: [], run: () => toolbar.openPicker(""), keywords: "ticker change symbol" },
  { id: "orderflow-panel", label: "Show / hide Tape and DOM", group: "General", defaults: ["Alt+O"], run: () => ofPanel.toggle(), keywords: "time and sales smart tape dom ladder order flow" },
  { id: "object-tree", label: "Object tree (indicators and drawings)", group: "General", defaults: ["Alt+Shift+O"], run: () => chartPanel.toggle("objects"), keywords: "objects layers drawings list panel" },
  { id: "data-window", label: "Data window (values at the crosshair)", group: "General", defaults: ["Alt+Shift+D"], run: () => chartPanel.toggle("data"), keywords: "values data panel" },
  { id: "chart-settings", label: "Chart settings…", group: "Charts", defaults: [], run: () => chartSettings.open(), keywords: "grid watermark countdown bid ask session rth eth" },
  { id: "templates", label: "Chart templates…", group: "Charts", defaults: [], run: () => templatesMenu.open(), keywords: "template save apply setup" },
  { id: "chartscript", label: "Chartscript editor (write your own indicators)", group: "Charts", defaults: ["Alt+E"], run: () => chartscriptEditor?.toggle(), keywords: "code script pine custom indicator editor program" },
  { id: "edit-layout", label: "Edit layout (move charts, copy indicators)", group: "Charts", defaults: ["Ctrl+Shift+E"], run: () => layoutEditor?.toggle(), keywords: "rearrange swap move copy indicators charts arrange" },
  { id: "ai-panel", label: "AI panel (chat with Claude, Gemini or ChatGPT)", group: "General", defaults: ["Alt+I"], run: () => aiPanel?.toggle(), keywords: "ai assistant chat claude gemini chatgpt gpt agent", enabled: () => !!aiPanel },
  { id: "alert-add", label: "Add alert…", group: "General", defaults: ["Alt+A"], run: () => newAlert(), keywords: "alert alarm notify notification price bell", enabled: () => !!alerts },
  { id: "alerts-panel", label: "Alerts panel (list and log)", group: "General", defaults: ["Alt+Shift+A"], run: () => alertPanel?.toggle(), keywords: "alerts alarm log history bell", enabled: () => !!alerts },
  { id: "ai-connections", label: "AI apps (MCP connections)…", group: "General", defaults: [], run: () => appSettings.open("ai"), keywords: "claude codex gemini cursor mcp agent assistant ai connect" },
  { id: "example-layouts", label: "Add example layout", group: "General", defaults: [], run: addExampleLayouts, keywords: "starter template sample demo tour tabs order flow footprint" },
  { id: "whats-new", label: "What's new (release notes)", group: "General", defaults: [], run: () => whatsNew.open(), keywords: "changelog release notes update version" },
  { id: "debug", label: "Debug overlay (FPS, indicator cost)", group: "General", defaults: ["Ctrl+Shift+D"], run: () => debugState.toggle(), keywords: "performance fps" },
  { id: "export", label: "Export settings…", group: "General", defaults: [], run: () => void exportSettings(saveNow), keywords: "backup save" },
  { id: "import", label: "Import settings…", group: "General", defaults: [], run: () => appSettings.open("backup"), keywords: "backup restore load" },
  { id: "maximize", label: "Maximize / restore the active chart", group: "Charts", defaults: ["Alt+Enter"], run: () => {
      workspace.toggleMaximize();
      refreshToolbar();
    }, keywords: "full screen zoom single" },
  { id: "shot-chart", label: "Copy chart image", group: "Charts", defaults: ["Ctrl+Alt+S"], run: () => shot(false), keywords: "screenshot snapshot clipboard discord picture" },
  { id: "shot-layout", label: "Copy layout image (all charts)", group: "Charts", defaults: ["Ctrl+Alt+Shift+S"], run: () => shot(true), keywords: "screenshot snapshot clipboard discord picture" },
  { id: "shot-save", label: "Save chart image…", group: "Charts", defaults: [], run: () => void saveShot(workspace.snapshotTargets(false), null), keywords: "screenshot png file" },
  { id: "next-chart", label: "Next chart", group: "Charts", defaults: ["Ctrl+]"], run: () => workspace.cycleActive(1) },
  { id: "prev-chart", label: "Previous chart", group: "Charts", defaults: ["Ctrl+["], run: () => workspace.cycleActive(-1) },
];
if (!isPopout) {
  actions.push(
    { id: "tab-new", label: "New layout tab", group: "Layout tabs", defaults: ["Ctrl+T"], run: () => newTab() },
    { id: "tab-next", label: "Next layout tab", group: "Layout tabs", defaults: ["Ctrl+PageDown"], run: () => cycleTab(1) },
    { id: "tab-prev", label: "Previous layout tab", group: "Layout tabs", defaults: ["Ctrl+PageUp"], run: () => cycleTab(-1) },
    { id: "tab-rename", label: "Rename layout tab", group: "Layout tabs", defaults: ["F2"], run: () => tabBar?.rename(state.activeTab) },
    { id: "tab-duplicate", label: "Duplicate layout tab", group: "Layout tabs", defaults: [], run: () => duplicateTab(state.activeTab) },
    { id: "tab-popout", label: "Pop out layout tab to a new window", group: "Layout tabs", defaults: [], run: () => void popOut(state.activeTab), keywords: "monitor window detach" },
    { id: "tab-close", label: "Close layout tab", group: "Layout tabs", defaults: [], run: () => closeTab(state.activeTab), enabled: () => state.tabs.length > 1 },
    {
      id: "replay-play",
      label: "Replay: play / pause",
      group: "Replay",
      defaults: ["Space"],
      enabled: () => feed instanceof ReplayFeed,
      run: () => {
        const f = feed as ReplayFeed;
        if (f.playing) f.pause();
        else f.play();
      },
    },
  );
}
for (const t of TOOLS) actions.push({ id: `tool:${t.id}`, label: t.name, group: "Drawing tools", defaults: t.hotkey ? [t.hotkey] : [], run: () => drawToolbar.pickTool(t.id), keywords: "draw drawing tool" });
keymap.register(...actions);
keymap.onChange(refreshIconTitles);

function cycleTab(d: number): void {
  const list = state.tabs.filter((t) => !t.popped);
  if (list.length < 2) return;
  const i = list.findIndex((t) => t.id === state.activeTab);
  switchTab(list[(i + d + list.length) % list.length].id);
}

const SYNC_NAMES: Record<SyncKey, string> = { symbol: "symbol", interval: "interval", crosshair: "crosshair", time: "time", dateRange: "date range" };

/** Everything the palette can do right now. */
function commands(): Command[] {
  const out: Command[] = [];
  for (const a of keymap.all()) {
    if (a.noPalette || a.group === "Drawing tools" || (a.enabled && !a.enabled())) continue;
    out.push({ id: a.id, label: a.label, hint: a.group, keywords: a.keywords, run: () => keymap.run(a.id) });
  }
  for (const def of INDICATORS) out.push({ id: `ind:${def.id}`, label: `Add ${def.name}`, hint: "Indicator", keywords: `add indicator ${def.short ?? ""} ${def.category}`, run: () => workspace.addIndicator(def.id) });
  const tfs = [...TIMEFRAMES];
  for (const tf of tfs) out.push({ id: `tf:${tf.id}`, label: `Go to ${tf.label}`, hint: "Interval", keywords: `interval timeframe ${tf.id}`, run: () => workspace.setTimeframe(tf.id) });
  for (const s of SYMBOLS.filter((x) => !feed.symbols || feed.symbols.includes(x.symbol))) out.push({ id: `sym:${s.symbol}`, label: `Symbol ${s.symbol}`, hint: s.description, keywords: "symbol ticker go to", run: () => workspace.setSymbol(s.symbol) });
  for (const g of LAYOUT_GROUPS) for (const l of g.layouts) out.push({ id: `layout:${l.id}`, label: `Layout: ${layoutName(l.id)}`, hint: `${g.count} chart${g.count > 1 ? "s" : ""}`, keywords: `layout grid ${g.count}`, run: () => workspace.setLayout(l.id) });
  for (const ct of CHART_TYPES) out.push({ id: `type:${ct.id}`, label: `Chart type: ${ct.name}`, hint: ct.group, keywords: "chart type style", run: () => workspace.setChartType(ct.id) });
  for (const t of chartTemplates.all()) out.push({ id: `tpl:${t.id}`, label: `Apply template: ${t.name}`, hint: "Chart templates", keywords: "template setup", run: () => {
      workspace.applyTemplate(t);
      toast(`Template "${t.name}" applied`);
    } });
  for (const p of THEME_PRESETS) out.push({ id: `theme:${p.id}`, label: `Theme: ${p.name}`, hint: "Appearance", keywords: "theme colors appearance preset", run: () => crossfade(() => setAppearance({ ...appearance(), preset: p.id, overrides: {} })) });
  LINK_GROUPS.forEach((g, i) => out.push({ id: `link:${i}`, label: i ? `Link chart: ${g.name}` : "Unlink chart", hint: "Link groups", keywords: "link group color symbol", run: () => workspace.setLink(i) }));
  const sync = workspace.syncSettings;
  for (const k of Object.keys(SYNC_NAMES) as SyncKey[]) {
    out.push({ id: `sync:${k}`, label: `Sync ${SYNC_NAMES[k]} across charts: turn ${sync[k] ? "off" : "on"}`, hint: "Layout", keywords: "sync link all charts", run: () => {
        workspace.setSync(k, !sync[k]);
        refreshToolbar();
      } });
  }
  if (!isPopout) {
    for (const t of state.tabs) out.push({ id: `tab:${t.id}`, label: `Go to layout tab: ${t.name}`, hint: t.popped ? "Own window" : "Layout tabs", keywords: "tab layout switch", run: () => switchTab(t.id) });
    out.push({ id: "src:sample", label: "Connection: Offline (sample data)", hint: "Futures", keywords: "data source feed disconnect sample", run: () => useSample() });
    if (inDesktopApp()) out.push({ id: "src:replay", label: "Connection: Offline (replay Databento files…)", hint: "Futures", keywords: "data source feed databento mbo replay", run: () => void useReplay() });
    if (inDesktopApp()) {
      for (const v of VENUES)
        for (const cat of v.categories)
          out.push({ id: `src:live:${v.id}:${cat}`, label: `Connection: ${venueLabel(v)}${v.categories.length > 1 ? ` · ${cat}` : ""}`, hint: cat, keywords: `data source feed live ${cat.toLowerCase()} real-time connect`, run: () => void useLive(v.id, cat) });
      out.push({ id: "live:rec-on", label: "Live data: record raw messages", hint: "Data", keywords: "record capture debug websocket", run: () => void toggleRecording(true) });
      out.push({ id: "live:rec-off", label: "Live data: stop recording", hint: "Data", keywords: "record capture debug websocket", run: () => void toggleRecording(false) });
    }
  }
  return out;
}
const palette = new CommandPalette(commands);

// Debug handle for automated tests and the dev console.
(window as unknown as { __b3ar: unknown }).__b3ar = {
  whatsNew,
  connBanner,
  mcp,
  aiPanel,
  alerts,
  scripts,
  alertDialog,
  alertPanel,
  workspace,
  get feed() {
    return feed;
  },
  /** The app clock (tests move it to try the countdown and the bell). */
  clock,
  get ambient() {
    return ambient;
  },
  get chartscript() {
    return chartscriptEditor?.debug;
  },
  get orderFlow() {
    return ofPanel;
  },
  get layoutEditor() {
    return layoutEditor;
  },
  INDICATORS,
  resetMemos,
  heatGL: heatGLConfig,
  heatCost,
  cvdWorker: cvdWorkerConfig,
  drawingStore,
  drawingState,
  history,
  keymap,
  palette,
  appSettings,
  state,
  isPopout,
  switchTab,
  newTab,
  popOut,
  setAppearance,
  appearance,
  saveNow,
  /** Indicator definitions (tests). */
  indicators: INDICATORS,
  /** Test hook: replay from cache files' bytes (what the desktop app loads from disk). */
  loadReplay(buffers: ArrayBuffer[], cursor?: number, deep?: ArrayBuffer[]) {
    const days = buffers.map((b, i) => parseReplayCache(b, `day ${i + 1}`));
    deep?.forEach((b, i) => (days[i].deep = parseDeepBook(b, `day ${i + 1}`)));
    useFeed(new ReplayFeed(days, { cursor, source: "test data" }));
  },
  seekReplay,
  /** Test hook: a live feed driven by a simulated core (no network). */
  useFakeLive(opts?: Parameters<typeof fakeTransport>[0], venue = "coinbase", category?: MarketCategory) {
    const t = fakeTransport(opts);
    void useLive(venue, category, t);
    return t;
  },
};

// Startup is done: the desktop app shows this window and closes the splash screen.
if (!isPopout && inDesktopApp()) void import("@tauri-apps/api/core").then(({ invoke }) => invoke("app_ready")).catch(() => {});
