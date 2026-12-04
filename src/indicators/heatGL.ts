/**
 * GPU (WebGL2) drawing for CVD Zones Heatmap Ultra. Column values go to the
 * GPU once per calculation; each frame a fragment shader computes every cell
 * of the visible grid: row sampling (Fixed / Interpolated / Nearest),
 * square-root scaling against the column's brightness scale, column smoothing
 * (EMA along each row), candle clearance and the contrast / intensity level
 * curve, then the theme color. Same math as the CPU sweep; the smoothing chain
 * is cut at 24 columns back (the dropped weight is under 0.01%).
 * Returns false when WebGL2 isn't available, so the caller falls back to the CPU.
 */
import type { DrawEnv } from "../chart/drawIndicators";

export interface HeatGLData {
  cols: number;
  cap: number;
  /** Column values, row c = column c (cap floats each). */
  vals: Float32Array;
  /** Per column: lo - base, step, bins, brightness scale. */
  meta0: Float32Array;
  /** Per column: candle-clear top - base, bottom - base, valid (0/1), 0. */
  meta1: Float32Array;
  /** Price the column offsets are measured from (keeps float32 precise). */
  base: number;
  colors: Uint8ClampedArray;
  levels: number;
}

export interface HeatGLView {
  /** First visible column (index into the data) and how many. */
  c0: number;
  width: number;
  /** Smoothing chains start no earlier than this column (the CPU's warm-up start). */
  cA: number;
  rows: number;
  gLo: number;
  rowH: number;
  /** 0 Fixed, 1 Interpolated, 2 Nearest. */
  mode: number;
  alpha: number;
  gradMin: number;
  intensityPct: number;
  hideCandle: boolean;
}

const VS = `#version 300 es
in vec2 p;
void main() { gl_Position = vec4(p, 0.0, 1.0); }`;

const FS = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D uVals;
uniform sampler2D uM0;
uniform sampler2D uM1;
uniform sampler2D uPal;
uniform int uC0, uCA, uMode, uLevels, uHide, uK;
uniform float uRowH, uG, uAlpha, uGradMin, uIntensity, uGamma;
out vec4 o;

float colVal(int c, float rowBot, float pc) {
  vec4 m = texelFetch(uM0, ivec2(c, 0), 0);
  float lo = m.x; float st = m.y; int nb = int(m.z + 0.5); float den = m.w;
  float raw = 0.0;
  if (uMode == 0) {
    if (uRowH >= st) {
      int k = min(int(floor(uRowH / st + 0.5)), 32);
      int b0 = int(floor((rowBot - lo) / st + 0.5));
      float acc = 0.0; int cnt = 0;
      for (int j = 0; j < 32; j++) {
        if (j >= k) break;
        int bj = b0 + j;
        if (bj >= 0 && bj < nb) { acc += texelFetch(uVals, ivec2(bj, c), 0).r; cnt++; }
      }
      raw = cnt > 0 ? acc / float(cnt) : 0.0;
    } else {
      int bin = int(floor((pc - lo) / st));
      raw = (bin >= 0 && bin < nb) ? texelFetch(uVals, ivec2(bin, c), 0).r : 0.0;
    }
  } else if (uMode == 1) {
    if (pc >= lo && pc < lo + st * float(nb)) {
      float f = (pc - lo) / st - 0.5;
      int i0 = int(floor(f));
      float w = f - float(i0);
      float a = (i0 >= 0 && i0 < nb) ? texelFetch(uVals, ivec2(i0, c), 0).r : 0.0;
      float b = (i0 + 1 >= 0 && i0 + 1 < nb) ? texelFetch(uVals, ivec2(i0 + 1, c), 0).r : 0.0;
      raw = a * (1.0 - w) + b * w;
    }
  } else {
    int bin = int(floor((pc - lo) / st));
    raw = (bin >= 0 && bin < nb) ? texelFetch(uVals, ivec2(bin, c), 0).r : 0.0;
  }
  return den > 0.0 ? sqrt(max(0.0, raw) / den) : 0.0;
}

bool valid(int c) { return c >= 0 && texelFetch(uM1, ivec2(c, 0), 0).z > 0.5; }

void main() {
  int c = uC0 + int(gl_FragCoord.x);
  int r = int(gl_FragCoord.y);
  if (!valid(c)) discard;
  float rowBot = uG + float(r) * uRowH;
  float pc = rowBot + 0.5 * uRowH;
  // Column smoothing: EMA along the row, seeded where the CPU sweep would start.
  int s = c;
  for (int j = 1; j <= 24; j++) {
    if (j > uK) break;
    int q = c - j;
    if (q < uCA || !valid(q)) break;
    s = q;
  }
  float sm = colVal(s, rowBot, pc);
  for (int q = s + 1; q <= c; q++) sm += uAlpha * (colVal(q, rowBot, pc) - sm);
  vec4 m1 = texelFetch(uM1, ivec2(c, 0), 0);
  if (uHide == 1 && rowBot < m1.x && rowBot + uRowH > m1.y) discard;
  if (!(sm > uGradMin)) discard;
  float a = uGradMin < 1.0 ? (sm - uGradMin) / (1.0 - uGradMin) : 0.0;
  if (uIntensity != 0.0 && a > 0.5) {
    float u = min(1.0, (a - 0.5) / 0.5);
    a = 0.5 + 0.5 * pow(u, uGamma);
  }
  int lvl = min(uLevels - 1, int(floor(a * float(uLevels))));
  vec4 col = texelFetch(uPal, ivec2(lvl, 0), 0);
  o = vec4(col.rgb * col.a, col.a);
}`;

interface GL {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  prog: WebGLProgram;
  u: Record<string, WebGLUniformLocation | null>;
  maxTex: number;
}

let glState: GL | null | undefined;
let glStateSoft: boolean | undefined;

/**
 * Switches (window.__b3ar.heatGL): mode auto picks the faster path, gpu / cpu force one; allowSoftware lets a
 * software WebGL renderer (SwiftShader, llvmpipe, WARP) be used, which is normally slower than the CPU sweep.
 */
export const heatGLConfig: { mode: "auto" | "gpu" | "cpu"; allowSoftware: boolean } = { mode: "auto", allowSoftware: false };

const SOFTWARE_GL = /swiftshader|llvmpipe|softpipe|basic render|software/i;

/** Draw cost of each path (ms per 1000 cells, EMA). The GPU path is dropped if it turns out slower than the CPU sweep. */
const cost = { gpu: NaN, cpu: NaN, draws: 0 };

export function noteHeatCost(path: "gpu" | "cpu", ms: number, cells: number): void {
  const v = (ms * 1000) / Math.max(1, cells);
  cost[path] = cost[path] !== cost[path] ? v : cost[path] + 0.2 * (v - cost[path]);
  cost.draws++;
}

/** Whether to try the GPU for this draw: measure both once, then use the faster (re-measured every 300 draws). */
function gpuPreferred(): boolean {
  if (cost.draws > 0 && cost.draws % 300 === 0) {
    cost.draws++;
    if (cost.gpu > cost.cpu) cost.gpu = NaN;
    else cost.cpu = NaN;
  }
  if (cost.gpu !== cost.gpu) return true;
  if (cost.cpu !== cost.cpu) return false;
  return cost.gpu <= cost.cpu * 1.2;
}

/** Current draw costs, for the debug overlay. */
export const heatCost = () => ({ gpu: cost.gpu, cpu: cost.cpu, available: !!glState });

function init(): GL | null {
  if (glState !== undefined && glStateSoft === heatGLConfig.allowSoftware) return glState;
  glStateSoft = heatGLConfig.allowSoftware;
  uploaded = null;
  glState = null;
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false });
    if (!gl) return null;
    const info = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    if (SOFTWARE_GL.test(renderer)) {
      console.info("WebGL heatmap: software renderer (" + renderer + "), drawing on the CPU");
      if (!heatGLConfig.allowSoftware) return null;
    }
    const sh = (type: number, src: string) => {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s) ?? "shader");
      return s;
    };
    const prog = gl.createProgram()!;
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VS));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FS));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "p");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    const u: GL["u"] = {};
    for (const n of ["uVals", "uM0", "uM1", "uPal", "uC0", "uCA", "uMode", "uLevels", "uHide", "uK", "uRowH", "uG", "uAlpha", "uGradMin", "uIntensity", "uGamma"]) u[n] = gl.getUniformLocation(prog, n);
    glState = { canvas, gl, prog, u, maxTex: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number };
  } catch (e) {
    console.warn("WebGL heatmap unavailable, drawing on the CPU:", e);
    glState = null;
  }
  return glState;
}

interface Tex {
  vals: WebGLTexture;
  m0: WebGLTexture;
  m1: WebGLTexture;
  pal: WebGLTexture;
}

/** Textures of the data last drawn (re-uploaded when another heatmap draws in between). */
let uploaded: { data: HeatGLData; tex: Tex } | null = null;

function upload(g: GL, d: HeatGLData): Tex {
  const gl = g.gl;
  if (uploaded?.data === d) return uploaded.tex;
  if (uploaded) for (const t of Object.values(uploaded.tex)) gl.deleteTexture(t);
  const make = (w: number, h: number, ifmt: number, fmt: number, type: number, data: ArrayBufferView) => {
    const t = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, ifmt, w, h, 0, fmt, type, data);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return t;
  };
  const tex: Tex = {
    vals: make(d.cap, d.cols, gl.R32F, gl.RED, gl.FLOAT, d.vals),
    m0: make(d.cols, 1, gl.RGBA32F, gl.RGBA, gl.FLOAT, d.meta0),
    m1: make(d.cols, 1, gl.RGBA32F, gl.RGBA, gl.FLOAT, d.meta1),
    pal: make(d.levels, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, d.colors),
  };
  uploaded = { data: d, tex };
  return tex;
}

/** Draws the visible grid with the GPU onto the chart. False when the GPU path isn't available. */
export function drawHeatGL(env: DrawEnv, i0: number, d: HeatGLData, v: HeatGLView): boolean {
  const m = heatGLConfig.mode;
  const g = m === "gpu" || (m === "auto" && gpuPreferred()) ? init() : null;
  if (!g || d.cols > g.maxTex || d.cap > g.maxTex || v.width > g.maxTex || v.rows > g.maxTex || v.width <= 0 || v.rows <= 0) return false;
  const t0 = performance.now();
  const gl = g.gl;
  const tex = upload(g, d);
  g.canvas.width = v.width;
  g.canvas.height = v.rows;
  gl.viewport(0, 0, v.width, v.rows);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.useProgram(g.prog);
  const units: [string, WebGLTexture][] = [
    ["uVals", tex.vals],
    ["uM0", tex.m0],
    ["uM1", tex.m1],
    ["uPal", tex.pal],
  ];
  units.forEach(([name, t], k) => {
    gl.activeTexture(gl.TEXTURE0 + k);
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.uniform1i(g.u[name], k);
  });
  gl.uniform1i(g.u.uC0, v.c0);
  gl.uniform1i(g.u.uCA, v.cA);
  gl.uniform1i(g.u.uMode, v.mode);
  gl.uniform1i(g.u.uLevels, d.levels);
  gl.uniform1i(g.u.uHide, v.hideCandle ? 1 : 0);
  gl.uniform1i(g.u.uK, v.alpha < 1 ? 24 : 0);
  gl.uniform1f(g.u.uRowH, v.rowH);
  gl.uniform1f(g.u.uG, v.gLo - d.base);
  gl.uniform1f(g.u.uAlpha, v.alpha);
  gl.uniform1f(g.u.uGradMin, v.gradMin);
  gl.uniform1f(g.u.uIntensity, v.intensityPct);
  gl.uniform1f(g.u.uGamma, Math.pow(2, -v.intensityPct / 100));
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const { ctx, ts } = env;
  const x0 = ts.indexToX(i0) - ts.barSpacing / 2;
  const x1 = ts.indexToX(i0 + v.width - 1) + ts.barSpacing / 2;
  const yTop = env.y(v.gLo + v.rows * v.rowH);
  const yBot = env.y(v.gLo);
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, env.top, env.width, env.height);
  ctx.clip();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(g.canvas, x0, yTop, x1 - x0, yBot - yTop);
  ctx.restore();
  noteHeatCost("gpu", performance.now() - t0, v.width * v.rows);
  return true;
}
