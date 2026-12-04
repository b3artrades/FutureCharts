/**
 * Horizontal mapping between bar index and pixel x.
 *
 * Bars are evenly spaced by index (like TradingView), so session gaps and
 * weekends take no room. `rightOffset` is the number of empty bar slots to
 * the right of the last bar; negative means scrolled back into history.
 */
export class TimeScale {
  static readonly MIN_SPACING = 0.5;
  static readonly MAX_SPACING = 400;
  static readonly DEFAULT_SPACING = 7;
  static readonly DEFAULT_RIGHT_OFFSET = 8;

  barSpacing = TimeScale.DEFAULT_SPACING;
  rightOffset = TimeScale.DEFAULT_RIGHT_OFFSET;
  width = 0;
  count = 0;

  /** Center x of bar `i` (css px, relative to the pane). */
  indexToX(i: number): number {
    return this.width - this.barSpacing * 0.5 - (this.count - 1 + this.rightOffset - i) * this.barSpacing;
  }

  /** Fractional bar index at x. */
  xToIndex(x: number): number {
    return this.count - 1 + this.rightOffset - (this.width - this.barSpacing * 0.5 - x) / this.barSpacing;
  }

  /** Visible bar index range, clamped to existing bars. `to < from` when nothing is visible. */
  visibleRange(): { from: number; to: number } {
    const from = Math.max(0, Math.floor(this.xToIndex(0)));
    const to = Math.min(this.count - 1, Math.ceil(this.xToIndex(this.width)));
    return { from, to };
  }

  /** Zooms by `factor`, keeping the bar under `anchorX` in place. */
  zoom(factor: number, anchorX: number): void {
    const idx = this.xToIndex(anchorX);
    const bs = clamp(this.barSpacing * factor, TimeScale.MIN_SPACING, TimeScale.MAX_SPACING);
    this.barSpacing = bs;
    this.rightOffset = (this.width - bs * 0.5 - anchorX) / bs - (this.count - 1) + idx;
    this.clampOffset();
  }

  /** Content follows the mouse: dragging right reveals older bars. */
  pan(dxPx: number): void {
    this.rightOffset -= dxPx / this.barSpacing;
    this.clampOffset();
  }

  /** Called when a bar is appended. Keeps the same bars in view if scrolled back. */
  onBarAppended(): void {
    this.count++;
    if (this.rightOffset < 0) this.rightOffset -= 1;
    this.clampOffset();
  }

  isAtRealtime(): boolean {
    return this.rightOffset >= 0;
  }

  scrollToRealtime(): void {
    this.rightOffset = TimeScale.DEFAULT_RIGHT_OFFSET;
    this.clampOffset();
  }

  clampOffset(): void {
    if (this.width <= 0) return;
    const slots = this.width / this.barSpacing;
    // Keep at least ~20% of the pane showing bars when scrolled far back.
    const min = slots * 0.2 - (this.count - 1) - 0.5;
    // Keep at least a few bars visible when scrolled into the future.
    const max = slots - 5;
    this.rightOffset = clamp(this.rightOffset, Math.min(min, max), max);
  }
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}
