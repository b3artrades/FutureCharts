/**
 * Animated backgrounds behind the charts, one per theme (Settings → Appearance → Animations).
 *
 * The layer sits under the chart area; while it shows, charts leave their background
 * see-through. Each effect draws on its own canvas, which goes over the theme's background
 * color at the chosen strength (the slider), so one setting tunes them all.
 *
 * Cost: about 30 frames a second, drawn at most 1.25× screen pixels; it stops when the window
 * is hidden, drops to 15 when the window is busy, and pauses for a few seconds when the charts
 * are struggling, so it never takes time the charts need.
 */
import { rgbOf } from "../chart/theme";
import { appearance, onAppearanceChange, themeColors, type ThemeColors } from "./themes";
import { motionOn, motionSettings, onMotionChange } from "./motion";

interface Effect {
  /** Size changed (CSS pixels). The canvas is cleared. */
  resize(w: number, h: number): void;
  /** A click at (x, y): effects with things to push around react (Arctic's snow). */
  poke?(x: number, y: number): void;
  /** One frame: t in seconds, dt since the last frame (capped). */
  frame(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, dt: number): void;
  /**
   * Pixels drawn per CSS pixel. Soft effects (big blurry gradients) look the same drawn small and
   * stretched by the browser, at a fraction of the cost. Default: the screen's (up to 1.25).
   */
  scale?: number;
  /** Frames a second (default 30). Slow drifts need fewer. */
  fps?: number;
}

const rgba = (c: string, a: number): string => {
  const v = rgbOf(c) ?? [255, 255, 255, 1];
  return `rgba(${v[0]}, ${v[1]}, ${v[2]}, ${a})`;
};
const rand = (a: number, b: number) => a + Math.random() * (b - a);

// ---------------------------------------------------------------- effects

/** Matrix: falling columns of digits and price symbols, bright heads, fading trails. */
function matrixRain(c: ThemeColors): Effect {
  const FS = 15;
  const GLYPHS = "0123456789012345678901234567890123456789$%+-=.:<>▲▼€¥£";
  let cols: { y: number; speed: number; acc: number; last: string }[] = [];
  return {
    resize(w, h) {
      cols = Array.from({ length: Math.ceil(w / FS) }, () => ({
        y: Math.floor(rand(-h / FS, h / FS)),
        speed: rand(5, 15),
        acc: 0,
        last: "",
      }));
    },
    frame(ctx, w, h, _t, dt) {
      // Fade what's there (trails), keeping the canvas see-through.
      ctx.globalCompositeOperation = "destination-out";
      ctx.fillStyle = `rgba(0, 0, 0, ${1 - Math.exp(-dt * 1.9)})`;
      ctx.fillRect(0, 0, w, h);
      ctx.globalCompositeOperation = "source-over";
      ctx.font = `${FS - 1}px "Share Tech Mono", Consolas, monospace`;
      ctx.textBaseline = "top";
      for (let i = 0; i < cols.length; i++) {
        const col = cols[i];
        col.acc += dt * col.speed;
        while (col.acc >= 1) {
          col.acc -= 1;
          const x = i * FS;
          // The old head joins the trail; a new bright head below it.
          if (col.last && col.y >= 0) {
            ctx.clearRect(x, col.y * FS, FS, FS);
            ctx.fillStyle = rgba(c.accent, 0.85);
            ctx.fillText(col.last, x + 1, col.y * FS);
          }
          col.y++;
          col.last = GLYPHS[(Math.random() * GLYPHS.length) | 0];
          if (col.y >= 0) {
            ctx.fillStyle = rgba(c.highlight === "#ffffff" ? "#e6ffe9" : c.highlight, 0.95);
            ctx.fillText(col.last, x + 1, col.y * FS);
          }
          if (col.y * FS > h && Math.random() > 0.96) {
            col.y = Math.floor(rand(-20, 0));
            col.speed = rand(5, 15);
            col.last = "";
          }
        }
      }
    },
  };
}

/** Terminal: scanlines, a slow rolling band, a faint flicker. */
function crt(c: ThemeColors): Effect {
  let flick = 1;
  let nextFlick = 0;
  return {
    resize() {},
    frame(ctx, w, h, t) {
      ctx.clearRect(0, 0, w, h);
      if (t > nextFlick) {
        flick = rand(0.82, 1);
        nextFlick = t + rand(0.05, 0.25);
      }
      ctx.globalAlpha = flick;
      // Phosphor glow, stronger in the middle.
      const g = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.7);
      g.addColorStop(0, rgba(c.accent, 0.1));
      g.addColorStop(1, rgba(c.accent, 0));
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      // Scanlines.
      ctx.fillStyle = rgba(c.text, 0.11);
      for (let y = 0; y < h; y += 3) ctx.fillRect(0, y, w, 1);
      // A band rolling down the screen.
      const by = ((t * 45) % (h + 240)) - 120;
      const band = ctx.createLinearGradient(0, by - 120, 0, by + 120);
      band.addColorStop(0, rgba(c.accent, 0));
      band.addColorStop(0.5, rgba(c.accent, 0.14));
      band.addColorStop(1, rgba(c.accent, 0));
      ctx.fillStyle = band;
      ctx.fillRect(0, by - 120, w, 240);
      ctx.globalAlpha = 1;
    },
  };
}

/** A perspective grid floor scrolling toward the viewer (Cyberpunk, Vaporwave). */
function drawGrid(ctx: CanvasRenderingContext2D, w: number, h: number, t: number, horizon: number, color: string, speed: number, alpha: number): void {
  const vx = w / 2;
  const floor = h - horizon;
  ctx.strokeStyle = rgba(color, alpha);
  ctx.lineWidth = 1;
  ctx.beginPath();
  // Lines running away from the viewer.
  const n = 18;
  for (let k = -n; k <= n; k++) {
    ctx.moveTo(vx + k * (w / n) * 0.18, horizon);
    ctx.lineTo(vx + k * (w / n) * 2.2, h);
  }
  // Cross lines, closer together toward the horizon, moving toward the viewer.
  const phase = (t * speed) % 1;
  for (let j = 0; j < 22; j++) {
    const z = j + 1 - phase;
    const y = horizon + floor * (1 / z) * 0.9;
    if (y > h || y < horizon) continue;
    ctx.moveTo(0, y);
    ctx.lineTo(w, y);
  }
  ctx.stroke();
  // Fade the far end into the horizon.
  const fade = ctx.createLinearGradient(0, horizon, 0, horizon + floor * 0.35);
  fade.addColorStop(0, "rgba(0,0,0,1)");
  fade.addColorStop(1, "rgba(0,0,0,0)");
  ctx.globalCompositeOperation = "destination-out";
  ctx.fillStyle = fade;
  ctx.fillRect(0, horizon, w, floor * 0.35);
  ctx.globalCompositeOperation = "source-over";
}

/** Cyberpunk: a neon grid floor, a glowing horizon, stars, now and then a glitch. */
function neonGrid(c: ThemeColors): Effect {
  let stars: { x: number; y: number; r: number; p: number }[] = [];
  let glitchUntil = 0;
  let nextGlitch = rand(5, 10);
  return {
    resize(w, h) {
      stars = Array.from({ length: 70 }, () => ({
        x: rand(0, w),
        y: rand(0, h * 0.6),
        r: rand(0.4, 1.3),
        p: rand(0, 6),
      }));
    },
    frame(ctx, w, h, t) {
      ctx.clearRect(0, 0, w, h);
      const horizon = h * 0.6;
      for (const s of stars) {
        ctx.fillStyle = rgba(c.text, 0.25 + 0.25 * Math.sin(t * 1.5 + s.p));
        ctx.fillRect(s.x, s.y, s.r, s.r);
      }
      const glow = ctx.createLinearGradient(0, horizon - 90, 0, horizon + 10);
      glow.addColorStop(0, rgba(c.down, 0));
      glow.addColorStop(1, rgba(c.down, 0.35));
      ctx.fillStyle = glow;
      ctx.fillRect(0, horizon - 90, w, 100);
      drawGrid(ctx, w, h, t, horizon, c.accent, 0.55, 0.55);
      ctx.fillStyle = rgba(c.accent, 0.8);
      ctx.fillRect(0, horizon, w, 1.5);
      // Glitch: a few slices of the picture shift sideways for a moment.
      if (t > nextGlitch) {
        glitchUntil = t + 0.14;
        nextGlitch = t + rand(6, 12);
      }
      if (t < glitchUntil) {
        for (let k = 0; k < 4; k++) {
          const y = rand(0, h);
          const sh = rand(4, 24);
          ctx.drawImage(ctx.canvas, 0, y * (ctx.canvas.height / h), ctx.canvas.width, sh * (ctx.canvas.height / h), rand(-30, 30), y, w, sh);
        }
      }
    },
  };
}

/** Vaporwave: a striped sunset sun on the horizon over a slow pink grid, with drifting haze. */
function sunset(c: ThemeColors): Effect {
  return {
    resize() {},
    frame(ctx, w, h, t) {
      ctx.clearRect(0, 0, w, h);
      const horizon = h * 0.62;
      const r = Math.min(w, h) * 0.24;
      const cx = w / 2;
      // Sky glow.
      const sky = ctx.createLinearGradient(0, 0, 0, horizon);
      sky.addColorStop(0, rgba(c.down, 0));
      sky.addColorStop(1, rgba(c.accent, 0.28));
      ctx.fillStyle = sky;
      ctx.fillRect(0, 0, w, horizon);
      // Sun: yellow to pink, cut by bands that thicken toward the horizon.
      const sun = ctx.createLinearGradient(0, horizon - r, 0, horizon);
      sun.addColorStop(0, "rgba(255, 220, 120, 0.9)");
      sun.addColorStop(1, rgba(c.accent, 0.9));
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, horizon, r, Math.PI, 0);
      ctx.clip();
      ctx.fillStyle = sun;
      ctx.fillRect(cx - r, horizon - r, 2 * r, r);
      ctx.globalCompositeOperation = "destination-out";
      for (let k = 0; k < 7; k++) {
        const y = horizon - r * 0.55 + k * r * 0.085 + ((t * 6) % (r * 0.085));
        ctx.fillRect(cx - r, y, 2 * r, 1 + k * 1.1);
      }
      ctx.restore();
      drawGrid(ctx, w, h, t, horizon, c.down === "#9b30ff" ? "#c86bff" : c.down, 0.3, 0.6);
      ctx.fillStyle = rgba(c.accent, 0.7);
      ctx.fillRect(0, horizon, w, 1.5);
      // Haze breathing over the horizon.
      const a = 0.12 + 0.06 * Math.sin(t * 0.4);
      const haze = ctx.createLinearGradient(0, horizon - 60, 0, horizon + 60);
      haze.addColorStop(0, rgba(c.line, 0));
      haze.addColorStop(0.5, rgba(c.line, a));
      haze.addColorStop(1, rgba(c.line, 0));
      ctx.fillStyle = haze;
      ctx.fillRect(0, horizon - 60, w, 120);
    },
  };
}

/** Arctic: an aurora shimmering across the top, snow drifting down. */
function aurora(c: ThemeColors): Effect {
  let flakes: {
    x: number;
    y: number;
    r: number;
    vy: number;
    sway: number;
    p: number;
    px: number;
    py: number;
  }[] = [];
  return {
    resize(w, h) {
      flakes = Array.from({ length: Math.round((w * h) / 9000) }, () => ({
        x: rand(0, w),
        y: rand(0, h),
        r: rand(0.6, 2.2),
        vy: rand(12, 38),
        sway: rand(6, 20),
        p: rand(0, 6),
        px: 0,
        py: 0,
      }));
    },
    poke(x, y) {
      // A puff: flakes nearby are blown outward, then settle back into falling.
      for (const f of flakes) {
        const dx = f.x - x;
        const dy = f.y - y;
        const d = Math.hypot(dx, dy);
        if (d > 110 || d < 0.1) continue;
        const k = (1 - d / 110) * 420;
        f.px += (dx / d) * k;
        f.py += (dy / d) * k;
      }
    },
    frame(ctx, w, h, t, dt) {
      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = "lighter";
      const bands = [
        { base: 0.14, amp: 0.05, f: 2.1, s: 0.18, col: c.accent, th: 0.16 },
        { base: 0.22, amp: 0.06, f: 1.4, s: -0.12, col: "#7dffcf", th: 0.12 },
        { base: 0.1, amp: 0.04, f: 3.0, s: 0.25, col: c.line, th: 0.1 },
      ];
      for (const b of bands) {
        const step = 24;
        for (let x = 0; x <= w; x += step) {
          const u = x / w;
          const y = h * (b.base + b.amp * Math.sin(u * b.f * Math.PI + t * b.s) + 0.02 * Math.sin(u * 9 + t * 0.7));
          const len = h * b.th * (0.7 + 0.3 * Math.sin(u * 5 + t * 0.5));
          const g = ctx.createLinearGradient(0, y - len, 0, y + len * 0.3);
          g.addColorStop(0, rgba(b.col, 0));
          g.addColorStop(0.75, rgba(b.col, 0.16));
          g.addColorStop(1, rgba(b.col, 0));
          ctx.fillStyle = g;
          ctx.fillRect(x, y - len, step + 1, len * 1.3);
        }
      }
      ctx.globalCompositeOperation = "source-over";
      ctx.fillStyle = rgba("#ffffff", 0.75);
      for (const f of flakes) {
        f.x += f.px * dt;
        f.y += (f.vy + f.py) * dt;
        const damp = Math.exp(-dt * 5);
        f.px *= damp;
        f.py *= damp;
        if (f.y > h + 4) {
          f.y = -4;
          f.x = rand(0, w);
        }
        const x = f.x + Math.sin(t * 0.8 + f.p) * f.sway;
        ctx.globalAlpha = 0.35 + f.r / 4;
        ctx.beginPath();
        ctx.arc(x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = 1;
    },
  };
}

/** Soft glowing clouds drifting slowly (Ultraviolet nebula, and the plain themes' gradient drift). */
function clouds(colors: string[], strength: number, stars: boolean, speed: number): Effect {
  let pts: {
    x: number;
    y: number;
    ax: number;
    ay: number;
    fx: number;
    fy: number;
    r: number;
    col: string;
  }[] = [];
  let dots: { x: number; y: number; p: number; r: number }[] = [];
  return {
    // Soft blobs: a quarter of the pixels, stretched, look the same. With stars, sharper.
    scale: stars ? 0.6 : 0.25,
    fps: 15,
    resize(w, h) {
      pts = Array.from({ length: 5 }, (_, k) => ({
        x: rand(0.2, 0.8),
        y: rand(0.2, 0.8),
        ax: rand(0.15, 0.35),
        ay: rand(0.1, 0.3),
        fx: rand(0.03, 0.08),
        fy: rand(0.03, 0.08),
        r: rand(0.35, 0.6) * Math.max(w, h),
        col: colors[k % colors.length],
      }));
      dots = stars
        ? Array.from({ length: Math.round((w * h) / 14000) }, () => ({
            x: rand(0, w),
            y: rand(0, h),
            p: rand(0, 6),
            r: rand(0.5, 1.4),
          }))
        : [];
    },
    frame(ctx, w, h, t) {
      ctx.clearRect(0, 0, w, h);
      ctx.globalCompositeOperation = "lighter";
      for (const p of pts) {
        const x = w * (p.x + p.ax * Math.sin(t * p.fx * speed * 6.28));
        const y = h * (p.y + p.ay * Math.cos(t * p.fy * speed * 6.28));
        const g = ctx.createRadialGradient(x, y, 0, x, y, p.r);
        g.addColorStop(0, rgba(p.col, strength));
        g.addColorStop(1, rgba(p.col, 0));
        ctx.fillStyle = g;
        ctx.fillRect(x - p.r, y - p.r, 2 * p.r, 2 * p.r);
      }
      ctx.globalCompositeOperation = "source-over";
      for (const d of dots) {
        ctx.fillStyle = rgba("#ffffff", 0.2 + 0.3 * (0.5 + 0.5 * Math.sin(t * 1.3 + d.p)));
        ctx.fillRect(d.x, d.y, d.r, d.r);
      }
    },
  };
}

/** Infrared: heat rising from below, wobbling like a thermal camera. */
function heat(c: ThemeColors): Effect {
  let blobs: {
    x: number;
    y: number;
    r: number;
    vy: number;
    p: number;
    col: string;
  }[] = [];
  const cols = ["#ff2200", c.accent, "#ffaa00"];
  return {
    resize(w, h) {
      blobs = Array.from({ length: 14 }, (_, k) => ({
        x: rand(0, w),
        y: rand(0, h),
        r: rand(0.12, 0.28) * Math.max(w, h),
        vy: rand(10, 28),
        p: rand(0, 6),
        col: cols[k % cols.length],
      }));
    },
    frame(ctx, w, h, t, dt) {
      ctx.clearRect(0, 0, w, h);
      const base = ctx.createLinearGradient(0, h * 0.4, 0, h);
      base.addColorStop(0, rgba("#ff2200", 0));
      base.addColorStop(1, rgba("#ff2200", 0.18 + 0.05 * Math.sin(t * 0.9)));
      ctx.fillStyle = base;
      ctx.fillRect(0, h * 0.4, w, h * 0.6);
      ctx.globalCompositeOperation = "lighter";
      for (const b of blobs) {
        b.y -= b.vy * dt;
        if (b.y < -b.r) {
          b.y = h + b.r;
          b.x = rand(0, w);
        }
        const x = b.x + Math.sin(t * 0.9 + b.p) * 30;
        // Cooler (fainter) as it rises.
        const a = 0.1 * Math.max(0.15, b.y / h);
        const g = ctx.createRadialGradient(x, b.y, 0, x, b.y, b.r);
        g.addColorStop(0, rgba(b.col, a));
        g.addColorStop(1, rgba(b.col, 0));
        ctx.fillStyle = g;
        ctx.fillRect(x - b.r, b.y - b.r, 2 * b.r, 2 * b.r);
      }
      ctx.globalCompositeOperation = "source-over";
    },
  };
}

/** Gold Standard: gold dust drifting up, catching the light, now and then a sparkle. */
function goldDust(c: ThemeColors): Effect {
  let dust: {
    x: number;
    y: number;
    r: number;
    vy: number;
    sway: number;
    p: number;
    tw: number;
  }[] = [];
  let sparks: { x: number; y: number; t0: number }[] = [];
  return {
    resize(w, h) {
      dust = Array.from({ length: Math.round((w * h) / 11000) }, () => ({
        x: rand(0, w),
        y: rand(0, h),
        r: rand(0.6, 1.9),
        vy: rand(4, 14),
        sway: rand(4, 16),
        p: rand(0, 6),
        tw: rand(0.6, 2),
      }));
      sparks = [];
    },
    frame(ctx, w, h, t, dt) {
      ctx.clearRect(0, 0, w, h);
      const glow = ctx.createRadialGradient(w * 0.5, h * 1.1, 0, w * 0.5, h * 1.1, h * 0.9);
      glow.addColorStop(0, rgba(c.accent, 0.12));
      glow.addColorStop(1, rgba(c.accent, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, w, h);
      for (const d of dust) {
        d.y -= d.vy * dt;
        if (d.y < -4) {
          d.y = h + 4;
          d.x = rand(0, w);
        }
        const a = 0.25 + 0.6 * Math.max(0, Math.sin(t * d.tw + d.p));
        ctx.fillStyle = rgba(c.accent, a);
        ctx.beginPath();
        ctx.arc(d.x + Math.sin(t * 0.5 + d.p) * d.sway, d.y, d.r, 0, Math.PI * 2);
        ctx.fill();
      }
      if (Math.random() < dt * 0.8) sparks.push({ x: rand(0, w), y: rand(0, h), t0: t });
      sparks = sparks.filter((s) => t - s.t0 < 0.9);
      ctx.strokeStyle = rgba("#fff6cc", 1);
      for (const s of sparks) {
        const k = (t - s.t0) / 0.9;
        const len = 7 * Math.sin(k * Math.PI);
        ctx.globalAlpha = Math.sin(k * Math.PI) * 0.9;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(s.x - len, s.y);
        ctx.lineTo(s.x + len, s.y);
        ctx.moveTo(s.x, s.y - len);
        ctx.lineTo(s.x, s.y + len);
        ctx.stroke();
      }
      ctx.globalAlpha = 1;
    },
  };
}

function effectFor(theme: string, c: ThemeColors): Effect {
  switch (theme) {
    case "matrix":
      return matrixRain(c);
    case "terminal":
      return crt(c);
    case "cyberpunk":
      return neonGrid(c);
    case "vaporwave":
      return sunset(c);
    case "arctic":
      return aurora(c);
    case "ultraviolet":
      return clouds([c.accent, "#5a00ff", c.down, "#ff00d4"], 0.12, true, 1);
    case "infrared":
      return heat(c);
    case "gold":
      return goldDust(c);
    default:
      // Basic, Modern: a slow drift of soft color.
      return clouds([c.accent, c.line, c.up], 0.1, false, 0.6);
  }
}

// ---------------------------------------------------------------- click bursts
// Drawn over the background at full strength (the slider dims the background, not these),
// a third of a second or so each.

interface Burst {
  x: number;
  y: number;
  t0: number;
  seed: number;
  parts: { x: number; y: number; vx: number; vy: number; r: number }[];
}

/** Draws one burst at `age` seconds; false once it's over. */
type BurstDraw = (ctx: CanvasRenderingContext2D, b: Burst, age: number, c: ThemeColors) => boolean;

const ease = (k: number) => 1 - (1 - k) ** 3;

/** A ring spreading out from the click. */
function ring(ctx: CanvasRenderingContext2D, b: Burst, k: number, radius: number, color: string, width: number, glow = 0): void {
  ctx.save();
  if (glow) {
    ctx.shadowColor = color;
    ctx.shadowBlur = glow;
  }
  ctx.strokeStyle = rgba(color, 0.9 * (1 - k));
  ctx.lineWidth = width * (1 - k) + 0.5;
  ctx.beginPath();
  ctx.arc(b.x, b.y, radius * ease(k), 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

const MATRIX_GLYPHS = "0123456789$%+-=<>▲▼€¥£";

const BURSTS: Record<string, BurstDraw> = {
  // The code around the click lights up: a wave of bright glyphs spreading out on the rain's grid.
  matrix(ctx, b, age, c) {
    const T = 0.34;
    if (age > T) return false;
    const k = age / T;
    const FS = 15;
    const R = 95;
    const front = R * ease(Math.min(1, k * 1.4));
    ctx.font = `${FS - 1}px "Share Tech Mono", Consolas, monospace`;
    ctx.textBaseline = "top";
    const c0 = Math.floor((b.x - R) / FS);
    const r0 = Math.floor((b.y - R) / FS);
    for (let ci = c0; ci <= c0 + (2 * R) / FS + 1; ci++) {
      for (let ri = r0; ri <= r0 + (2 * R) / FS + 1; ri++) {
        const cx = ci * FS + FS / 2;
        const cy = ri * FS + FS / 2;
        const d = Math.hypot(cx - b.x, cy - b.y);
        if (d > front || d > R) continue;
        // Brightest at the wave's edge, fading behind it and with time.
        const edge = Math.max(0, 1 - (front - d) / 40);
        const a = (0.35 + 0.65 * edge) * (1 - k) * (1 - d / (R * 1.15));
        if (a < 0.04) continue;
        const g = MATRIX_GLYPHS[(Math.abs((ci * 73856093) ^ (ri * 19349663) ^ b.seed) >>> 0) % MATRIX_GLYPHS.length];
        ctx.fillStyle = edge > 0.6 ? `rgba(230, 255, 233, ${a})` : rgba(c.accent, a);
        ctx.fillText(g, ci * FS + 1, ri * FS);
      }
    }
    return true;
  },
  // A block cursor blinking twice, scanlines jittering beside it.
  terminal(ctx, b, age, c) {
    const T = 0.42;
    if (age > T) return false;
    const on = Math.floor(age / 0.105) % 2 === 0;
    if (on) {
      ctx.fillStyle = rgba(c.accent, 0.9);
      ctx.fillRect(b.x - 4, b.y - 9, 9, 18);
    }
    ctx.fillStyle = rgba(c.accent, 0.5 * (1 - age / T));
    for (let k = -3; k <= 3; k++) {
      const off = Math.sin(age * 90 + k * 1.7 + b.seed) * 10;
      ctx.fillRect(b.x - 50 + off, b.y + k * 6, 100, 1);
    }
    return true;
  },
  // A neon ring snapping out, with a quick cross flare.
  cyberpunk(ctx, b, age, c) {
    const T = 0.3;
    if (age > T) return false;
    const k = age / T;
    ring(ctx, b, k, 70, c.accent, 3, 14);
    ring(ctx, b, Math.min(1, k * 1.3), 40, c.down, 2, 10);
    ctx.fillStyle = rgba(c.accent, 0.7 * (1 - k));
    const l = 26 * ease(k);
    ctx.fillRect(b.x - l, b.y - 0.75, 2 * l, 1.5);
    ctx.fillRect(b.x - 0.75, b.y - l, 1.5, 2 * l);
    return true;
  },
  // Pink then cyan, like a drop in water.
  vaporwave(ctx, b, age, c) {
    const T = 0.38;
    if (age > T) return false;
    const k = age / T;
    ring(ctx, b, k, 75, c.accent, 3, 8);
    if (age > 0.06) ring(ctx, b, (age - 0.06) / (T - 0.06), 50, c.line, 2, 8);
    return true;
  },
  // A soft puff of frost (the flakes themselves are pushed in the background).
  arctic(ctx, b, age) {
    const T = 0.3;
    if (age > T) return false;
    const k = age / T;
    const r = 60 * ease(k);
    const g = ctx.createRadialGradient(b.x, b.y, r * 0.3, b.x, b.y, r);
    g.addColorStop(0, "rgba(220, 240, 255, 0)");
    g.addColorStop(0.8, `rgba(220, 240, 255, ${0.35 * (1 - k)})`);
    g.addColorStop(1, "rgba(220, 240, 255, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(b.x - r, b.y - r, 2 * r, 2 * r);
    return true;
  },
  // An acid-green flare (the theme is already purple), with short rays.
  ultraviolet(ctx, b, age) {
    const T = 0.36;
    if (age > T) return false;
    const k = age / T;
    const r = 46 * ease(k) + 4;
    const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, r);
    g.addColorStop(0, `rgba(210, 255, 190, ${0.9 * (1 - k)})`);
    g.addColorStop(0.35, `rgba(57, 255, 20, ${0.6 * (1 - k)})`);
    g.addColorStop(1, "rgba(57, 255, 20, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(b.x - r, b.y - r, 2 * r, 2 * r);
    ctx.strokeStyle = `rgba(57, 255, 20, ${0.8 * (1 - k)})`;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2 + b.seed;
      const r0 = 10 + 30 * ease(k);
      ctx.moveTo(b.x + Math.cos(a) * r0, b.y + Math.sin(a) * r0);
      ctx.lineTo(b.x + Math.cos(a) * (r0 + 10), b.y + Math.sin(a) * (r0 + 10));
    }
    ctx.stroke();
    return true;
  },
  // A heat bloom: white-hot in the middle, cooling to orange and red as it spreads.
  infrared(ctx, b, age) {
    const T = 0.42;
    if (age > T) return false;
    const k = age / T;
    const r = 58 * ease(k) + 6;
    const g = ctx.createRadialGradient(b.x, b.y, 0, b.x, b.y, r);
    g.addColorStop(0, `rgba(255, 255, 230, ${0.95 * (1 - k)})`);
    g.addColorStop(0.25, `rgba(255, 200, 40, ${0.8 * (1 - k)})`);
    g.addColorStop(0.6, `rgba(255, 90, 0, ${0.5 * (1 - k)})`);
    g.addColorStop(1, "rgba(200, 0, 0, 0)");
    ctx.fillStyle = g;
    ctx.fillRect(b.x - r, b.y - r, 2 * r, 2 * r);
    return true;
  },
  // A small burst of gold sparkles that drift down and fade.
  gold(ctx, b, age, c) {
    const T = 0.7;
    if (age > T) return false;
    const k = age / T;
    if (!b.parts.length) {
      for (let i = 0; i < 16; i++) {
        const a = rand(0, Math.PI * 2);
        const v = rand(60, 170);
        b.parts.push({
          x: b.x,
          y: b.y,
          vx: Math.cos(a) * v,
          vy: Math.sin(a) * v - 40,
          r: rand(1.4, 3),
        });
      }
    }
    for (const p of b.parts) {
      const x = p.x + p.vx * age;
      const y = p.y + p.vy * age + 160 * age * age;
      const tw = 0.6 + 0.4 * Math.sin(age * 40 + p.r * 9);
      ctx.fillStyle = rgba(k < 0.3 ? "#fff6cc" : c.accent, (1 - k) * tw);
      ctx.beginPath();
      ctx.arc(x, y, p.r * (1 - k * 0.5), 0, Math.PI * 2);
      ctx.fill();
    }
    return true;
  },
};

/** Basic, Modern: a soft ripple in the accent color. */
const softRipple: BurstDraw = (ctx, b, age, c) => {
  const T = 0.32;
  if (age > T) return false;
  ring(ctx, b, age / T, 55, c.accent, 2.5);
  return true;
};

// ---------------------------------------------------------------- the layer

export class Ambient {
  private readonly canvas = document.createElement("canvas");
  private readonly ctx: CanvasRenderingContext2D;
  /**
   * The effect's own canvas (kept between frames for trails), shown on top of `canvas` and
   * stretched to its size by the browser; its opacity is the background opacity setting. Each
   * frame only redraws this one, at the effect's own resolution. `canvas` holds the theme's
   * background color and the click ripples, and is drawn only while a ripple plays.
   */
  private readonly fx = document.createElement("canvas");
  private readonly fxCtx: CanvasRenderingContext2D;
  private effect: Effect | null = null;
  private effectKey = "";
  private on = false;
  private raf = 0;
  private w = 0;
  private h = 0;
  private res = 1;
  private fxRes = 1;
  /** A ripple was drawn on `canvas` last frame (cleared when the last one ends). */
  private burstDrawn = false;
  private lastRaf = 0;
  private lastDraw = 0;
  private gapAvg = 16;
  private pausedUntil = 0;
  private bursts: Burst[] = [];
  private readonly observer: ResizeObserver;

  constructor(
    private readonly root: HTMLElement,
    /** The layer showed or hid: charts switch to a see-through background or back. */
    private readonly onShow: (on: boolean) => void,
  ) {
    this.canvas.className = "ambient";
    this.canvas.setAttribute("aria-hidden", "true");
    this.fx.className = "ambient ambient-fx";
    this.fx.setAttribute("aria-hidden", "true");
    this.ctx = this.canvas.getContext("2d")!;
    this.fxCtx = this.fx.getContext("2d")!;
    document.body.append(this.canvas, this.fx);
    this.observer = new ResizeObserver(() => this.place());
    this.observer.observe(root);
    window.addEventListener("resize", () => this.place());
    document.addEventListener("visibilitychange", () => this.update());
    onMotionChange(() => {
      this.fx.style.opacity = String(motionSettings().bgOpacity / 100);
      this.update();
    });
    onAppearanceChange(() => {
      this.effectKey = "";
      this.update();
    });
    this.update();
  }

  /** Starts or stops it, and picks the theme's effect. */
  private update(): void {
    const want = motionOn.background();
    if (want !== this.on) {
      this.on = want;
      for (const c of [this.canvas, this.fx]) c.style.display = want ? "block" : "none";
      this.onShow(want);
    }
    this.fx.style.opacity = String(motionSettings().bgOpacity / 100);
    if (!want) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      return;
    }
    const a = appearance();
    const key = `${a.preset}|${JSON.stringify(a.overrides)}`;
    if (key !== this.effectKey) {
      this.effectKey = key;
      this.effect = effectFor(a.preset, themeColors(a));
      this.canvas.style.background = themeColors(a).background;
      this.place(true);
    }
    if (!this.raf && !document.hidden) this.raf = requestAnimationFrame(this.tick);
  }

  /** A plain click on a chart (window coordinates): the theme's click effect. */
  poke(clientX: number, clientY: number): void {
    if (!this.on || !motionOn.clicks()) return;
    const r = this.root.getBoundingClientRect();
    const x = clientX - r.left;
    const y = clientY - r.top;
    const now = performance.now() / 1000;
    // Rapid clicks don't stack up: at most three at once, not closer than 80 ms.
    const last = this.bursts[this.bursts.length - 1];
    if (last && now - last.t0 < 0.08) return;
    this.bursts.push({
      x,
      y,
      t0: now,
      seed: (Math.random() * 1e9) | 0,
      parts: [],
    });
    if (this.bursts.length > 3) this.bursts.shift();
    this.effect?.poke?.(x, y);
    // Draw the first frame now, even if the layer is standing aside for busy charts.
    this.pausedUntil = 0;
    this.lastDraw = 0;
    if (!this.raf) this.raf = requestAnimationFrame(this.tick);
  }

  /** Follows the chart area's place and size. */
  private place(force = false): void {
    const r = this.root.getBoundingClientRect();
    for (const c of [this.canvas, this.fx]) {
      const st = c.style;
      st.left = `${r.left}px`;
      st.top = `${r.top}px`;
      st.width = `${r.width}px`;
      st.height = `${r.height}px`;
    }
    const res = Math.min(window.devicePixelRatio || 1, 1.25);
    const fxRes = this.effect?.scale ?? res;
    const w = Math.max(1, Math.round(r.width));
    const h = Math.max(1, Math.round(r.height));
    if (!force && w === this.w && h === this.h && res === this.res && fxRes === this.fxRes) return;
    this.w = w;
    this.h = h;
    this.res = res;
    this.fxRes = fxRes;
    this.canvas.width = Math.round(w * res);
    this.canvas.height = Math.round(h * res);
    this.fx.width = Math.max(1, Math.round(w * fxRes));
    this.fx.height = Math.max(1, Math.round(h * fxRes));
    this.fxCtx.setTransform(fxRes, 0, 0, fxRes, 0, 0);
    this.burstDrawn = false;
    this.effect?.resize(w, h);
  }

  private readonly tick = (now: number) => {
    this.raf = 0;
    if (!this.on || document.hidden) return;
    this.raf = requestAnimationFrame(this.tick);
    // How busy the window is: the gap between frames (charts drawing, data arriving).
    if (this.lastRaf) this.gapAvg = this.gapAvg * 0.9 + Math.min(500, now - this.lastRaf) * 0.1;
    this.lastRaf = now;
    if (this.gapAvg > 75) {
      // The charts are struggling: stand aside for a few seconds.
      this.pausedUntil = now + 3000;
      this.gapAvg = 30;
    }
    if (now < this.pausedUntil) return;
    // Bursts run at full frame rate for their split second; the background at its own rate
    // (30 a second unless the effect asks for fewer), halved when the window is busy.
    const base = 1000 / (this.effect?.fps ?? 30);
    const every = this.bursts.length ? 16 : this.gapAvg > 40 ? base * 2 : base;
    if (now - this.lastDraw < every - 4) return;
    const dt = Math.min(0.1, (now - (this.lastDraw || now)) / 1000);
    this.lastDraw = now;
    this.draw(now / 1000, dt);
  };

  private draw(t: number, dt: number): void {
    this.effect?.frame(this.fxCtx, this.w, this.h, t, dt);
    // Click ripples, on the full-resolution layer (only while one plays).
    if (!this.bursts.length && !this.burstDrawn) return;
    const a = appearance();
    const c = themeColors(a);
    const ctx = this.ctx;
    ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    this.burstDrawn = this.bursts.length > 0;
    if (this.bursts.length) {
      const draw = BURSTS[a.preset] ?? softRipple;
      ctx.save();
      ctx.setTransform(this.res, 0, 0, this.res, 0, 0);
      // The frame time can be a little before the click (it is when the frame started).
      this.bursts = this.bursts.filter((b) => draw(ctx, b, Math.max(0, t - b.t0), c));
      ctx.restore();
    }
  }
}
