/**
 * Animation settings (Settings → Appearance → Animations), saved on this computer and shared
 * with pop-out windows.
 *
 * Everything is off while `enabled` is off, and while Windows' "Animation effects" is off
 * (prefers-reduced-motion) unless `ignoreSystem` says to animate anyway.
 */
export interface MotionSettings {
  /** Master switch. */
  enabled: boolean;
  /** Follow Windows' "Animation effects" (reduce motion) setting. */
  followSystem: boolean;
  /** Animated background behind the charts (each theme has its own). */
  background: boolean;
  /** Background strength, 0–100 (%). */
  bgOpacity: number;
  /** The last-price label glows on each tick. */
  priceFlash: boolean;
  /** New large-trade bubbles pop in with a ripple. */
  bigPrints: boolean;
  /** Clicking a chart sets off a small effect in the theme's background. */
  clicks: boolean;
  /** A flicked chart keeps gliding, then slows to a stop. */
  momentum: boolean;
  /** Wheel zoom, auto-fit and the jump to the latest bar ease instead of snapping. */
  smoothChart: boolean;
  /** Countdown pulse, new-bar highlight, footprint highlights, DOM and tape flashes. */
  liveCues: boolean;
  /** A line sweeps across the charts at the 9:30 ET open and the 16:00 ET close. */
  bell: boolean;
}

export const DEFAULT_MOTION: MotionSettings = { enabled: true, followSystem: true, background: true, bgOpacity: 50, priceFlash: true, bigPrints: true, clicks: true, momentum: true, smoothChart: true, liveCues: true, bell: true };

const KEY = "b3ar-charts:motion";
const listeners = new Set<() => void>();
const reduce = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

function load(): MotionSettings {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null") as Partial<MotionSettings> | null;
    if (v && typeof v === "object") {
      const b = (x: unknown, d: boolean) => (typeof x === "boolean" ? x : d);
      const o = Number(v.bgOpacity);
      return {
        enabled: b(v.enabled, DEFAULT_MOTION.enabled),
        followSystem: b(v.followSystem, DEFAULT_MOTION.followSystem),
        background: b(v.background, DEFAULT_MOTION.background),
        bgOpacity: Number.isFinite(o) ? Math.max(0, Math.min(100, Math.round(o))) : DEFAULT_MOTION.bgOpacity,
        priceFlash: b(v.priceFlash, DEFAULT_MOTION.priceFlash),
        bigPrints: b(v.bigPrints, DEFAULT_MOTION.bigPrints),
        clicks: b(v.clicks, DEFAULT_MOTION.clicks),
        momentum: b(v.momentum, DEFAULT_MOTION.momentum),
        smoothChart: b(v.smoothChart, DEFAULT_MOTION.smoothChart),
        liveCues: b(v.liveCues, DEFAULT_MOTION.liveCues),
        bell: b(v.bell, DEFAULT_MOTION.bell),
      };
    }
  } catch {
    /* defaults */
  }
  return { ...DEFAULT_MOTION };
}

let current = load();

export const motionSettings = (): MotionSettings => current;

/** Windows asks for less motion (Settings → Accessibility → Visual effects → Animation effects off). */
export const systemReducesMotion = (): boolean => !!reduce?.matches;

/** Animations play at all (the switch is on, and Windows doesn't ask for less motion, or that's ignored). */
export function animating(): boolean {
  return current.enabled && !(current.followSystem && systemReducesMotion());
}

/** Which effects are on right now. */
export const motionOn = {
  background: () => animating() && current.background && current.bgOpacity > 0,
  priceFlash: () => animating() && current.priceFlash,
  bigPrints: () => animating() && current.bigPrints,
  /** Needs the background: the effect plays in it. */
  clicks: () => animating() && current.background && current.bgOpacity > 0 && current.clicks,
  ui: () => animating(),
  momentum: () => animating() && current.momentum,
  smoothChart: () => animating() && current.smoothChart,
  liveCues: () => animating() && current.liveCues,
  bell: () => animating() && current.bell,
};

/**
 * Runs a change as a crossfade from the old look to the new (theme switches), when animating
 * and the browser engine supports view transitions; otherwise just runs it.
 */
export function crossfade(fn: () => void): void {
  const d = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (motionOn.ui() && typeof d.startViewTransition === "function") d.startViewTransition(fn);
  else fn();
}

export function setMotion(m: Partial<MotionSettings>): void {
  current = { ...current, ...m };
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {
    /* ignore */
  }
  notify();
}

export function onMotionChange(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify(): void {
  document.documentElement.classList.toggle("motion", motionOn.ui());
  for (const fn of listeners) fn();
}

reduce?.addEventListener?.("change", notify);
// A pop-out (or the main window) changed them: follow.
window.addEventListener("storage", (e) => {
  if (e.key !== KEY) return;
  current = load();
  notify();
});
document.documentElement.classList.toggle("motion", motionOn.ui());
