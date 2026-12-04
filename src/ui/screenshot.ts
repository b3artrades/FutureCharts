/**
 * Chart screenshots: the active chart or the whole layout as a PNG, with a
 * title line (symbol, interval, time), copied to the clipboard so it pastes
 * straight into Discord. Falls back to saving a file when the clipboard
 * refuses.
 */
import type { Chart } from "../chart/chart";
import { chartTheme } from "../chart/theme";
import { saveFile } from "./saveFile";
import { toast } from "./toast";

export interface ShotTarget {
  chart: Chart;
  title: string;
}

const HEADER = 26;

/** Draws the visible text of a DOM subtree (the chart legends) onto a canvas. */
function drawDomText(g: CanvasRenderingContext2D, container: HTMLElement, ox: number, oy: number): void {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = (n.textContent ?? "").replace(/\s+/g, " ");
    if (!text.trim()) continue;
    const el = n.parentElement;
    if (!el || el.closest("button")) continue;
    const st = getComputedStyle(el);
    if (st.visibility === "hidden" || st.display === "none" || Number(st.opacity) === 0) continue;
    range.selectNodeContents(n);
    const rects = range.getClientRects();
    if (!rects.length) continue;
    const r = rects[0];
    if (r.width === 0) continue;
    g.font = `${st.fontStyle} ${st.fontWeight} ${st.fontSize} ${st.fontFamily}`;
    g.fillStyle = st.color;
    g.textBaseline = "middle";
    g.textAlign = "left";
    g.fillText(text, r.left - ox, r.top - oy + r.height / 2);
  }
}

function clock(): string {
  return new Date().toLocaleString(undefined, { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit" });
}

/**
 * Renders charts into one image. `area` is the element the charts are laid out
 * in (whole layout) or null for a single chart.
 */
export function renderShot(targets: ShotTarget[], area: HTMLElement | null): HTMLCanvasElement {
  const th = chartTheme();
  const dpr = window.devicePixelRatio || 1;
  const box = (area ?? targets[0].chart.element).getBoundingClientRect();
  const out = document.createElement("canvas");
  out.width = Math.round(box.width * dpr);
  out.height = Math.round((box.height + HEADER) * dpr);
  const g = out.getContext("2d")!;
  g.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--hover-strong").trim() || th.border;
  g.fillRect(0, 0, out.width, out.height);
  g.scale(dpr, dpr);
  // Title line.
  const panel = getComputedStyle(document.documentElement).getPropertyValue("--panel").trim() || th.background;
  g.fillStyle = panel;
  g.fillRect(0, 0, box.width, HEADER);
  g.font = `600 13px ${th.font}`;
  g.textBaseline = "middle";
  g.fillStyle = th.textStrong;
  const title = targets.length === 1 ? targets[0].title : targets.map((t) => t.title.split(" · ").slice(0, 2).join(" ")).join("  |  ");
  g.fillText(title, 10, HEADER / 2);
  g.font = `12px ${th.font}`;
  g.fillStyle = th.muted;
  g.textAlign = "right";
  g.fillText(`${clock()}  ·  FutureCharts`, box.width - 10, HEADER / 2);
  g.textAlign = "left";
  for (const t of targets) {
    const el = t.chart.element;
    const r = el.getBoundingClientRect();
    const x = r.left - box.left;
    const y = r.top - box.top + HEADER;
    const cv = t.chart.renderNow();
    // Charts are see-through over an animated background: the picture gets the plain color.
    g.fillStyle = th.background;
    g.fillRect(x, y, r.width, r.height);
    g.drawImage(cv, x, y, r.width, r.height);
    const legends = el.querySelector<HTMLElement>(".chart-legends");
    if (legends) {
      g.save();
      g.beginPath();
      g.rect(x, y, r.width, r.height);
      g.clip();
      drawDomText(g, legends, box.left, box.top - HEADER);
      g.restore();
    }
  }
  return out;
}

const toBlob = (c: HTMLCanvasElement) => new Promise<Blob>((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error("Couldn't encode the image"))), "image/png"));

/** Copies the image to the clipboard; saves a file if the clipboard isn't available. */
export async function copyShot(targets: ShotTarget[], area: HTMLElement | null): Promise<void> {
  if (!targets.length) return;
  const canvas = renderShot(targets, area);
  const blob = toBlob(canvas);
  try {
    if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) throw new Error("no clipboard");
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    toast("Chart image copied: paste it into Discord with Ctrl+V");
  } catch {
    await saveShot(targets, area, await blob, "The clipboard isn't available here, so the image was saved instead.");
  }
}

export async function saveShot(targets: ShotTarget[], area: HTMLElement | null, blob?: Blob, note = ""): Promise<void> {
  if (!targets.length) return;
  const b = blob ?? (await toBlob(renderShot(targets, area)));
  const sym = targets[0].title.split(" · ").slice(0, 2).join("-").replace(/[^\w.-]+/g, "");
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const saved = await saveFile(`${sym || "chart"}-${stamp}.png`, b, "PNG image", "png");
  if (saved) toast(note || `Saved ${saved}`);
}
