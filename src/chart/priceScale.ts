/**
 * Vertical mapping between price and pixel y for one pane.
 * In auto mode the range follows the visible bars; dragging the axis or the
 * chart vertically switches to manual mode (double-click the axis to reset).
 */
/** How quickly auto-fit catches up with the bars (ms): mostly there in about 0.2 s. */
const FIT_TAU = 60;

export class PriceScale {
  auto = true;
  min = 0;
  max = 1;
  height = 0;
  marginTop = 0.1;
  marginBottom = 0.1;
  /** Auto-fit glides to a new range instead of jumping (set by the chart from the settings). */
  smooth = false;
  /** The next fit jumps straight there (another symbol or timeframe). */
  snapNext = true;
  /** The range auto-fit is heading for. */
  private goalLo = NaN;
  private goalHi = NaN;
  private lastFit = 0;

  private get drawable(): number {
    return this.height * (1 - this.marginTop - this.marginBottom);
  }

  priceToY(p: number): number {
    return this.height * this.marginTop + ((this.max - p) / (this.max - this.min)) * this.drawable;
  }

  yToPrice(y: number): number {
    return this.max - ((y - this.height * this.marginTop) / this.drawable) * (this.max - this.min);
  }

  /** Autoscale to a data range (only applies in auto mode). */
  fit(lo: number, hi: number, minRange: number): void {
    if (!this.auto || !isFinite(lo) || !isFinite(hi)) return;
    if (hi - lo < minRange) {
      const mid = (hi + lo) / 2;
      lo = mid - minRange / 2;
      hi = mid + minRange / 2;
    }
    const now = performance.now();
    // A frame after a pause counts as one frame, not a long step.
    const dt = this.settling ? Math.min(48, now - this.lastFit) : 16;
    this.lastFit = now;
    this.goalLo = lo;
    this.goalHi = hi;
    // Jump when asked, or when the new range doesn't overlap the old one (nothing to glide over).
    if (!this.smooth || this.snapNext || !(this.max > this.min) || hi < this.min || lo > this.max) {
      this.snapNext = false;
      this.min = lo;
      this.max = hi;
      return;
    }
    const k = 1 - Math.exp(-Math.max(0, dt) / FIT_TAU);
    this.min += (lo - this.min) * k;
    this.max += (hi - this.max) * k;
    // Within a hundredth of a pixel or so: there.
    const eps = (hi - lo) * 2e-4;
    if (Math.abs(this.min - lo) < eps && Math.abs(this.max - hi) < eps) {
      this.min = lo;
      this.max = hi;
    }
  }

  /** Auto-fit is still gliding toward its range (the chart draws another frame). */
  get settling(): boolean {
    return this.auto && (this.min !== this.goalLo || this.max !== this.goalHi) && Number.isFinite(this.goalLo);
  }

  /** Drag on the price axis: positive dy (down) compresses, like TradingView. */
  scaleBy(dyPx: number): void {
    this.auto = false;
    const factor = Math.exp(dyPx * 0.005);
    const mid = (this.max + this.min) / 2;
    const half = ((this.max - this.min) / 2) * factor;
    this.min = mid - half;
    this.max = mid + half;
  }

  panBy(dyPx: number): void {
    this.auto = false;
    const dp = (dyPx / this.drawable) * (this.max - this.min);
    this.min += dp;
    this.max += dp;
  }

  /** Evenly spaced "nice" grid prices that are multiples of the tick size. */
  ticks(tickSize: number, minGapPx = 40): number[] {
    const range = this.yToPrice(0) - this.yToPrice(this.height);
    if (!(range > 0) || this.height <= 0) return [];
    const raw = range / Math.max(1, this.height / minGapPx);
    let step = niceStep(raw);
    if (step < tickSize) step = tickSize;
    else step = Math.round(step / tickSize) * tickSize;
    const top = this.yToPrice(0);
    const bottom = this.yToPrice(this.height);
    const out: number[] = [];
    for (let p = Math.ceil(bottom / step) * step; p <= top; p += step) out.push(p);
    return out;
  }
}

function niceStep(raw: number): number {
  const exp = Math.pow(10, Math.floor(Math.log10(raw)));
  const f = raw / exp;
  const nice = f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10;
  return nice * exp;
}

/** Number of decimals needed to show a tick size (0.25 -> 2). */
export function decimalsFor(tickSize: number): number {
  // Works for tiny ticks too (1e-8 prints in exponent form, so string tricks fail).
  for (let k = 0; k <= 12; k++) {
    const v = tickSize * 10 ** k;
    if (Math.abs(v - Math.round(v)) < 1e-9 * Math.max(1, v)) return k;
  }
  return 12;
}
