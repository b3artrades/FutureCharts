/**
 * Drawings per symbol (shared by every chart of that symbol, like TradingView),
 * saved to localStorage. Changes go through the app-wide undo history.
 */
import { history, type Target } from "../history";
import type { Drawing } from "./types";

const KEY = "b3ar-charts:drawings";

type Listener = (symbol: string) => void;

class DrawingStore {
  private data = new Map<string, Drawing[]>();
  private listeners = new Set<Listener>();
  private targets = new Map<string, Target>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Symbols changed here and not saved yet. */
  private dirty = new Set<string>();

  constructor() {
    try {
      const raw = localStorage.getItem(KEY);
      if (raw) for (const [k, v] of Object.entries(JSON.parse(raw) as Record<string, Drawing[]>)) if (Array.isArray(v)) this.data.set(k, v);
    } catch {
      /* corrupt or unavailable */
    }
    // Another window (a pop-out) saved drawings: take its symbols, except ones changed here meanwhile.
    window.addEventListener("storage", (e) => {
      if (e.key !== KEY || !e.newValue) return;
      try {
        const next = JSON.parse(e.newValue) as Record<string, Drawing[]>;
        const syms = new Set([...Object.keys(next), ...this.data.keys()]);
        for (const sym of syms) {
          if (this.dirty.has(sym)) continue;
          const v = Array.isArray(next[sym]) ? next[sym] : [];
          if (JSON.stringify(v) === JSON.stringify(this.list(sym))) continue;
          this.data.set(sym, v);
          for (const fn of this.listeners) fn(sym);
        }
      } catch {
        /* ignore */
      }
    });
  }

  list(symbol: string): Drawing[] {
    return this.data.get(symbol) ?? [];
  }

  find(symbol: string, id: string): Drawing | undefined {
    return this.list(symbol).find((d) => d.id === id);
  }

  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Records the current state of `symbol` for undo; call before a change. */
  checkpoint(symbol: string, label = "Change drawing"): void {
    history.record(this.target(symbol), label);
  }

  private target(symbol: string): Target {
    let t = this.targets.get(symbol);
    if (!t) {
      t = {
        key: `draw:${symbol}`,
        capture: () => JSON.stringify(this.list(symbol)),
        restore: (state) => {
          this.data.set(symbol, JSON.parse(state) as Drawing[]);
          this.changed(symbol);
        },
      };
      this.targets.set(symbol, t);
    }
    return t;
  }

  add(symbol: string, d: Drawing): void {
    this.checkpoint(symbol, "Add drawing");
    this.data.set(symbol, [...this.list(symbol), d]);
    this.changed(symbol);
  }

  remove(symbol: string, id: string): void {
    this.checkpoint(symbol, "Remove drawing");
    this.data.set(symbol, this.list(symbol).filter((d) => d.id !== id));
    this.changed(symbol);
  }

  removeAll(symbol: string): void {
    if (!this.list(symbol).length) return;
    this.checkpoint(symbol, "Remove all drawings");
    this.data.set(symbol, []);
    this.changed(symbol);
  }

  /** Brings a drawing to the front (drawn last, hit first). */
  toFront(symbol: string, id: string): void {
    const l = this.list(symbol);
    const d = l.find((x) => x.id === id);
    if (!d) return;
    this.data.set(symbol, [...l.filter((x) => x !== d), d]);
    this.changed(symbol);
  }

  /** Call after mutating a drawing in place (checkpoint first if it should be undoable). */
  changed(symbol: string): void {
    this.dirty.add(symbol);
    for (const fn of this.listeners) fn(symbol);
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => this.save(), 400);
  }

  private save(): void {
    this.dirty.clear();
    try {
      const raw = localStorage.getItem(KEY);
      // Keep symbols another window saved that this one hasn't touched.
      const merged: Record<string, Drawing[]> = raw ? (JSON.parse(raw) as Record<string, Drawing[]>) : {};
      for (const [k, v] of this.data) merged[k] = v;
      localStorage.setItem(KEY, JSON.stringify(merged));
    } catch {
      /* ignore */
    }
  }
}

export const drawingStore = new DrawingStore();

let idCounter = 0;
export const newDrawingId = () => `d${Date.now().toString(36)}${(idCounter++).toString(36)}`;
