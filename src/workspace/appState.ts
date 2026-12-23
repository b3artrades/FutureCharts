/**
 * Saved layout tabs, one entry per chart window (v2).
 *
 * Every window shows its own layout tabs and writes only its own key, so windows never
 * overwrite each other's saves:
 *
 * - `v2:win:<id>`    a window's tabs and active tab (written by that window)
 * - `v2:closed:<id>` a window closed while others stayed open: Windows → Reopen closed window
 * - `v2:tz`          the time zone (app-wide; windows follow it through the storage event)
 *
 * v1 (one window's tabs, popped-out tabs flagged) moves to v2 once: tabs that weren't popped
 * out stay in the first window, and each popped-out tab gets a window of its own. The v1 entry
 * is left in place, so going back to an older version still finds its layouts.
 */
import { DEFAULT_DISPLAY_TZ } from "../time";
import type { TabState } from "../ui/layoutTabs";
import { newTabId } from "../ui/layoutTabs";
import { DEFAULT_LAYOUT } from "./layouts";
import { DEFAULT_SYNC, type WorkspaceState } from "./workspace";

export const PREFIX = "b3ar-charts:";
export const V1_KEY = `${PREFIX}v1`;
const V0_KEY = `${PREFIX}v0`;
export const TZ_KEY = `${PREFIX}v2:tz`;
/** Set once v1 was moved to v2 (or v2 started fresh). */
export const MIGRATED_KEY = `${PREFIX}v2:migrated`;
/** Windows to open after a settings import (ids), handled by the primary window. */
export const PENDING_OPEN_KEY = `${PREFIX}v2:pending-open`;
const WIN_PREFIX = `${PREFIX}v2:win:`;
const CLOSED_PREFIX = `${PREFIX}v2:closed:`;
/** Closed windows kept for reopening. */
export const MAX_CLOSED = 10;

export const winKey = (id: string) => `${WIN_PREFIX}${id}`;
export const closedKey = (id: string) => `${CLOSED_PREFIX}${id}`;
export const isWinKey = (k: string) => k.startsWith(WIN_PREFIX);
export const winIdOf = (k: string) => k.slice(WIN_PREFIX.length);

export const newWindowId = () => `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/** A window's layout tabs. */
export interface WindowTabs {
  tabs: TabState[];
  activeTab: string;
}

/** Position and size in CSS pixels. */
export interface WinBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ClosedWindow extends WindowTabs {
  id: string;
  closedAt: number;
  bounds?: WinBounds;
}

export const blankWorkspace = (symbol = "MNQ", tf = "2m"): WorkspaceState => ({ layout: DEFAULT_LAYOUT, sizes: {}, slots: [{ symbol, tf }], active: 0, sync: { ...DEFAULT_SYNC } });

export function blankWindow(symbol?: string, tf?: string, name = "Layout 1"): WindowTabs {
  const id = newTabId();
  return { tabs: [{ id, name, workspace: blankWorkspace(symbol, tf) }], activeTab: id };
}

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

function write(key: string, v: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(v));
    return true;
  } catch {
    return false;
  }
}

/** Valid tabs only, each with every workspace field; pop-out flags from v1 dropped. */
export function cleanTabs(tabs: unknown): TabState[] {
  if (!Array.isArray(tabs)) return [];
  return tabs
    .filter((t): t is TabState => !!t && typeof t === "object" && typeof (t as TabState).id === "string" && !!(t as TabState).workspace)
    .map((t) => {
      const { popped: _p, bounds: _b, ...rest } = t;
      return { ...rest, name: typeof t.name === "string" && t.name ? t.name : "Layout", workspace: { ...blankWorkspace(), ...t.workspace } };
    });
}

function cleanWindow(v: Partial<WindowTabs> | null): WindowTabs | null {
  const tabs = cleanTabs(v?.tabs);
  if (!tabs.length) return null;
  const activeTab = tabs.some((t) => t.id === v?.activeTab) ? String(v!.activeTab) : tabs[0].id;
  return { tabs, activeTab };
}

// ---------------------------------------------------------------- windows

export function loadWindow(id: string): WindowTabs | null {
  return cleanWindow(read<WindowTabs>(winKey(id)));
}

export function saveWindow(id: string, w: WindowTabs): boolean {
  return write(winKey(id), w);
}

export function removeWindow(id: string): void {
  try {
    localStorage.removeItem(winKey(id));
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- time zone

/** Whether `tz` is a time zone this browser knows ("America/New_York"). */
function validTz(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** The app-wide time zone (one saved by hand that isn't valid falls back to the default). */
export function loadTz(): string {
  try {
    const tz = localStorage.getItem(TZ_KEY);
    return tz && validTz(tz) ? tz : DEFAULT_DISPLAY_TZ;
  } catch {
    return DEFAULT_DISPLAY_TZ;
  }
}

export function saveTz(tz: string): void {
  try {
    localStorage.setItem(TZ_KEY, tz);
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------- closed windows

/** Closed windows, newest first. */
export function closedWindows(): ClosedWindow[] {
  const out: ClosedWindow[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k || !k.startsWith(CLOSED_PREFIX)) continue;
      const v = read<ClosedWindow>(k);
      const w = cleanWindow(v);
      if (v && w) out.push({ ...w, id: k.slice(CLOSED_PREFIX.length), closedAt: Number(v.closedAt) || 0, bounds: v.bounds });
    }
  } catch {
    /* storage unavailable */
  }
  return out.sort((a, b) => b.closedAt - a.closedAt);
}

/** Keeps a closed window for reopening (the oldest beyond MAX_CLOSED are dropped). */
export function addClosed(c: ClosedWindow): void {
  if (!c.tabs.length) return;
  write(closedKey(c.id), c);
  for (const old of closedWindows().slice(MAX_CLOSED)) forgetClosed(old.id);
}

/** Removes a closed window from the list and returns it. */
export function takeClosed(id: string): ClosedWindow | null {
  const c = closedWindows().find((x) => x.id === id) ?? null;
  if (c) {
    try {
      localStorage.removeItem(closedKey(id));
    } catch {
      /* ignore */
    }
  }
  return c;
}

/** Drops a closed window for good (with its AI chat). */
export function forgetClosed(id: string): void {
  try {
    localStorage.removeItem(closedKey(id));
    localStorage.removeItem(`${PREFIX}ai-chat:${id}`);
  } catch {
    /* ignore */
  }
}

/** A window's name in menus: its active tab, and how many tabs it has. */
export function windowName(w: WindowTabs): string {
  const t = w.tabs.find((x) => x.id === w.activeTab) ?? w.tabs[0];
  const n = w.tabs.length;
  return `${t?.name ?? "Window"}${n > 1 ? ` (+${n - 1} tab${n > 2 ? "s" : ""})` : ""}`;
}

// ---------------------------------------------------------------- v1 → v2

interface V1State {
  tz: string;
  tabs: TabState[];
  activeTab: string;
}

/** The v1 state (or the v0 single chart, or nothing). */
export function readV1(): V1State | null {
  const saved = read<Partial<V1State> & { workspace?: WorkspaceState }>(V1_KEY);
  if (saved) {
    const tabs = Array.isArray(saved.tabs) ? saved.tabs.filter((t) => t && t.id && t.workspace) : [];
    if (tabs.length) return { tz: typeof saved.tz === "string" ? saved.tz : DEFAULT_DISPLAY_TZ, tabs, activeTab: String(saved.activeTab ?? tabs[0].id) };
    if (saved.workspace) {
      // Before layout tabs (v1.5 and earlier): one workspace becomes the first tab.
      const w = blankWindow();
      w.tabs[0].workspace = { ...w.tabs[0].workspace, ...saved.workspace };
      return { tz: typeof saved.tz === "string" ? saved.tz : DEFAULT_DISPLAY_TZ, ...w };
    }
  }
  // The single-chart settings from v0.
  const v0 = read<{ symbol?: string; tf?: string; tz?: string }>(V0_KEY);
  if (v0) {
    const w = blankWindow(v0.symbol && v0.tf ? v0.symbol : undefined, v0.symbol && v0.tf ? v0.tf : undefined);
    return { tz: v0.tz ?? DEFAULT_DISPLAY_TZ, ...w };
  }
  return null;
}

export interface Migration {
  /** The first window's tabs. */
  first: WindowTabs;
  /** Windows for the tabs that were popped out (already saved), with where they were. */
  others: { id: string; bounds?: WinBounds }[];
  tz: string;
}

/**
 * Splits v1 into windows: tabs that weren't popped out stay together, each popped-out tab
 * gets its own window. Pure (no storage), for the tests.
 */
export function splitV1(v1: V1State, newId: () => string = newWindowId): { first: WindowTabs; others: { id: string; tabs: WindowTabs; bounds?: WinBounds }[] } {
  const all = v1.tabs;
  let stay = all.filter((t) => !t.popped);
  // Every tab was popped out: the first one comes back to this window.
  if (!stay.length) stay = all.slice(0, 1);
  const others = all
    .filter((t) => !stay.includes(t))
    .map((t) => {
      const tabs = cleanTabs([t]);
      return { id: newId(), tabs: { tabs, activeTab: tabs[0].id }, bounds: t.bounds && t.bounds.w > 100 && t.bounds.h > 100 ? t.bounds : undefined };
    });
  const tabs = cleanTabs(stay);
  return { first: { tabs, activeTab: tabs.some((t) => t.id === v1.activeTab) ? v1.activeTab : tabs[0].id }, others };
}

/** Moves v1 to v2 once (null when it was done already, or there's nothing to move). */
export function migrateV1(): Migration | null {
  if (localStorage.getItem(MIGRATED_KEY) !== null) return null;
  const v1 = readV1();
  try {
    localStorage.setItem(MIGRATED_KEY, String(Date.now()));
  } catch {
    /* storage unavailable */
  }
  if (!v1) return null;
  const { first, others } = splitV1(v1);
  for (const o of others) saveWindow(o.id, o.tabs);
  saveTz(v1.tz);
  return { first, others: others.map((o) => ({ id: o.id, bounds: o.bounds })), tz: v1.tz };
}

// ---------------------------------------------------------------- settings import

/**
 * Fits an imported settings file to the window doing the import: the file's first window
 * becomes this one, its other windows open after the reload. A v1 file is migrated again.
 */
export function adaptImport(data: Record<string, string>, thisWindow: string): Record<string, string> {
  const out = { ...data };
  const wins = Object.keys(out)
    .filter(isWinKey)
    .sort((a, b) => (a === winKey("main") ? -1 : b === winKey("main") ? 1 : a.localeCompare(b)));
  if (!wins.length) {
    // An older backup (v1): move it to v2 again on the reload.
    delete out[MIGRATED_KEY];
    return out;
  }
  const [first, ...rest] = wins;
  const firstData = out[first];
  delete out[first];
  out[winKey(thisWindow)] = firstData;
  out[MIGRATED_KEY] = String(Date.now());
  const others = rest.map(winIdOf).filter((id) => id !== thisWindow);
  if (others.length) out[PENDING_OPEN_KEY] = JSON.stringify(others);
  return out;
}
