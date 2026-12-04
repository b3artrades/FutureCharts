/**
 * Smooth movement of the time axis: the glide after a flick, eased wheel zoom, and the scroll
 * back to the latest bar. All three run on one frame loop that stops when nothing is moving.
 *
 * Any new input (a press, an immediate zoom) calls `stop()` first, so the chart never moves
 * against the user's hand.
 */
import { TimeScale } from "./timeScale";

/** How quickly a glide slows (ms): the speed falls to about a third after this long. */
const GLIDE_TAU = 325;
/** Below this (px per ms) a glide stops; a flick must be faster than FLING_MIN to start one. */
const GLIDE_STOP = 0.02;
export const FLING_MIN = 0.25;
const FLING_MAX = 6;
/** Wheel zoom catches up with the wheel this quickly (ms). */
const ZOOM_TAU = 55;
const SCROLL_MS = 420;

const easeOut = (k: number) => 1 - (1 - k) ** 3;

export class Kinetic {
  private raf = 0;
  private last = 0;
  private glide: { vx: number; vy: number; panY: ((dy: number) => void) | null } | null = null;
  /** Zoom still to apply, as a log factor, anchored at `zoomAt` (pane x). */
  private zoomLeft = 0;
  private zoomAt = 0;
  private scroll: { from: number; to: number; t0: number } | null = null;

  constructor(
    private readonly ts: TimeScale,
    /** The view moved this frame. */
    private readonly moved: () => void,
  ) {}

  get active(): boolean {
    return !!(this.glide || this.zoomLeft || this.scroll);
  }

  stop(): void {
    this.glide = null;
    this.zoomLeft = 0;
    this.scroll = null;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  /**
   * The chart was let go while moving at `vx` px/ms (and `vy`, applied through `panY` when the
   * price scale moves too). Too slow to count as a flick: nothing happens.
   */
  fling(vx: number, vy: number, panY: ((dy: number) => void) | null): void {
    this.scroll = null;
    const sp = Math.hypot(vx, panY ? vy : 0);
    if (sp < FLING_MIN) return;
    const k = sp > FLING_MAX ? FLING_MAX / sp : 1;
    this.glide = { vx: vx * k, vy: panY ? vy * k : 0, panY };
    this.run();
  }

  /** Adds a wheel step (log zoom factor) to the zoom in progress, anchored at pane x `at`. */
  zoom(logFactor: number, at: number): void {
    this.glide = null;
    this.scroll = null;
    this.zoomLeft += logFactor;
    this.zoomAt = at;
    this.run();
  }

  /** Slides the view to `rightOffset` (TimeScale's). From far back it starts two screens away. */
  scrollTo(rightOffset: number): void {
    this.glide = null;
    this.zoomLeft = 0;
    const ts = this.ts;
    const screen = ts.width / ts.barSpacing;
    let from = ts.rightOffset;
    if (rightOffset - from > screen * 3) from = rightOffset - screen * 2;
    this.scroll = { from, to: rightOffset, t0: performance.now() };
    this.run();
  }

  private run(): void {
    if (this.raf) return;
    this.last = performance.now();
    this.raf = requestAnimationFrame(this.tick);
  }

  private readonly tick = (now: number): void => {
    this.raf = 0;
    // The frame time can be a little before the call that started the loop.
    const dt = Math.min(48, Math.max(0, now - this.last));
    this.last = now;
    const ts = this.ts;

    if (this.glide) {
      const g = this.glide;
      const before = ts.rightOffset;
      ts.pan(g.vx * dt);
      g.panY?.(g.vy * dt);
      const decay = Math.exp(-dt / GLIDE_TAU);
      g.vx *= decay;
      g.vy *= decay;
      // Stops when slow, or when it runs into either end of the data.
      const stuck = dt > 0 && ts.rightOffset === before && !g.vy;
      if (Math.hypot(g.vx, g.vy) < GLIDE_STOP || stuck) this.glide = null;
    }

    if (this.zoomLeft) {
      const spacing = ts.barSpacing;
      let step = this.zoomLeft * (1 - Math.exp(-dt / ZOOM_TAU));
      if (Math.abs(this.zoomLeft - step) < 0.002) step = this.zoomLeft;
      ts.zoom(Math.exp(step), this.zoomAt);
      this.zoomLeft -= step;
      // At the zoom limit there's nothing left to do.
      if (Math.abs(this.zoomLeft) < 1e-9 || (dt > 0 && ts.barSpacing === spacing)) this.zoomLeft = 0;
    }

    if (this.scroll) {
      const s = this.scroll;
      const k = Math.min(1, (now - s.t0) / SCROLL_MS);
      ts.rightOffset = s.from + (s.to - s.from) * easeOut(Math.max(0, k));
      ts.clampOffset();
      if (k >= 1) this.scroll = null;
    }

    this.moved();
    if (this.active) this.raf = requestAnimationFrame(this.tick);
  };
}

/** Tracks a drag's recent positions to tell how fast it was moving when let go. */
export class VelocityTracker {
  private pts: { t: number; x: number; y: number }[] = [];

  add(x: number, y: number, t = performance.now()): void {
    this.pts.push({ t, x, y });
    while (this.pts.length > 2 && t - this.pts[0].t > 100) this.pts.shift();
  }

  /** px/ms over the last ~80 ms; zero if the pointer had stopped before release. */
  velocity(t = performance.now()): { vx: number; vy: number } {
    const p = this.pts;
    if (p.length < 2) return { vx: 0, vy: 0 };
    const b = p[p.length - 1];
    if (t - b.t > 50) return { vx: 0, vy: 0 };
    let a = p[0];
    for (const q of p) if (b.t - q.t <= 80) {
      a = q;
      break;
    }
    const dt = b.t - a.t;
    if (dt < 8) return { vx: 0, vy: 0 };
    return { vx: (b.x - a.x) / dt, vy: (b.y - a.y) / dt };
  }
}
