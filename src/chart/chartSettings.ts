/** Per-chart display settings (right-click → Settings). */
export interface ChartSettings {
  /** Best bid / ask lines with price-axis tags. */
  bidAsk: boolean;
  /** Time left in the bar, under the last-price tag. */
  countdown: boolean;
  watermark: boolean;
  /** Opacity in %, or null for the theme's default. */
  watermarkOpacity: number | null;
  vGrid: boolean;
  vGridOpacity: number | null;
  hGrid: boolean;
  hGridOpacity: number | null;
  /** ETH: the full Globex session. RTH: regular hours only (09:30-16:00 ET). */
  session: "ETH" | "RTH";
}

export const FACTORY_CHART_SETTINGS: ChartSettings = {
  bidAsk: false,
  countdown: true,
  watermark: true,
  watermarkOpacity: null,
  vGrid: true,
  vGridOpacity: null,
  hGrid: true,
  hGridOpacity: null,
  session: "ETH",
};

const KEY = "b3ar-charts:chart-defaults";

/** Settings new charts start with (saved with "Save as default"). */
export function defaultChartSettings(): ChartSettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<ChartSettings> | null;
    if (v && typeof v === "object") return { ...FACTORY_CHART_SETTINGS, ...v };
  } catch {
    /* factory */
  }
  return { ...FACTORY_CHART_SETTINGS };
}

export function saveDefaultChartSettings(s: ChartSettings | null): void {
  try {
    if (s) localStorage.setItem(KEY, JSON.stringify(s));
    else localStorage.removeItem(KEY);
  } catch {
    /* ignore */
  }
}
