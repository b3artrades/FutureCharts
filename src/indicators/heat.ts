/**
 * Heatmap colors and drawing, shared by CVD Zones Heatmap Ultra and the order
 * book heatmap. Palettes are the 12 themes from the Pine version (same hex
 * stops). A heatmap is drawn as one image: one pixel per column x row cell,
 * stretched over the bars' x range and the rows' price range, so even
 * 900 columns x 480 rows costs a single drawImage.
 */
import type { DrawEnv } from "../chart/drawIndicators";

export const HEAT_THEMES = ["Thermal", "Infrared", "Molten", "Ice", "Viridis", "Turbo", "Ultraviolet", "Cyberpunk", "Vaporwave", "Toxic", "Aurora", "Sakura"];

const PALETTES: Record<string, string[]> = {
  Infrared: ["#000000", "#20005C", "#7A0A8C", "#C8264A", "#F06B12", "#FFC22B", "#FFFFE8"],
  Molten: ["#0A0000", "#4A0505", "#A3140E", "#E8501A", "#FFB02E", "#FFF6D6"],
  Ice: ["#04143C", "#0B3C6E", "#1268A8", "#29A0C4", "#7FD4E0", "#F2FBFF"],
  Viridis: ["#440154", "#414487", "#2A788E", "#22A884", "#7AD151", "#FDE725"],
  Turbo: ["#30123B", "#4145AB", "#1AE4B6", "#A4FC3C", "#FB8022", "#D23105", "#FFE9D6"],
  Ultraviolet: ["#05001A", "#1E0A5C", "#4B12B8", "#8A2BE2", "#B05CFF", "#6FA8FF", "#2EF0C8", "#39FF14"],
  Cyberpunk: ["#0B0016", "#2B0A3D", "#7A0A6E", "#FF2A6D", "#05D9E8", "#D1F7FF", "#FFFFFF"],
  Vaporwave: ["#0D0221", "#2E1065", "#6B2FA0", "#C774E8", "#FF6AD5", "#94D0FF", "#F2FAFF"],
  Toxic: ["#000A05", "#04331A", "#0B7A3A", "#39D353", "#B8FF3C", "#F4FFD0", "#FFFFFF"],
  Aurora: ["#020617", "#1B1464", "#0E6E8C", "#16C79A", "#A8F05C", "#F9FFD9"],
  Sakura: ["#0D0208", "#3D0A26", "#8C1C55", "#E0457B", "#FF9EBB", "#FFE6EE", "#FFFFFF"],
  Thermal: ["#0A1626", "#0C2440", "#0E3358", "#114470", "#15578C", "#19629C", "#1F6FAD", "#5FA8D8", "#FFE45C", "#FFB21A", "#FF7A00", "#F23C14"],
};

const rgb = (hex: string): [number, number, number] => [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];

/** Color at t (0..1) along a theme, like the Pine rampColor (linear blend between stops). */
export function rampColor(theme: string, t: number): [number, number, number] {
  const pal = (PALETTES[theme] ?? PALETTES.Thermal).map(rgb);
  const x = Math.max(0, Math.min(1, t));
  const n = pal.length - 1;
  const f = x * n;
  const i = Math.min(n - 1, Math.floor(f));
  const w = f - i;
  const a = pal[i];
  const b = pal[i + 1];
  return [Math.round(a[0] + (b[0] - a[0]) * w), Math.round(a[1] + (b[1] - a[1]) * w), Math.round(a[2] + (b[2] - a[2]) * w)];
}

/**
 * RGBA for each of `levels` color steps, like the Pine levelColor: step l sits
 * at t = (l + 0.5) / levels; the lower half fades in (faint levels are more
 * see-through), and `transparency` (0-100) applies on top.
 */
export function levelColors(theme: string, levels: number, transparency: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(levels * 4);
  for (let l = 0; l < levels; l++) {
    const t = (l + 0.5) / levels;
    const op = Math.min(1, t / 0.5);
    const tr = Math.round(100 - (100 - transparency) * op);
    const [r, g, b] = rampColor(theme, t);
    out.set([r, g, b, Math.round(255 * (1 - tr / 100))], l * 4);
  }
  return out;
}

export const cssColor = (c: Uint8ClampedArray, l: number) => `rgba(${c[l * 4]},${c[l * 4 + 1]},${c[l * 4 + 2]},${(c[l * 4 + 3] / 255).toFixed(3)})`;

/** A grid of color levels: cols x rows, level -1 = empty. Column 0 is bar `i0`; row 0 is the lowest (bottom at `lo`). */
export interface LevelGrid {
  i0: number;
  cols: number;
  rows: number;
  lo: number;
  rowH: number;
  level: Int16Array;
}

let scratch: HTMLCanvasElement | null = null;

/** Draws a level grid as one image over its bars and prices. */
export function drawLevelGrid(env: DrawEnv, g: LevelGrid, colors: Uint8ClampedArray): void {
  if (g.cols <= 0 || g.rows <= 0) return;
  const img = new ImageData(g.cols, g.rows);
  const d = img.data;
  for (let r = 0; r < g.rows; r++) {
    const y = g.rows - 1 - r; // image row 0 is the top (highest price)
    for (let c = 0; c < g.cols; c++) {
      const l = g.level[r * g.cols + c];
      if (l < 0) continue;
      const o = (y * g.cols + c) * 4;
      d[o] = colors[l * 4];
      d[o + 1] = colors[l * 4 + 1];
      d[o + 2] = colors[l * 4 + 2];
      d[o + 3] = colors[l * 4 + 3];
    }
  }
  scratch ??= document.createElement("canvas");
  scratch.width = g.cols;
  scratch.height = g.rows;
  scratch.getContext("2d")!.putImageData(img, 0, 0);
  const { ctx, ts } = env;
  const x0 = ts.indexToX(g.i0) - ts.barSpacing / 2;
  const x1 = ts.indexToX(g.i0 + g.cols - 1) + ts.barSpacing / 2;
  const yTop = env.y(g.lo + g.rows * g.rowH);
  const yBot = env.y(g.lo);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, env.top, env.width, env.height);
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(scratch, x0, yTop, x1 - x0, yBot - yTop);
  ctx.restore();
}

/** Color legend in the bottom-left corner: title, swatches, low and high labels. */
export function drawLegend(env: DrawEnv, colors: Uint8ClampedArray, levels: number, title: string, lo: string, hi: string): void {
  const { ctx } = env;
  const n = 16;
  const sw = 12;
  const w = n * sw + 12;
  const h = 50;
  const x = 8;
  const y = env.top + env.height - h - 8;
  ctx.save();
  ctx.fillStyle = "rgba(0,0,0,0.55)";
  ctx.fillRect(x, y, w, h);
  ctx.font = `11px ${env.font}`;
  ctx.fillStyle = "#fff";
  ctx.textBaseline = "top";
  ctx.textAlign = "left";
  ctx.fillText(title, x + 6, y + 5);
  for (let k = 0; k < n; k++) {
    const l = Math.round((k * (levels - 1)) / (n - 1));
    ctx.fillStyle = cssColor(colors, l);
    ctx.fillRect(x + 6 + k * sw, y + 20, sw, 12);
  }
  ctx.fillStyle = "#fff";
  ctx.fillText(lo, x + 6, y + 35);
  ctx.textAlign = "right";
  ctx.fillText(hi, x + w - 6, y + 35);
  ctx.restore();
}

/**
 * Maps a 0..1 value to a color level like the Pine levelOfVal: values at or
 * below the contrast floor are empty (-1); intensity bends the upper half.
 */
export function makeLevelOf(levels: number, contrastPct: number, intensityPct: number): (v: number) => number {
  const gradMin = contrastPct / 200;
  const gamma = Math.pow(2, -intensityPct / 100);
  const KNEE = 0.5;
  return (v: number) => {
    if (!(v > gradMin)) return -1;
    let a = gradMin < 1 ? (v - gradMin) / (1 - gradMin) : 0;
    if (intensityPct !== 0 && a > KNEE) {
      const u = Math.min(1, (a - KNEE) / (1 - KNEE));
      a = KNEE + (1 - KNEE) * Math.pow(u, gamma);
    }
    return Math.min(levels - 1, Math.floor(a * levels));
  };
}
