/**
 * Where Chartscript files live. In the desktop app: `.ts` files in the app data folder's
 * `scripts` directory (see src-tauri/src/scripts.rs), each save keeping the previous version.
 * In a plain browser (development, tests): this browser's local storage, same behavior.
 */

export interface ScriptFile {
  id: string;
  /** Last modified, unix ms. */
  modified: number;
}

export interface ScriptStore {
  readonly kind: "files" | "browser";
  list(): Promise<ScriptFile[]>;
  read(id: string): Promise<string>;
  /** Saves; the text it replaces goes into the history. Returns the new modified time. */
  write(id: string, code: string): Promise<number>;
  remove(id: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Saved versions, newest first (unix ms). */
  history(id: string): Promise<number[]>;
  readVersion(id: string, ts: number): Promise<string>;
  /** The folder the files are in (desktop app), for showing the user. */
  folder(): Promise<string | null>;
}

/** Script ids are file names: lowercase letters, digits, - and _. */
export function toId(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "script"
  );
}

const inTauri = () => "__TAURI_INTERNALS__" in window;

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

const fileStore: ScriptStore = {
  kind: "files",
  list: () => call<ScriptFile[]>("scripts_list"),
  read: (id) => call<string>("script_read", { id }),
  write: (id, code) => call<number>("script_write", { id, code }),
  remove: (id) => call<void>("script_remove", { id }),
  rename: (from, to) => call<void>("script_rename", { from, to }),
  history: (id) => call<number[]>("script_history", { id }),
  readVersion: (id, ts) => call<string>("script_read_version", { id, ts }),
  folder: () => call<string>("scripts_folder"),
};

// ---------------------------------------------------------------- browser fallback

const KEY = "b3ar-charts:scripts";
const KEEP = 50;
interface Saved {
  code: string;
  modified: number;
  history: { ts: number; code: string }[];
}

function load(): Record<string, Saved> {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, Saved>;
  } catch {
    return {};
  }
}
function save(all: Record<string, Saved>): void {
  localStorage.setItem(KEY, JSON.stringify(all));
}

const browserStore: ScriptStore = {
  kind: "browser",
  list: async () =>
    Object.entries(load())
      .map(([id, s]) => ({ id, modified: s.modified }))
      .sort((a, b) => a.id.localeCompare(b.id)),
  read: async (id) => {
    const s = load()[id];
    if (!s) throw new Error(`Can't read ${id}: no such script`);
    return s.code;
  },
  write: async (id, code) => {
    const all = load();
    const old = all[id];
    if (old && old.code === code) return old.modified;
    const now = Date.now();
    const history = old ? [{ ts: now, code: old.code }, ...old.history].slice(0, KEEP) : [];
    all[id] = { code, modified: now, history };
    save(all);
    return now;
  },
  remove: async (id) => {
    const all = load();
    delete all[id];
    save(all);
  },
  rename: async (from, to) => {
    const all = load();
    if (all[to]) throw new Error(`A script named "${to}" already exists`);
    if (!all[from]) throw new Error(`No script "${from}"`);
    all[to] = all[from];
    delete all[from];
    save(all);
  },
  history: async (id) => (load()[id]?.history ?? []).map((h) => h.ts),
  readVersion: async (id, ts) => {
    const h = load()[id]?.history.find((x) => x.ts === ts);
    if (!h) throw new Error("No such version");
    return h.code;
  },
  folder: async () => null,
};

export const scriptStore: ScriptStore = inTauri() ? fileStore : browserStore;
