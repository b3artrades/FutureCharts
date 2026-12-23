/**
 * Example layout: what a new install opens with, so a first look shows a few of the app's
 * capabilities (order flow, heatmaps, DOM) on a free live source (Coinbase BTC-USD).
 *
 * starter.json is a Settings → Backup export. To change the examples, arrange layout tabs in
 * the app, export them, and save the file over starter.json. Only the keys in STARTER_KEYS are
 * used, so personal settings in an export (AI chats, alerts, scripts, recent symbols…) are ignored.
 */
import starter from "./starter.json";
import { newTabId, type TabState } from "../ui/layoutTabs";

const PREFIX = "b3ar-charts:";
const STATE_KEY = `${PREFIX}v1`;
/**
 * What a starter file may set: the layout tabs, the theme, the data source, custom intervals, and
 * the Tape / DOM panel (open, which tab, DOM grouping, tape filters). Personal things (AI chats and
 * models, alerts, scripts, shortcuts, recent symbols, cached product lists) are never taken.
 */
const STARTER_KEYS = new Set([STATE_KEY, "appearance", "data-source", "custom-intervals", "ofp-open", "ofp-tab", "dom-group"].map((k) => (k.startsWith(PREFIX) ? k : `${PREFIX}${k}`)));
const allowed = (k: string) => STARTER_KEYS.has(k) || k.startsWith(`${PREFIX}tape-`);

function entries(): [string, string][] {
  const data = (starter as { data?: Record<string, unknown> }).data ?? {};
  return Object.entries(data).filter((e): e is [string, string] => allowed(e[0]) && typeof e[1] === "string");
}

/**
 * True when no layout was ever saved (a new install). Only the layout keys count: other settings
 * can be written before this runs (a theme, a cached symbol list), and they don't mean the user
 * has a layout of their own.
 */
function firstRun(): boolean {
  try {
    if (localStorage.getItem(STATE_KEY) !== null || localStorage.getItem(`${PREFIX}v0`) !== null) return false;
    // Layouts saved per window (v2).
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i)?.startsWith(`${PREFIX}v2:win:`)) return false;
    return localStorage.getItem(`${PREFIX}v2:migrated`) === null;
  } catch {
    return false;
  }
}

/** On a new install, writes the example layouts so the app opens with them. Call before the saved state is read. */
export function applyStarterOnFirstRun(): void {
  if (!firstRun()) return;
  try {
    for (const [k, v] of entries()) localStorage.setItem(k, v);
  } catch {
    /* storage unavailable: the app opens with one blank layout */
  }
}

/** The example layout tabs with new ids, to add next to the user's own (Command palette → Add example layouts). */
export function starterTabs(): TabState[] {
  const raw = entries().find(([k]) => k === STATE_KEY)?.[1];
  if (!raw) return [];
  try {
    const s = JSON.parse(raw) as { tabs?: TabState[] };
    return (s.tabs ?? []).filter((t) => t && t.workspace).map((t) => ({ ...t, id: newTabId(), popped: false }));
  } catch {
    return [];
  }
}
