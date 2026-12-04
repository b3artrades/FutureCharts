/**
 * Book imbalance strip at the bottom of the order flow panel (under both the Smart Tape
 * and the DOM): the current value on a gauge from ask heavy to bid heavy, its 10-second
 * average, the sizes it compares, and the last few minutes as a line.
 */
import { chartTheme } from "../chart/theme";
import { fmtSmall } from "../orderflow/footprint";
import type { Imbalance } from "../orderflow/bookView";

/** Averaging time of the EMA (s). */
const EMA_S = 10;
/** History shown in the line (s), and how often it's sampled. */
const HISTORY_S = 180;
const SAMPLE_S = 0.5;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

const sign = (v: number) => {
  const a = Math.abs(v).toFixed(2);
  return (a === "0.00" ? "" : v > 0 ? "+" : "−") + a;
};

export class BookImbalanceView {
  readonly root = h("div", "obi hidden");
  private readonly value = h("b", "obi-val");
  private readonly band = h("span", "obi-band");
  private readonly mark = h("div", "obi-mark");
  private readonly emaMark = h("div", "obi-ema");
  private readonly emaText = h("span", "obi-emat");
  private readonly sizes = h("span", "obi-sizes");
  private readonly spark = h("canvas", "obi-spark");
  private ema = NaN;
  private emaAt = 0;
  private hist: { t: number; v: number }[] = [];
  private key = "";

  constructor() {
    const top = h("div", "obi-top");
    top.append(h("span", "obi-title", "Book imbalance"), this.value, this.band);
    const gauge = h("div", "obi-gauge");
    gauge.append(this.emaMark, this.mark);
    const labels = h("div", "obi-labels");
    labels.append(h("span", "obi-ask", "Ask heavy"), this.emaText, this.sizes, h("span", "obi-bid", "Bid heavy"));
    this.root.append(top, gauge, labels, this.spark);
    this.root.title = "Resting bids against asks within the same distance of the mid price: +1 all bids, −1 all asks. The marker is now, the faint one the 10-second average.";
  }

  /** Starts over (another symbol or data source). */
  reset(key: string): void {
    if (key === this.key) return;
    this.key = key;
    this.ema = NaN;
    this.hist = [];
  }

  /** Hides the strip (no order book). */
  hide(): void {
    this.root.classList.add("hidden");
  }

  /** Shows a new reading. `bandText` describes the band ("±0.10%"). */
  update(im: Imbalance | null, bandText: string, nowS = Date.now() / 1000): void {
    this.root.classList.remove("hidden");
    if (!im) {
      this.value.textContent = "–";
      this.value.className = "obi-val";
      this.band.textContent = "waiting for the book";
      return;
    }
    const v = im.value;
    if (this.ema !== this.ema) this.ema = v;
    else this.ema += (1 - Math.exp(-Math.max(0, nowS - this.emaAt) / EMA_S)) * (v - this.ema);
    this.emaAt = nowS;
    const last = this.hist[this.hist.length - 1];
    if (!last || nowS - last.t >= SAMPLE_S) this.hist.push({ t: nowS, v });
    while (this.hist.length && this.hist[0].t < nowS - HISTORY_S) this.hist.shift();

    this.value.textContent = sign(v);
    this.value.className = `obi-val ${v > 0.05 ? "up" : v < -0.05 ? "down" : ""}`;
    this.band.textContent = `within ${bandText} of mid`;
    this.mark.style.left = `${((v + 1) / 2) * 100}%`;
    this.emaMark.style.left = `${((this.ema + 1) / 2) * 100}%`;
    this.emaText.textContent = `avg ${sign(this.ema)}`;
    this.sizes.textContent = `${fmtSmall(im.bid)} / ${fmtSmall(im.ask)}`;
    this.sizes.title = "Bid size / ask size in the band";
    this.drawSpark(nowS);
  }

  private drawSpark(nowS: number): void {
    const cv = this.spark;
    const W = cv.clientWidth;
    const H = cv.clientHeight;
    if (W <= 0 || H <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    const g = cv.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const th = chartTheme();
    const mid = H / 2;
    g.fillStyle = "rgba(128,128,128,0.25)";
    g.fillRect(0, Math.round(mid), W, 1);
    g.font = `9px ${th.font}`;
    g.fillStyle = th.muted;
    g.textBaseline = "top";
    g.fillText("BID", 2, 1);
    g.textBaseline = "bottom";
    g.fillText("ASK", 2, H - 1);
    if (this.hist.length < 2) return;
    const x = (t: number) => W - ((nowS - t) / HISTORY_S) * W;
    const y = (v: number) => mid - v * (mid - 2);
    // Filled toward the zero line: green above (bids), red below (asks).
    for (const [color, clip] of [
      [th.up, (v: number) => Math.max(0, v)],
      [th.down, (v: number) => Math.min(0, v)],
    ] as const) {
      g.beginPath();
      g.moveTo(x(this.hist[0].t), mid);
      for (const s of this.hist) g.lineTo(x(s.t), y(clip(s.v)));
      g.lineTo(x(this.hist[this.hist.length - 1].t), mid);
      g.closePath();
      g.globalAlpha = 0.25;
      g.fillStyle = color;
      g.fill();
    }
    g.globalAlpha = 1;
    g.beginPath();
    this.hist.forEach((s, i) => (i ? g.lineTo(x(s.t), y(s.v)) : g.moveTo(x(s.t), y(s.v))));
    g.strokeStyle = th.text;
    g.lineWidth = 1;
    g.stroke();
  }
}
