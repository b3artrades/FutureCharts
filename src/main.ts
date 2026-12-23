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
import { BRIDGE_CHANNEL, FeedHost, RemoteFeed, RemoteReplay, type ReplayCmd, type ReplayState } from "./data/remoteFeed";
import { resetMemos } from "./indicators/incremental";
import { heatGLConfig, heatCost } from "./indicators/heatGL";
import { cvdWorkerConfig } from "./indicators/defs/cvdHeatmap";
import { debugState } from "./chart/debug";
import { ReplayFeed, parseDeepBook, parseReplayCache } from "./data/replayFeed";
import { OrderFlowPanel } from "./ui/orderFlowPanel";
import { DataSourceMenu, ReplayBar, inDesktopApp, loadSavedSource, openReplayFolder, pickReplayFolder, rememberSource, type ReplayControl } from "./ui/dataSource";
import { INDICATORS } from "./indicators/registry";
import { setSessionProfile } from "./time";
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
import { LAYOUT_GROUPS, layoutName } from "./workspace/layouts";
import { LINK_GROUPS, Workspace, type SyncKey, type WorkspaceState } from "./workspace/workspace";
import { PENDING_OPEN_KEY, TZ_KEY, adaptImport, addClosed, blankWindow, blankWorkspace, cleanTabs, closedWindows, forgetClosed, loadTz, loadWindow, migrateV1, newWindowId, removeWindow, saveTz, saveWindow, takeClosed, windowName, type WindowTabs } from "./workspace/appState";
import { SYMBOLS, TIMEFRAMES } from "./data/symbols";
import { keymap, type Action } from "./ui/keymap";
import { CommandPalette, type Command } from "./ui/palette";
import { AppSettings } from "./ui/appSettings";
import { installMenuFit } from "./ui/fitMenus";
import { initLoadingImage } from "./ui/loadingImage";
import { copyShot, saveShot } from "./ui/screenshot";
import { exportSettings, importSettings } from "./ui/backup";
import { LayoutTabs, newTabId, type TabState } from "./ui/layoutTabs";
import { WindowLink, myBounds } from "./ui/windows";
import { inTauri } from "./ui/saveFile";
import { setChatWindow } from "./ai/chat";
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
import { dataSetting, hasDataKey, loadDataKeys, onDataKeysChange, reloadDataKeys, renderDataKeys } from "./ui/dataKeys";
import { ALERT_DRAWINGS, AlertEngine, autoName, fmtNum } from "./alerts/engine";
import { AlertDialog } from "./alerts/dialog";
import { AlertPanel, deletedToast } from "./alerts/panel";
import { blankRule, priceLine, type AlertRule, type Leaf } from "./alerts/model";
import { playSound, unlockAudio } from "./alerts/sounds";
import type { AlertLine, AlertMark } from "./chart/chart";

// App-drawn dropdown lists for every <select> (WebView2's native popup has bugs).
installDropdowns();

/** This window's layout tabs, and the app-wide time zone. */
interface AppState extends WindowTabs {
  tz: string;
}

// ---------------------------------------------------------------- window role

/** Set once the alert engine exists (called from code that can run before it does). */
const alertHooks = { visuals: () => {}, feedChanged: () => {} };

/** Chart windows talk over this channel (shared data, tabs moving between windows, who's open). */
const bridge = new BroadcastChannel(BRIDGE_CHANNEL);
const win = await WindowLink.init(bridge);
setChatWindow(win.id);

// Live sources' product lists from last time: charts saved on any of their symbols restore.
registerCachedProducts();
// A new install opens with the example layouts.
if (win.primary) applyStarterOnFirstRun();
// Layouts from before windows had their own tabs (v1): this window takes the ones that
// weren't popped out, each popped-out tab opens in a window of its own (openPending).
const migration = win.primary ? migrateV1() : null;
// A window reopened from the closed list, or a browser window reloaded after closing.
const reclaimed = takeClosed(win.id);
const state: AppState = { ...(migration?.first ?? loadWindow(win.id) ?? reclaimed ?? blankWindow()), tz: loadTz() };
// Saved at once: a window's tabs exist from the moment it opens.
saveWindow(win.id, { tabs: state.tabs, activeTab: state.activeTab });

/** A live source's feed: the venue's symbols first (saved ones at once), opening on the category's lead symbol. */
async function makeLiveFeed(venueId: string, category: MarketCategory | undefined, transport: ReturnType<typeof tauriTransport>, interactive: boolean): Promise<LiveFeed | null> {
  const venue = VENUES.find((v) => v.id === venueId);
  if (!venue) return null;
  // Sources on your own account: ask for the key first.
  if (venue.key && transport.needsKeys !== false) {
    await loadDataKeys();
    if (!hasDataKey(venue.key)) {
      if (interactive) {
        toast(`${venue.name} needs your API key: add it in Settings → Data sources, then pick ${venue.name} again.`, "error", 8000);
        appSettings.open("data");
      }
      return null;
    }
  }
  await loadVenueSymbols(venue, transport, () => refreshToolbar());
  const lead = category ? symbolsIn(venue, category)[0]?.symbol : undefined;
  return new LiveFeed(venue, transport, lead);
}

/**
 * The data every window shows is the same source (Settings: the data source key). Live sources
 * come from the core in each window; sample data and replays come from the primary window.
 */
async function firstFeed(): Promise<DataFeed> {
  if (win.primary) return new SampleFeed();
  const saved = loadSavedSource();
  if (saved.kind === "live" && saved.venue && inDesktopApp()) {
    const live = await makeLiveFeed(saved.venue, saved.category, tauriTransport(), false).catch(() => null);
    if (live) return live;
  }
  try {
    return await RemoteFeed.connect(bridge);
  } catch (e) {
    console.error(e);
    setTimeout(() => toast("Couldn't reach the other FutureCharts window for data: showing sample data.", "error", 8000), 1500);
    return new SampleFeed();
  }
}

let feed: DataFeed = await firstFeed();
setSessionProfile(feed.session ?? "cme");

/** The replay's position, for the other windows' replay bars (and to resume it if this window closes). */
let replayPosAt = 0;
function replayExtra(): ReplayState | null {
  const f = feed;
  if (!(f instanceof ReplayFeed)) return null;
  const st: ReplayState = { start: f.start, end: f.end, cursor: f.cursor, playing: f.playing, speed: f.speed, atEnd: f.atEnd };
  if (Date.now() - replayPosAt > 1000) saveReplayPos(st);
  return st;
}
const REPLAY_POS_KEY = "b3ar-charts:v2:replay-pos";
function saveReplayPos(st: ReplayState | null = replayExtra()): void {
  replayPosAt = Date.now();
  const dir = loadSavedSource().dir;
  if (!st || !dir) return;
  try {
    localStorage.setItem(REPLAY_POS_KEY, JSON.stringify({ dir, cursor: st.cursor, speed: st.speed, playing: st.playing, at: Date.now() }));
  } catch {
    /* ignore */
  }
}
/** Where the replay was, if the primary window closed during it a moment ago. */
function resumeReplayPos(dir: string): { cursor: number; speed: number; playing: boolean } | null {
  try {
    const v = JSON.parse(localStorage.getItem(REPLAY_POS_KEY) ?? "null") as { dir: string; cursor: number; speed: number; playing: boolean; at: number } | null;
    return v && v.dir === dir && Date.now() - v.at < 60_000 ? v : null;
  } catch {
    return null;
  }
}

const makeHost = (f: DataFeed) => new FeedHost(bridge, f, (x) => x instanceof ReplayFeed, replayExtra);
/** The primary window serves its feed to the others. */
let feedHost: FeedHost | null = win.primary ? makeHost(feed) : null;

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

/** Set once this window is closing (its tabs are saved, or moved to the closed list). */
let closing = false;

function saveNow(): void {
  if (frozen || closing) return;
  activeTab().workspace = workspace.serialize();
  saveWindow(win.id, { tabs: state.tabs, activeTab: state.activeTab });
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
const windowsBtn = iconBtn("M3 7h13v11H3zM7 7V4h14v11h-5", "", () => windowsMenu(windowsBtn));
const paletteBtn = iconBtn("M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15zM21 21l-5-5", "", () => keymap.run("palette"));
function refreshIconTitles(): void {
  maxBtn.title = `${workspace?.maximized ? "Restore the layout" : "Maximize the active chart"}${keyHint("maximize")}`;
  shotBtn.title = `Copy chart image to the clipboard${keyHint("shot-chart")}`;
  gearBtn.title = `Settings: theme, shortcuts, backup${keyHint("settings")}`;
  paletteBtn.title = `Command palette${keyHint("palette")}`;
  windowsBtn.title = `Windows: new, open, reopen closed${keyHint("window-new")}`;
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
  [windowsBtn, paletteBtn, gearBtn],
);

// ---------------------------------------------------------------- layout tabs

const tabBar = new LayoutTabs({
  onSwitch: (id) => switchTab(id),
  onNew: () => newTab(),
  onRename: (id, name) => {
    const t = state.tabs.find((x) => x.id === id);
    if (!t) return;
    t.name = name;
    renderTabs();
    persist();
  },
  onDuplicate: (id) => duplicateTab(id),
  onClose: (id) => closeTab(id),
  onMoveToWindow: (id, to) => void moveTabToWindow(id, to),
  windows: () => win.peers().map((p) => ({ id: p.id, title: p.title || "Untitled window" })),
  dragData: (id) => JSON.stringify({ from: win.id, tab: id }),
  onDragOut: (id, x, y) => {
    // Dropped on another window's tabs, that window asks for it (win-tab-pull) at about the
    // same time: wait a moment so it doesn't also get a window of its own.
    setTimeout(() => {
      if (!pulled.delete(id)) void moveTabToWindow(id, null, { x, y });
    }, 350);
  },
  onDropIn: (data, at) => {
    let d: { from?: string; tab?: string };
    try {
      d = JSON.parse(data) as typeof d;
    } catch {
      return false;
    }
    if (!d.from || !d.tab || d.from === win.id) return false;
    dropAt = at;
    win.post({ t: "win-tab-pull", to: d.from, tab: d.tab, by: win.id });
    return true;
  },
  onMove: (id, to) => {
    const t = state.tabs.find((x) => x.id === id);
    if (!t) return;
    state.tabs = state.tabs.filter((x) => x !== t);
    state.tabs.splice(Math.max(0, Math.min(state.tabs.length, to)), 0, t);
    renderTabs();
    persist();
  },
});
document.getElementById("app")!.insertBefore(tabBar.root, document.getElementById("workarea"));

/** The window's title: its active tab, then the app. */
function refreshTitle(): void {
  void win.setTitle(`${activeTab().name} · FutureCharts`);
  win.announce();
}
win.describeWith(() => ({ title: activeTab().name, tabs: state.tabs.map((t) => ({ id: t.id, name: t.name })) }));

function renderTabs(): void {
  tabBar.update(state.tabs, state.activeTab);
  refreshTitle();
}

function nextTabName(): string {
  for (let k = state.tabs.length + 1; ; k++) if (!state.tabs.some((t) => t.name === `Layout ${k}`)) return `Layout ${k}`;
}

function switchTab(id: string): void {
  layoutEditor?.done();
  const t = state.tabs.find((x) => x.id === id);
  if (!t) return;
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
  const i = dropTab(t);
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

/**
 * Takes a tab out of this window (closed, or moved to another one); the next one shows.
 * Returns where it was. The last tab can't go: the caller closes the window instead.
 */
function dropTab(t: TabState): number {
  const i = state.tabs.indexOf(t);
  if (i < 0) return -1;
  state.tabs.splice(i, 1);
  if (t.id === state.activeTab) {
    const next = state.tabs[Math.min(i, state.tabs.length - 1)];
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
  return i;
}

// ---------------------------------------------------------------- windows

/** Set when this window closes because its last tab moved to another window (nothing to reopen). */
let emptied = false;

/**
 * Moves a layout tab to another window (`to`: its id), or to a new window (`to` null,
 * optionally at `at`, screen coordinates). It leaves this window once the other one has it;
 * moving the last tab closes this window.
 */
async function moveTabToWindow(id: string, to: string | null, at?: { x: number; y: number }): Promise<boolean> {
  layoutEditor?.done();
  const t = state.tabs.find((x) => x.id === id);
  if (!t) return false;
  if (id === state.activeTab) t.workspace = workspace.serialize();
  const copy = JSON.parse(JSON.stringify(t)) as TabState;
  if (to === null) {
    if (state.tabs.length < 2) {
      toast("This is the window's only tab: it's already in a window of its own.");
      return false;
    }
    const nid = newWindowId();
    saveWindow(nid, { tabs: [copy], activeTab: copy.id });
    const b = myBounds();
    const bounds = at ? { x: Math.round(at.x - 120), y: Math.round(at.y - 20), w: b.w, h: b.h } : { ...b, x: b.x + 36, y: b.y + 36 };
    if (!(await win.open(nid, bounds))) {
      removeWindow(nid);
      toast("Couldn't open a new window (pop-ups blocked?)", "error");
      return false;
    }
  } else if (!(await win.sendTab(to, copy))) {
    toast("That window didn't answer: the tab stays here.", "error");
    return false;
  }
  if (!state.tabs.includes(t)) return true;
  if (state.tabs.length === 1) {
    // Its only tab left: this window closes, with nothing to reopen.
    emptied = true;
    void win.close();
    return true;
  }
  dropTab(t);
  renderTabs();
  refreshToolbar();
  persist();
  return true;
}

/** Tabs dragged from here onto another window's tabs (it asked for them). */
const pulled = new Set<string>();
/** Where a tab dragged here from another window goes (else: the end). */
let dropAt: number | null = null;
win.on("win-tab-pull", (m) => {
  if (m.to !== win.id) return;
  const id = String(m.tab ?? "");
  pulled.add(id);
  setTimeout(() => pulled.delete(id), 2000);
  void moveTabToWindow(id, String(m.by ?? ""));
});

// A tab another window moved here: at the end, or where it was dropped.
win.acceptTabs((tab) => {
  if (closing || frozen) return false;
  const t = cleanTabs([tab])[0];
  if (!t) return false;
  if (state.tabs.some((x) => x.id === t.id)) t.id = newTabId();
  state.tabs.splice(dropAt ?? state.tabs.length, 0, t);
  dropAt = null;
  switchTab(t.id);
  renderTabs();
  persist();
  return true;
});

/**
 * This window closes: its tabs are saved. Closing one of several keeps it in "Reopen closed
 * window"; closing the last one (or quitting) keeps it to open again next time.
 */
void win.onClosing((last) => {
  if (win.primary) saveReplayPos();
  if (frozen) {
    closing = true;
    return;
  }
  saveNow();
  closing = true;
  if (last) return;
  if (!emptied) addClosed({ id: win.id, closedAt: Date.now(), tabs: state.tabs, activeTab: state.activeTab, bounds: myBounds() });
  // A browser window keeps its tabs too: a reload takes it back from the closed list.
  if (inTauri() || emptied) removeWindow(win.id);
});

/** Opens a new window with one blank tab on the active chart's symbol, a little down and right of this one. */
async function newWindow(): Promise<void> {
  const nid = newWindowId();
  saveWindow(nid, blankWindow(workspace.activeSpec.symbol, workspace.activeTimeframe.id));
  const b = myBounds();
  if (!(await win.open(nid, { ...b, x: b.x + 36, y: b.y + 36 }))) {
    removeWindow(nid);
    toast("Couldn't open a new window (pop-ups blocked?)", "error");
  }
}

/** Opens a closed window again, as it was. */
async function reopenClosed(id?: string): Promise<void> {
  const c = takeClosed(id ?? closedWindows()[0]?.id ?? "");
  if (!c) {
    toast("No closed windows to reopen");
    return;
  }
  saveWindow(c.id, { tabs: c.tabs, activeTab: c.activeTab });
  if (!(await win.open(c.id, c.bounds))) {
    removeWindow(c.id);
    addClosed(c);
    toast("Couldn't open the window (pop-ups blocked?)", "error");
  }
}

function clearClosed(): void {
  const all = closedWindows();
  for (const c of all) forgetClosed(c.id);
  toast(all.length === 1 ? "Forgot 1 closed window" : `Forgot ${all.length} closed windows`);
}

/** "3 min ago", "yesterday 14:05". */
function ago(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  const d = new Date(t);
  const hm = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  if (s < 86_400 && d.getDate() === new Date().getDate()) return `today ${hm}`;
  return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${hm}`;
}

const esc = (x: string) => x.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** The Windows menu (toolbar button): new, the open windows, closed ones to reopen, quit. */
function windowsMenu(anchor: HTMLElement): void {
  const r = anchor.getBoundingClientRect();
  const items: ([string, () => void, string?, boolean?] | null)[] = [["New window", () => void newWindow(), keymap.keys("window-new")[0]]];
  items.push(null, [`${esc(activeTab().name)} <small>(this window)</small>`, () => {}, undefined, true]);
  for (const p of win.peers()) items.push([esc(p.title || "Untitled window"), () => void win.focus(p.id)]);
  const closed = closedWindows();
  items.push(null);
  if (!closed.length) items.push(["Reopen closed window", () => {}, keymap.keys("window-reopen")[0], true]);
  closed.forEach((c, k) => {
    const n = c.tabs.length;
    items.push([`Reopen “${esc(windowName(c))}” <small>${n} tab${n === 1 ? "" : "s"} · ${ago(c.closedAt)}</small>`, () => void reopenClosed(c.id), k ? undefined : keymap.keys("window-reopen")[0]]);
  });
  if (closed.length) items.push(["Clear closed windows", clearClosed]);
  items.push(null, ["Close window", () => void win.close(), keymap.keys("window-close")[0]]);
  if (inTauri()) items.push(["Quit FutureCharts", () => void win.quit(), keymap.keys("quit")[0]]);
  menuAt(r.left, r.bottom + 4, items);
}

// ---------------------------------------------------------------- workspace

/** Layout editing (set once the workspace exists). */
let layoutEditor: LayoutEditor | null = null;
/** The animated background (click effects go to it). */
let ambient: Ambient | null = null;
const workspace: Workspace = new Workspace(document.getElementById("chart-root")!, feed, activeTab().workspace, state.tz, {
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

onAppearanceChange(() => workspace.refreshTheme());
// Animated background behind the charts (Settings → Appearance → Animations).
ambient = new Ambient(document.getElementById("chart-root")!, (on) => {
  setChartBackdrop(on);
  workspace.refreshTheme();
});

// Chartscript: the user's own indicators, and the editor (button at the bottom of the left
// toolbar, Alt+E).
scripts.onDefChanged((defId, codeChanged) => {
  for (const c of workspace.charts) c.refreshIndicatorDef(defId, codeChanged);
});
void scripts.ready();
// Scripts edited in another editor: picked up when the app gets focus back.
window.addEventListener("focus", () => void scripts.reload());
const chartscriptEditor = new ChartscriptEditor(document.getElementById("script-panel")!, {
  activeContext: () => workspace.activeChart.computeContext(),
  onAnyChart: (defId) => workspace.charts.some((c) => c.hasIndicator(defId)),
  addToChart: (defId) => workspace.addIndicator(defId),
});
document.getElementById("leftbar-foot")!.append(chartscriptEditor.button);
onAppearanceChange(() => chartscriptEditor.refreshTheme());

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

/** Time zone picked in this window: every window follows (the storage event, below). */
function setTz(tz: string): void {
  applyTz(tz);
  saveTz(tz);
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
  attachReplayBar(next);
  feedHost?.setFeed(next);
  statusbar.setNote(noteFor(next));
  if (next instanceof ReplayFeed) next.onCursor(() => refreshToolbar());
  if (next instanceof LiveFeed) {
    next.onStatus(() => refreshToolbar());
    // Past trades arrived for a symbol: reload the charts (and the other windows) on the new data.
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
  const pickIn = () => {
    if (!category || !(feed instanceof LiveFeed) || feed.venue.id !== venue.id) return;
    if (categoryOf(workspace.activeSpec) === category && feed.symbols.includes(workspace.activeSpec.symbol)) return;
    const first = symbolsIn(venue, category)[0];
    if (first) workspace.setSymbol(first.symbol);
  };
  if (!win.primary) {
    // The primary window switches every window's source: ask it (keys are checked here first).
    if (feed instanceof LiveFeed && feed.venue.id === venue.id) return pickIn();
    if (venue.key && transport.needsKeys !== false) {
      await loadDataKeys();
      if (!hasDataKey(venue.key)) {
        toast(`${venue.name} needs your API key: add it in Settings → Data sources, then pick ${venue.name} again.`, "error", 8000);
        appSettings.open("data");
        return;
      }
    }
    pendingPick = pickIn;
    requestSource({ op: "live", venue: venue.id, category });
    return;
  }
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
  if (!win.primary) return requestSource({ op: "sample" });
  rememberSource({ kind: "sample", dir: loadSavedSource().dir });
  if (!(feed instanceof SampleFeed)) useFeed(new SampleFeed());
}

async function useReplay(dir?: string): Promise<void> {
  try {
    if (!win.primary) {
      // The folder is picked here; the primary window opens it (for every window).
      const picked = dir ?? (await pickReplayFolder());
      if (picked) requestSource({ op: "replay", dir: picked });
      return;
    }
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

// ---------------------------------------------------------------- one source for every window

type SourceRequest = { op: "sample" } | { op: "replay"; dir: string } | { op: "live"; venue: string; category?: MarketCategory };

/** Runs once this window follows the live source it asked for (picks the category's symbol). */
let pendingPick: (() => void) | null = null;

/** Asks the primary window to switch every window's data source. */
function requestSource(req: SourceRequest): void {
  win.post({ t: "src-request", req });
}

// The primary window runs the other windows' requests.
win.on("src-request", (m) => {
  if (!win.primary) return;
  const req = m.req as SourceRequest;
  if (req.op === "sample") useSample();
  else if (req.op === "replay") void useReplay(req.dir);
  else if (req.op === "live") void useLive(req.venue, req.category);
});

/** The replay bar here drives the primary window's replay (in another window). */
let remoteReplay: RemoteReplay | null = null;
function attachReplayBar(f: DataFeed): void {
  remoteReplay?.dispose();
  remoteReplay = null;
  if (f instanceof ReplayFeed) replayBar.attach(f);
  else if (f instanceof RemoteFeed && f.replay) replayBar.attach((remoteReplay = new RemoteReplay(f, (c) => win.post({ t: "replay-cmd", cmd: c }))));
  else replayBar.attach(null);
}

/** The replay the charts show, here or in the primary window. */
const replayControl = (): ReplayControl | null => (feed instanceof ReplayFeed ? feed : remoteReplay);

win.on("replay-cmd", (m) => {
  const f = feed;
  if (!win.primary || !(f instanceof ReplayFeed)) return;
  const c = m.cmd as ReplayCmd;
  if (c.op === "play") f.play();
  else if (c.op === "pause") f.pause();
  else if (c.op === "speed") f.setSpeed(c.arg);
  else if (c.op === "seek") seekReplay(c.arg);
  else if (c.op === "exit") useSample();
});

/**
 * The primary window switched source (its feed host says so): follow it. Live sources come
 * from the core in this window too; sample data and replays from the primary window.
 */
let followTimer: ReturnType<typeof setTimeout> | null = null;
let following: Promise<void> = Promise.resolve();
function followSource(): void {
  if (win.primary) return;
  if (followTimer) clearTimeout(followTimer);
  followTimer = setTimeout(() => {
    following = following.then(followOnce).catch((e) => console.error(e));
  }, 200);
}
async function followOnce(): Promise<void> {
  if (win.primary) return;
  const saved = loadSavedSource();
  if (saved.kind === "live" && saved.venue && inDesktopApp()) {
    if (!(feed instanceof LiveFeed && feed.venue.id === saved.venue)) {
      const live = await makeLiveFeed(saved.venue, saved.category, tauriTransport(), false).catch(() => null);
      if (!live) return followRemote();
      if (win.primary) return live.dispose();
      useFeed(live);
    }
    pendingPick?.();
    pendingPick = null;
    return;
  }
  return followRemote();
}
async function followRemote(): Promise<void> {
  try {
    const next = await RemoteFeed.connect(bridge);
    if (win.primary) return next.dispose();
    useFeed(next);
  } catch (e) {
    console.error(e);
  }
}
bridge.addEventListener("message", (e: MessageEvent<{ t: string }>) => {
  if (e.data?.t === "feed") followSource();
});

const replayBar = new ReplayBar(
  document.getElementById("statusbar")!,
  () => state.tz,
  (cursor) => (win.primary ? seekReplay(cursor) : remoteReplay?.seek(cursor)),
  () => (win.primary ? useSample() : remoteReplay?.exit()),
);
attachReplayBar(feed);
new DataSourceMenu(toolbar.badgeElement, { feed: () => feed, symbol: () => workspace.activeSpec.symbol, useSample, useReplay, useLive, openDataKeys: () => appSettings.open("data") });

/** The primary window opens the saved source (sample data until it's ready). */
async function openSavedSource(): Promise<void> {
  const saved = loadSavedSource();
  if (saved.kind === "replay" && saved.dir && inDesktopApp()) {
    const pos = resumeReplayPos(saved.dir);
    await useReplay(saved.dir);
    // The primary window closed during a replay a moment ago: it goes on where it was.
    const f = feed;
    if (pos && f instanceof ReplayFeed) {
      if (pos.cursor > f.start && pos.cursor < f.end) seekReplay(pos.cursor);
      const g = feed as ReplayFeed;
      g.setSpeed(pos.speed);
      if (pos.playing) g.play();
    }
  } else if (saved.kind === "live" && saved.venue && inDesktopApp()) await useLive(saved.venue, saved.category);
  else if (saved.kind === "sample" && !(feed instanceof SampleFeed)) useFeed(new SampleFeed());
}

/** Windows saved to open with this one: migrated pop-outs, an import's other windows. */
function openPending(): void {
  for (const o of migration?.others.splice(0) ?? []) void win.open(o.id, o.bounds);
  let ids: string[] = [];
  try {
    ids = JSON.parse(localStorage.getItem(PENDING_OPEN_KEY) ?? "[]") as string[];
    localStorage.removeItem(PENDING_OPEN_KEY);
  } catch {
    /* ignore */
  }
  for (const id of Array.isArray(ids) ? ids : []) if (typeof id === "string" && loadWindow(id)) void win.open(id);
}

if (win.primary && feedHost) {
  void openSavedSource();
  openPending();
} else if (win.primary) {
  // It became the primary window while starting (the one before it closed meanwhile).
  setTimeout(() => void becomePrimary(), 0);
}

/**
 * This window is the primary one now (the one before it closed): it opens the source itself
 * (a replay goes on where it was), serves the others, and checks alerts.
 */
win.onPrimary(() => void becomePrimary());
async function becomePrimary(): Promise<void> {
  if (followTimer) clearTimeout(followTimer);
  await following;
  const saved = loadSavedSource();
  const keepLive = feed instanceof LiveFeed && saved.kind === "live" && feed.venue.id === saved.venue;
  if (!keepLive && !(feed instanceof SampleFeed && saved.kind === "sample")) useFeed(new SampleFeed());
  feedHost = makeHost(feed);
  feedHost.setFeed(feed);
  alerts.start();
  if (!keepLive) await openSavedSource();
  openPending();
}

// Refresh open/closed status once a minute (another window's live feed: every 2 s, no status events come).
setInterval(refreshToolbar, 60_000);
setInterval(() => feed instanceof RemoteFeed && feed.live && refreshToolbar(), 2000);
refreshToolbar();

// Detect whether we're inside the desktop app or a plain browser.
async function detectRuntime(): Promise<void> {
  if (!inDesktopApp()) {
    statusbar.setRuntime("Browser preview");
    return;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const info = await invoke<{ version: string; feed: string }>("core_info");
    statusbar.setRuntime(`Desktop v${currentVersion() ?? info.version}`);
  } catch {
    statusbar.setRuntime("Desktop");
  }
}
void detectRuntime();

// ---------------------------------------------------------------- settings, shortcuts, palette

// AI apps (MCP): tools run on what a window shows (the core sends requests to the focused one).
const mcp = new McpConnection({ workspace, source: () => (feed instanceof ReplayFeed || (feed instanceof RemoteFeed && feed.replay) ? "replay" : feed.isSample ? "sample" : "live"), feedSymbols: () => feed.symbols ?? null, alerts: () => alerts, tz: () => state.tz });
void mcp.init();

// The AI panel: a chat beside the charts, on the user's own API key, using the same tools.
const aiPanel = new AiPanel({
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
document.getElementById("workarea")!.insertBefore(aiPanel.root, chartPanel.root);
chartPanel.button.after(aiPanel.button);

// ---------------------------------------------------------------- alerts

/**
 * The rules, in every window. Only the primary window checks them (more would fire twice);
 * it sends the others their statuses and what fired.
 */
const alerts = new AlertEngine({
  hub: () => workspace.seriesHub,
  feed: () => feed,
  tz: () => state.tz,
  drawing: (sym, id) => drawingStore.find(sym, id),
  notify: (title, body) => {
    if (!inDesktopApp()) return;
    void import("@tauri-apps/api/core").then(({ invoke }) => invoke("alert_notify", { title, body })).catch(() => {});
  },
});

const alertDialog = new AlertDialog({
  engine: alerts,
  chart: () => workspace.activeChart,
  symbols: () => feed.symbols ?? null,
  tz: () => state.tz,
  onDelete: (r) => deletedToast(alerts, r),
});

const alertPanel = new AlertPanel({
  engine: alerts,
  create: () => newAlert(),
  edit: (r) => alertDialog.open(r, false),
  showSymbol: (sym) => {
    if (workspace.activeSpec.symbol !== sym) workspace.setSymbol(sym);
  },
});
document.getElementById("workarea")!.insertBefore(alertPanel.root, chartPanel.root);
chartPanel.button.after(alertPanel.button);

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
drawingUi.alert = drawingAlert;
drawingUi.canAlert = (d) => !!ALERT_DRAWINGS[d.tool];

/** Alert lines and bells on every chart. */
const ALERTS_KEY = "b3ar-charts:alerts";
const alertVisualKeys = new WeakMap<object, string>();
function refreshAlertVisuals(): void {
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

// Changed in another window: the time zone, the alert rules.
window.addEventListener("storage", (e) => {
  if (e.key === TZ_KEY) {
    const tz = loadTz();
    if (tz !== state.tz) applyTz(tz);
  } else if (e.key === ALERTS_KEY) alerts.reload();
});

const firedToast = (text: string) => toast(`🔔 ${text}`, "ok", 9000, { label: "Log", run: () => alertPanel.showLog() });
{
  alerts.onChange(refreshAlertVisuals);
  alerts.onFire((rule, ev) => {
    if (rule.sound !== "none") playSound(rule.sound);
    const named = rule.name !== autoName(rule) && !ev.message.includes(rule.name);
    const text = `${named ? `${rule.name}: ` : ""}${ev.message}`;
    firedToast(text);
    win.post({ t: "alert-fired", text });
  });
  // Fired in the primary window: the toast shows in every window (the sound plays once).
  win.on("alert-fired", (m) => {
    if (!alerts.checking) firedToast(String(m.text ?? ""));
  });
  // The statuses ("waiting for data", "armed") come from the window that checks.
  setInterval(() => {
    if (alerts.checking) win.post({ t: "alert-status", all: alerts.statusSnapshot() });
  }, 2000);
  win.on("alert-status", (m) => alerts.setStatuses((m.all ?? {}) as Parameters<typeof alerts.setStatuses>[0]));
  // Browsers only let sound play after a click or key press.
  const unlock = () => {
    unlockAudio();
    window.removeEventListener("pointerdown", unlock, true);
    window.removeEventListener("keydown", unlock, true);
  };
  window.addEventListener("pointerdown", unlock, true);
  window.addEventListener("keydown", unlock, true);
  if (win.primary) alerts.start();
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
  exportSettings: () => void exportSettings(flushAll),
  importSettings: (file) =>
    void importSettings(
      file,
      () => {
        // The other windows close without saving: the import has the windows to open.
        frozen = true;
        win.post({ t: "win-close" });
      },
      (data) => adaptImport(data, win.id),
    ),
});

/** Every window saves now (for an export). */
async function flushAll(): Promise<void> {
  win.post({ t: "win-flush" });
  saveNow();
  await new Promise((r) => setTimeout(r, 400));
}
win.on("win-flush", () => saveNow());
win.on("win-close", () => {
  frozen = true;
  void win.close();
});

// Keys changed: an open keyed source reconnects in the core; reload its symbols and history here.
const massiveTiming = () => {
  const t = dataSetting("massive", "timing") || "realtime";
  for (const id of ["massive", "massive-futures"]) setVenueTiming(id, t === "realtime" ? "realtime" : "delayed");
};
void loadDataKeys().then(massiveTiming);
onDataKeysChange(massiveTiming);
// Keys saved in one window: the others load them too.
let keysFromPeer = false;
onDataKeysChange(() => {
  if (!keysFromPeer) win.post({ t: "data-keys" });
});
win.on("data-keys", () => {
  keysFromPeer = true;
  void reloadDataKeys().finally(() => (keysFromPeer = false));
});
onDataKeysChange(() => {
  if (!(feed instanceof LiveFeed) || !feed.venue.key) return;
  const live = feed;
  void loadVenueSymbols(live.venue, tauriTransport(), () => refreshToolbar());
  live.reloadAll();
});

const whatsNew = new WhatsNew();
if (win.primary) setTimeout(() => whatsNew.checkOnStart(), 900);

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
  { id: "chartscript", label: "Chartscript editor (write your own indicators)", group: "Charts", defaults: ["Alt+E"], run: () => chartscriptEditor.toggle(), keywords: "code script pine custom indicator editor program" },
  { id: "edit-layout", label: "Edit layout (move charts, copy indicators)", group: "Charts", defaults: ["Ctrl+Shift+E"], run: () => layoutEditor?.toggle(), keywords: "rearrange swap move copy indicators charts arrange" },
  { id: "ai-panel", label: "AI panel (chat with Claude, Gemini or ChatGPT)", group: "General", defaults: ["Alt+I"], run: () => aiPanel.toggle(), keywords: "ai assistant chat claude gemini chatgpt gpt agent" },
  { id: "alert-add", label: "Add alert…", group: "General", defaults: ["Alt+A"], run: () => newAlert(), keywords: "alert alarm notify notification price bell" },
  { id: "alerts-panel", label: "Alerts panel (list and log)", group: "General", defaults: ["Alt+Shift+A"], run: () => alertPanel.toggle(), keywords: "alerts alarm log history bell" },
  { id: "ai-connections", label: "AI apps (MCP connections)…", group: "General", defaults: [], run: () => appSettings.open("ai"), keywords: "claude codex gemini cursor mcp agent assistant ai connect" },
  { id: "example-layouts", label: "Add example layout", group: "General", defaults: [], run: addExampleLayouts, keywords: "starter template sample demo tour tabs order flow footprint" },
  { id: "whats-new", label: "What's new (release notes)", group: "General", defaults: [], run: () => whatsNew.open(), keywords: "changelog release notes update version" },
  { id: "debug", label: "Debug overlay (FPS, indicator cost)", group: "General", defaults: ["Ctrl+Shift+D"], run: () => debugState.toggle(), keywords: "performance fps" },
  { id: "export", label: "Export settings…", group: "General", defaults: [], run: () => void exportSettings(flushAll), keywords: "backup save" },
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
{
  actions.push(
    { id: "window-new", label: "New window", group: "Windows", defaults: ["Ctrl+Shift+N"], run: () => void newWindow(), keywords: "monitor window open screen" },
    { id: "window-reopen", label: "Reopen closed window", group: "Windows", defaults: ["Ctrl+Shift+T"], run: () => void reopenClosed(), enabled: () => closedWindows().length > 0, keywords: "restore undo close window" },
    { id: "window-close", label: "Close window", group: "Windows", defaults: ["Ctrl+Shift+W"], run: () => void win.close(), keywords: "window" },
    { id: "windows-clear", label: "Clear closed windows", group: "Windows", defaults: [], run: clearClosed, enabled: () => closedWindows().length > 0, keywords: "forget closed windows" },
    { id: "quit", label: "Quit FutureCharts", group: "Windows", defaults: ["Ctrl+Q"], run: () => void win.quit(), enabled: () => inTauri(), keywords: "exit close app" },
    { id: "tab-new", label: "New layout tab", group: "Layout tabs", defaults: ["Ctrl+T"], run: () => newTab() },
    { id: "tab-next", label: "Next layout tab", group: "Layout tabs", defaults: ["Ctrl+PageDown"], run: () => cycleTab(1) },
    { id: "tab-prev", label: "Previous layout tab", group: "Layout tabs", defaults: ["Ctrl+PageUp"], run: () => cycleTab(-1) },
    { id: "tab-rename", label: "Rename layout tab", group: "Layout tabs", defaults: ["F2"], run: () => tabBar.rename(state.activeTab) },
    { id: "tab-duplicate", label: "Duplicate layout tab", group: "Layout tabs", defaults: [], run: () => duplicateTab(state.activeTab) },
    { id: "tab-window", label: "Move layout tab to a new window", group: "Layout tabs", defaults: [], run: () => void moveTabToWindow(state.activeTab, null), enabled: () => state.tabs.length > 1, keywords: "monitor window detach pop out" },
    { id: "tab-close", label: "Close layout tab", group: "Layout tabs", defaults: [], run: () => closeTab(state.activeTab), enabled: () => state.tabs.length > 1 },
    {
      id: "replay-play",
      label: "Replay: play / pause",
      group: "Replay",
      defaults: ["Space"],
      enabled: () => !!replayControl(),
      run: () => {
        const f = replayControl();
        if (f?.playing) f.pause();
        else f?.play();
      },
    },
  );
}
for (const t of TOOLS) actions.push({ id: `tool:${t.id}`, label: t.name, group: "Drawing tools", defaults: t.hotkey ? [t.hotkey] : [], run: () => drawToolbar.pickTool(t.id), keywords: "draw drawing tool" });
keymap.register(...actions);
keymap.onChange(refreshIconTitles);

function cycleTab(d: number): void {
  const list = state.tabs;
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
  {
    for (const t of state.tabs) out.push({ id: `tab:${t.id}`, label: `Go to layout tab: ${t.name}`, hint: "Layout tabs", keywords: "tab layout switch", run: () => switchTab(t.id) });
    for (const p of win.peers()) {
      out.push({ id: `win:${p.id}`, label: `Go to window: ${p.title || "Untitled window"}`, hint: "Windows", keywords: "window switch focus monitor", run: () => void win.focus(p.id) });
      for (const t of p.tabs) if (t.name !== p.title) out.push({ id: `win:${p.id}:${t.id}`, label: `Go to window: ${p.title} · ${t.name}`, hint: "Windows", keywords: "window tab switch", run: () => void win.focus(p.id) });
      out.push({ id: `move:${p.id}`, label: `Move layout tab to window: ${p.title || "Untitled window"}`, hint: "Layout tabs", keywords: "move tab window", run: () => void moveTabToWindow(state.activeTab, p.id) });
    }
    for (const c of closedWindows()) out.push({ id: `reopen:${c.id}`, label: `Reopen closed window: ${windowName(c)}`, hint: `${c.tabs.length} tab${c.tabs.length === 1 ? "" : "s"} · ${ago(c.closedAt)}`, keywords: "reopen restore closed window", run: () => void reopenClosed(c.id) });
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
    return chartscriptEditor.debug;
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
  win,
  switchTab,
  newTab,
  newWindow,
  moveTabToWindow,
  reopenClosed,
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

// Startup is done: the desktop app shows this window (the first one: and closes the splash screen).
if (inDesktopApp()) void import("@tauri-apps/api/core").then(({ invoke }) => invoke("app_ready")).catch(() => {});
