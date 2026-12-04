/**
 * Appearance: dark theme presets (Basic, Terminal, Modern) that color the app
 * and the charts, optional color overrides, and text sizes. Saved to
 * localStorage and applied as CSS variables plus the chart theme.
 */
import { DARK, rgbOf, setChartTheme, type ChartTheme } from "../chart/theme";

export interface ThemeColors {
  /** Chart and app background. */
  background: string;
  /** Toolbars, menus, dialogs. */
  panel: string;
  border: string;
  grid: string;
  text: string;
  /** Secondary text, labels. */
  muted: string;
  accent: string;
  up: string;
  down: string;
  /** Line charts and blue indicator lines. */
  line: string;
  /** Neutral / mixed readings in oscillators. */
  neutral: string;
  /** Signal lines and strong highlights. */
  highlight: string;
  crosshair: string;
}

export interface ThemePreset {
  id: string;
  name: string;
  desc: string;
  colors: ThemeColors;
  font: string;
}

const SANS = `-apple-system, BlinkMacSystemFont, "Trebuchet MS", Roboto, Ubuntu, sans-serif`;

export const THEME_PRESETS: ThemePreset[] = [
  {
    id: "basic",
    name: "Basic",
    desc: "The standard dark look: navy, teal and red.",
    font: SANS,
    colors: {
      background: "#131722",
      panel: "#1e222d",
      border: "#2a2e39",
      grid: "#212530",
      text: "#d1d4dc",
      muted: "#787b86",
      accent: "#2962ff",
      up: "#26a69a",
      down: "#ef5350",
      line: "#2962ff",
      neutral: "#9d4edd",
      highlight: "#ffc107",
      crosshair: "#758696",
    },
  },
  {
    id: "terminal",
    name: "Terminal",
    desc: "Old-style terminal: phosphor green and brown on black, monospace text.",
    font: `Consolas, "Lucida Console", "DejaVu Sans Mono", "Courier New", monospace`,
    colors: {
      background: "#0c0a06",
      panel: "#14110a",
      border: "#2c2416",
      grid: "#1a160d",
      text: "#b7d39b",
      muted: "#7d6e4f",
      accent: "#3ddc5a",
      up: "#3ddc5a",
      down: "#b8733a",
      line: "#e0b050",
      neutral: "#8a7650",
      highlight: "#f2f2d0",
      crosshair: "#6f6245",
    },
  },
  {
    id: "modern",
    name: "Modern",
    desc: "Near-black with bright cyan and bright red.",
    font: `Inter, "Segoe UI", system-ui, sans-serif`,
    colors: {
      background: "#06080d",
      panel: "#0c1018",
      border: "#1a2232",
      grid: "#0f1520",
      text: "#e3eaf5",
      muted: "#63708a",
      accent: "#00e5ff",
      up: "#00e5ff",
      down: "#ff1744",
      line: "#00e5ff",
      neutral: "#888888",
      highlight: "#ffd700",
      crosshair: "#3e4c66",
    },
  },
  {
    id: "cyberpunk",
    name: "Cyberpunk",
    desc: "Cyan and magenta on deep purple-black, yellow highlights.",
    font: `Rajdhani, "Segoe UI", sans-serif`,
    colors: {
      background: "#0a0614",
      panel: "#120a20",
      border: "#2a1840",
      grid: "#170e28",
      text: "#e6dcff",
      muted: "#8a76b0",
      accent: "#00ffff",
      up: "#00ffff",
      down: "#ff00ff",
      line: "#ffff00",
      neutral: "#9932cc",
      highlight: "#ffff00",
      crosshair: "#6a4f90",
    },
  },
  {
    id: "arctic",
    name: "Arctic",
    desc: "Ice blues on midnight navy.",
    font: `"Exo 2", "Segoe UI", sans-serif`,
    colors: {
      background: "#070d16",
      panel: "#0d1622",
      border: "#1c2a3d",
      grid: "#101b2a",
      text: "#e0efff",
      muted: "#6e86a6",
      accent: "#a8d8ff",
      up: "#a8d8ff",
      down: "#4488cc",
      line: "#f0f8ff",
      neutral: "#3a5a8a",
      highlight: "#f0f8ff",
      crosshair: "#4a6688",
    },
  },
  {
    id: "matrix",
    name: "Matrix",
    desc: "Bright and dark green on black, digital monospace text.",
    font: `"Share Tech Mono", Consolas, "Courier New", monospace`,
    colors: {
      background: "#000a03",
      panel: "#021207",
      border: "#0b2a13",
      grid: "#06170b",
      text: "#9dffb0",
      muted: "#2f7a42",
      accent: "#00ff41",
      up: "#00ff41",
      down: "#007a1f",
      line: "#aaffbb",
      neutral: "#1f6b33",
      highlight: "#ffffff",
      crosshair: "#1f5a2e",
    },
  },
  {
    id: "vaporwave",
    name: "Vaporwave",
    desc: "Pink and violet with cyan highlights.",
    font: `Quicksand, "Segoe UI", sans-serif`,
    colors: {
      background: "#0f0718",
      panel: "#170b24",
      border: "#2e1747",
      grid: "#1a0d2b",
      text: "#ffd6f0",
      muted: "#9a6fb8",
      accent: "#ff6b9d",
      up: "#ff6b9d",
      down: "#9b30ff",
      line: "#00ffff",
      neutral: "#6622aa",
      highlight: "#00ffff",
      crosshair: "#7a4f9a",
    },
  },
  {
    id: "infrared",
    name: "Infrared",
    desc: "White up, deep red down, orange highlights.",
    font: `Barlow, "Segoe UI", sans-serif`,
    colors: {
      background: "#0b0606",
      panel: "#140a0a",
      border: "#2e1616",
      grid: "#1a0d0d",
      text: "#f2e6e6",
      muted: "#8a6a6a",
      accent: "#ff6600",
      up: "#ffffff",
      down: "#cc0000",
      line: "#ff6600",
      neutral: "#882200",
      highlight: "#ff6600",
      crosshair: "#7a4a4a",
    },
  },
  {
    id: "ultraviolet",
    name: "Ultraviolet",
    desc: "Violet and purple with green highlights.",
    font: `"Space Grotesk", "Segoe UI", sans-serif`,
    colors: {
      background: "#08040f",
      panel: "#10081c",
      border: "#241338",
      grid: "#140a22",
      text: "#e8d6ff",
      muted: "#7d62a3",
      accent: "#bf00ff",
      up: "#bf00ff",
      down: "#6600aa",
      line: "#00ff00",
      neutral: "#5c0080",
      highlight: "#00ff00",
      crosshair: "#5f4680",
    },
  },
  {
    id: "gold",
    name: "Gold Standard",
    desc: "Gold up, silver down, bronze neutral.",
    font: `"IBM Plex Serif", Georgia, serif`,
    colors: {
      background: "#0c0b07",
      panel: "#15130c",
      border: "#2c2717",
      grid: "#1a170d",
      text: "#f2ead2",
      muted: "#8a7f5f",
      accent: "#ffd700",
      up: "#ffd700",
      down: "#b0b0b0",
      line: "#ffffff",
      neutral: "#cd7f32",
      highlight: "#ffffff",
      crosshair: "#6f6545",
    },
  },
];

export const COLOR_LABELS: Record<keyof ThemeColors, string> = {
  background: "Background",
  panel: "Panels and menus",
  border: "Borders",
  grid: "Grid lines",
  text: "Text",
  muted: "Secondary text",
  accent: "Accent",
  up: "Up / buy",
  down: "Down / sell",
  line: "Lines",
  neutral: "Neutral",
  highlight: "Highlight",
  crosshair: "Crosshair",
};

export interface Appearance {
  preset: string;
  /** Colors changed from the preset. */
  overrides: Partial<ThemeColors>;
  /** Interface text size (px, default 13). */
  uiSize: number;
  /** Chart axis text size (px, default 12). */
  chartSize: number;
}

export const DEFAULT_APPEARANCE: Appearance = { preset: "basic", overrides: {}, uiSize: 13, chartSize: 12 };
export const UI_SIZES = [12, 13, 14, 15, 16];
export const CHART_SIZES = [10, 11, 12, 13, 14];

const KEY = "b3ar-charts:appearance";

export function findPreset(id: string): ThemePreset {
  return THEME_PRESETS.find((p) => p.id === id) ?? THEME_PRESETS[0];
}

export function loadAppearance(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<Appearance> | null;
    if (v && typeof v === "object") {
      return {
        preset: findPreset(String(v.preset ?? "basic")).id,
        overrides: typeof v.overrides === "object" && v.overrides ? v.overrides : {},
        uiSize: UI_SIZES.includes(Number(v.uiSize)) ? Number(v.uiSize) : 13,
        chartSize: CHART_SIZES.includes(Number(v.chartSize)) ? Number(v.chartSize) : 12,
      };
    }
  } catch {
    /* defaults */
  }
  return { ...DEFAULT_APPEARANCE, overrides: {} };
}

function saveAppearance(a: Appearance): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(a));
  } catch {
    /* ignore */
  }
}

/** Preset colors with the user's overrides. */
export function themeColors(a: Appearance): ThemeColors {
  const base = findPreset(a.preset).colors;
  const out = { ...base };
  for (const k of Object.keys(base) as (keyof ThemeColors)[]) {
    const v = a.overrides[k];
    if (typeof v === "string" && /^#[0-9a-f]{6}$/i.test(v)) out[k] = v;
  }
  return out;
}

const mix = (a: string, b: string, t: number): string => {
  const x = rgbOf(a) ?? [0, 0, 0, 1];
  const y = rgbOf(b) ?? [0, 0, 0, 1];
  const h = (k: number) => Math.round(x[k] + (y[k] - x[k]) * t).toString(16).padStart(2, "0");
  return `#${h(0)}${h(1)}${h(2)}`;
};
const withA = (c: string, a: number): string => {
  const v = rgbOf(c) ?? [0, 0, 0, 1];
  return `rgba(${v[0]}, ${v[1]}, ${v[2]}, ${a})`;
};

let current: Appearance = loadAppearance();
const listeners = new Set<() => void>();

export const appearance = (): Appearance => current;

export function onAppearanceChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Applies (and saves) appearance settings: CSS variables for the app, the theme for charts. */
export function setAppearance(a: Appearance, save = true): void {
  current = { ...a, overrides: { ...a.overrides } };
  if (save) saveAppearance(current);
  apply();
  for (const fn of listeners) fn();
}

function apply(): void {
  const a = current;
  const p = findPreset(a.preset);
  const c = themeColors(a);
  const stock = p.id === "basic" && !Object.keys(a.overrides).length;
  const hoverStrong = mix(c.border, c.text, 0.1);
  const root = document.documentElement.style;
  const vars: Record<string, string> = {
    "--bg": c.background,
    "--panel": c.panel,
    "--border": c.border,
    "--text": c.text,
    "--text-strong": c.text,
    "--muted": c.muted,
    "--hover": c.border,
    "--hover-strong": stock ? "#363a45" : hoverStrong,
    "--accent": c.accent,
    "--up": c.up,
    "--down": c.down,
    "--font": p.font,
    "--ui-scale": String(a.uiSize / 13),
  };
  for (const [k, v] of Object.entries(vars)) root.setProperty(k, v);
  document.documentElement.dataset.theme = p.id;
  // Canvas text only uses a web font once it's loaded: redraw the charts when it is.
  if (document.fonts?.load) {
    const fam = p.font;
    void Promise.all([document.fonts.load(`12px ${fam}`), document.fonts.load(`600 12px ${fam}`)]).then(() => {
      if (findPreset(current.preset).font === fam) for (const fn of listeners) fn();
    });
  }
  const chart: ChartTheme = stock
    ? { ...DARK, fontSize: a.chartSize }
    : {
        background: c.background,
        grid: c.grid,
        text: mix(c.text, c.muted, 0.35),
        textStrong: c.text,
        muted: c.muted,
        border: c.border,
        up: c.up,
        down: c.down,
        volumeUp: withA(c.up, 0.35),
        volumeDown: withA(c.down, 0.35),
        line: c.line,
        accent: c.accent,
        neutral: c.neutral,
        highlight: c.highlight,
        crosshair: c.crosshair,
        crosshairLabel: hoverStrong,
        watermark: withA(c.text, 0.06),
        font: p.font,
        fontSize: a.chartSize,
      };
  setChartTheme(chart, !stock);
}

apply();

// Another window (a pop-out) changed the settings: follow it.
window.addEventListener("storage", (e) => {
  if (e.key !== KEY) return;
  current = loadAppearance();
  apply();
  for (const fn of listeners) fn();
});
