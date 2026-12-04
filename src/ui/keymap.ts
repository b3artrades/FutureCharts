/**
 * App-wide keyboard shortcuts. Every action registers here with its default
 * keys; the user can rebind any of them (Settings → Keyboard, or press ?).
 * Custom bindings are saved to localStorage.
 *
 * Key combos are written "Ctrl+Shift+D", "Alt+Enter", "?" — letters and digits
 * by physical key (so Alt combos work on any layout), symbols as typed.
 */
export interface Action {
  id: string;
  label: string;
  group: string;
  /** Default key combos (may be empty). */
  defaults: string[];
  run(): void;
  /** False lets the key through (the action doesn't apply right now). */
  enabled?(): boolean;
  /** Also runs while a dialog is open or a text field has focus. */
  anywhere?: boolean;
  /** Extra words the command palette matches. */
  keywords?: string;
  /** Hidden from the command palette. */
  noPalette?: boolean;
}

const KEY = "b3ar-charts:keymap";
const MODS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "OS"]);
const NAMES: Record<string, string> = { " ": "Space", ArrowUp: "Up", ArrowDown: "Down", ArrowLeft: "Left", ArrowRight: "Right", Esc: "Escape" };

/** Combo string for a key event, or null for a lone modifier. */
export function comboOf(e: KeyboardEvent): string | null {
  if (MODS.has(e.key)) return null;
  let key: string;
  let shiftInKey = false;
  if (/^Key[A-Z]$/.test(e.code)) key = e.code.slice(3);
  else if (/^Digit\d$/.test(e.code)) key = e.code.slice(5);
  else if (NAMES[e.key]) key = NAMES[e.key];
  else if (e.key.length === 1) {
    // A symbol: the typed character already says whether Shift was down ("?" vs "/").
    key = e.key.toUpperCase();
    shiftInKey = true;
  } else key = e.key;
  const parts: string[] = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey && !shiftInKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

/** Normalizes a written combo ("alt+shift+r" → "Alt+Shift+R"). */
export function normalizeCombo(c: string): string {
  const parts = c.split("+").map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return "";
  const key = parts.pop()!;
  const mods = new Set(parts.map((p) => p.toLowerCase()));
  const out: string[] = [];
  if (mods.has("ctrl") || mods.has("cmd") || mods.has("meta")) out.push("Ctrl");
  if (mods.has("alt")) out.push("Alt");
  if (mods.has("shift")) out.push("Shift");
  out.push(key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1));
  return out.join("+");
}

const isTyping = (t: EventTarget | null): boolean => {
  const el = t as HTMLElement | null;
  // The Chartscript editor takes its own keys (it doesn't always type into a textarea).
  return !!el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || el.isContentEditable || !!el.closest?.(".cs-panel"));
};

class Keymap {
  private actions = new Map<string, Action>();
  private custom: Record<string, string[]> = {};
  private index = new Map<string, string>();
  private listeners = new Set<() => void>();
  /** While the shortcut editor records a combo, keys aren't run. */
  recording = false;

  constructor() {
    this.load();
    window.addEventListener("keydown", (e) => this.onKey(e), true);
    window.addEventListener("storage", (e) => {
      if (e.key === KEY) {
        this.load();
        this.reindex();
      }
    });
  }

  register(...list: Action[]): void {
    for (const a of list) this.actions.set(a.id, { ...a, defaults: a.defaults.map(normalizeCombo).filter(Boolean) });
    this.reindex();
  }

  get(id: string): Action | undefined {
    return this.actions.get(id);
  }

  all(): Action[] {
    return [...this.actions.values()];
  }

  /** Current keys of an action. */
  keys(id: string): string[] {
    return this.custom[id] ?? this.actions.get(id)?.defaults ?? [];
  }

  isCustom(id: string): boolean {
    return id in this.custom;
  }

  /** Action currently bound to a combo. */
  actionFor(combo: string): Action | undefined {
    const id = this.index.get(combo);
    return id ? this.actions.get(id) : undefined;
  }

  /**
   * Binds `combo` to an action (replacing its keys), or clears its keys when
   * `combo` is null. Another action that had the combo loses it; its id is returned.
   */
  bind(id: string, combo: string | null): string | null {
    let taken: string | null = null;
    if (combo) {
      const other = this.index.get(combo);
      if (other && other !== id) {
        this.custom[other] = this.keys(other).filter((k) => k !== combo);
        taken = other;
      }
    }
    this.custom[id] = combo ? [combo] : [];
    this.save();
    return taken;
  }

  reset(id?: string): void {
    if (id) delete this.custom[id];
    else this.custom = {};
    this.save();
  }

  run(id: string): void {
    const a = this.actions.get(id);
    if (a && (!a.enabled || a.enabled())) a.run();
  }

  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private onKey(e: KeyboardEvent): void {
    if (this.recording || e.repeat || e.isComposing) return;
    const combo = comboOf(e);
    if (!combo) return;
    const a = this.actionFor(combo);
    if (!a) return;
    // Layout editing has its own keys (Enter, Esc, Ctrl+Z); only its own toggle goes through.
    if (document.body.classList.contains("layout-editing") && a.id !== "edit-layout") return;
    if (!a.anywhere) {
      if (isTyping(e.target)) return;
      if (document.querySelector(".modal-backdrop:not(.hidden), .palette:not(.hidden)")) return;
    }
    if (a.enabled && !a.enabled()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    a.run();
  }

  private reindex(): void {
    this.index.clear();
    for (const a of this.actions.values()) for (const k of this.keys(a.id)) if (!this.index.has(k)) this.index.set(k, a.id);
    for (const fn of this.listeners) fn();
  }

  private load(): void {
    try {
      const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
      this.custom = {};
      for (const [k, list] of Object.entries(v)) if (Array.isArray(list)) this.custom[k] = list.map(String).map(normalizeCombo).filter(Boolean);
    } catch {
      this.custom = {};
    }
  }

  private save(): void {
    try {
      localStorage.setItem(KEY, JSON.stringify(this.custom));
    } catch {
      /* ignore */
    }
    this.reindex();
  }
}

export const keymap = new Keymap();

/** Combo as shown to the user. */
export const showCombo = (c: string): string => c.replace(/\+/g, " + ").replace("Escape", "Esc");
