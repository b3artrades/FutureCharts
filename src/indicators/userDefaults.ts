/**
 * Indicator settings saved as the user's defaults ("Save as default" in the
 * indicator's settings): new copies of the indicator start with them.
 */
import type { Inputs, StyleOverride } from "./types";

const KEY = "b3ar-charts:indicator-defaults";

export interface UserDefault {
  inputs: Inputs;
  styles: Record<string, StyleOverride>;
}

let store: Record<string, UserDefault> = load();

function load(): Record<string, UserDefault> {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Record<string, UserDefault>;
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

function save(): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(store));
  } catch {
    /* ignore */
  }
}

window.addEventListener("storage", (e) => {
  if (e.key === KEY) store = load();
});

export const userDefaults = {
  get(id: string): UserDefault | undefined {
    return store[id];
  },
  set(id: string, d: UserDefault): void {
    store[id] = { inputs: { ...d.inputs }, styles: JSON.parse(JSON.stringify(d.styles)) };
    save();
  },
  clear(id: string): void {
    delete store[id];
    save();
  },
};
