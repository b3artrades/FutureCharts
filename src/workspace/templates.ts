/**
 * Chart templates: a chart's indicators (with their settings and pane sizes),
 * chart type and chart-type settings, saved under a name and applied to any chart.
 */
import type { Inputs, SavedIndicator } from "../indicators/types";

const KEY = "b3ar-charts:chart-templates";

export interface ChartTemplate {
  id: string;
  name: string;
  indicators: SavedIndicator[];
  mainWeight?: number;
  type?: string;
  typeSettings?: Record<string, Inputs>;
}

let list: ChartTemplate[] = load();
const listeners = new Set<() => void>();

function load(): ChartTemplate[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]") as ChartTemplate[];
    return Array.isArray(v) ? v.filter((t) => t && t.id && t.name && Array.isArray(t.indicators)) : [];
  } catch {
    return [];
  }
}

function save(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    /* ignore */
  }
  for (const fn of listeners) fn();
}

window.addEventListener("storage", (e) => {
  if (e.key !== KEY) return;
  list = load();
  for (const fn of listeners) fn();
});

export const chartTemplates = {
  all(): ChartTemplate[] {
    return list;
  },
  /** Saves a template; a template with the same name is replaced. */
  add(t: Omit<ChartTemplate, "id">): ChartTemplate {
    const existing = list.find((x) => x.name.toLowerCase() === t.name.toLowerCase());
    const tpl: ChartTemplate = JSON.parse(JSON.stringify({ ...t, id: existing?.id ?? `tpl${Date.now().toString(36)}` }));
    list = existing ? list.map((x) => (x === existing ? tpl : x)) : [...list, tpl];
    save();
    return tpl;
  },
  remove(id: string): void {
    list = list.filter((t) => t.id !== id);
    save();
  },
  rename(id: string, name: string): void {
    list = list.map((t) => (t.id === id ? { ...t, name } : t));
    save();
  },
  onChange(fn: () => void): () => void {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
};
