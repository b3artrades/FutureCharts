/**
 * TPO (Market Profile) and the Session Summary box.
 *
 * TPO: each 30-minute period of a session gets a letter (A, B, C... then
 * a, b, c...) at every price row it traded. Shows the POC (row with the most
 * letters), the 70% value area, the initial balance (first two periods),
 * single prints (rows only one period traded inside the profile) and poor
 * highs / lows (the extreme row traded by two or more periods).
 *
 * Session Summary: a corner box for the current session with OHLC, volume,
 * delta and intraday delta extremes, volume POC / VAH / VAL, the initial
 * balance and where value sits against the previous session.
 */
import type { DrawEnv } from "../../chart/drawIndicators";
import { mergeRows, Rows } from "../../orderflow/footprint";
import type { ComputeContext, IndicatorDef, InputDef, Inputs } from "../types";
import { alpha, bool, num, str } from "../util";
import { chartTheme, setAlpha, tc } from "../../chart/theme";
import { decimalsFor } from "../../chart/priceScale";

const CAT = "Volume profile";
const RTH_OPEN_MIN = 8 * 60 + 30; // 08:30 CT
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

const i = (id: string, label: string, def: number, min = 0, max = 1e9, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "int", default: def, min, max, ...extra });
const b = (id: string, label: string, def: boolean, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "bool", default: def, ...extra });
const s = (id: string, label: string, def: string, options: string[], extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "select", default: def, options, ...extra });
const c = (id: string, label: string, def: string, extra: Partial<InputDef> = {}): InputDef => ({ id, label, type: "color", default: def, ...extra });

interface Session {
  first: number;
  last: number;
  /** Start of period 0 (unix s): the RTH open or the Globex open. */
  anchor: number;
}

/** Sessions (RTH or full Globex), oldest first. */
function sessionsOf(ctx: ComputeContext, rth: boolean): Session[] {
  const info = ctx.sessions();
  const out: Session[] = [];
  let cur: Session | null = null;
  let sid = -1;
  for (let k = 0; k < ctx.n; k++) {
    if (rth && !info.rth[k]) continue;
    if (info.sessionId[k] !== sid || !cur) {
      sid = info.sessionId[k];
      const anchor = rth ? ctx.bars.time[k] - (info.ctMinute[k] - RTH_OPEN_MIN) * 60 : info.sessionStart[k];
      cur = { first: k, last: k, anchor };
      out.push(cur);
    }
    cur.last = k;
  }
  return out;
}

// ---------------------------------------------------------------- TPO

interface Tpo {
  s: Session;
  /** Row index 0 = lowest row; price of row r = lo + r * row. */
  lo: number;
  row: number;
  /** Letters per row (period numbers). */
  rows: number[][];
  periods: number;
  poc: number;
  va0: number;
  va1: number;
  ibHi: number;
  ibLo: number;
  singles: number[];
  poorHigh: boolean;
  poorLow: boolean;
}

function buildTpo(ctx: ComputeContext, ses: Session, periodSec: number, rowTicks: number): Tpo | null {
  const { high, low, time } = ctx.bars;
  const tick = ctx.spec.tickSize;
  const row = rowTicks * tick;
  let hi = -Infinity;
  let lo = Infinity;
  for (let k = ses.first; k <= ses.last; k++) {
    hi = Math.max(hi, high[k]);
    lo = Math.min(lo, low[k]);
  }
  if (!(hi >= lo)) return null;
  const r0 = Math.floor(lo / row + 1e-9);
  const nRows = Math.floor(hi / row + 1e-9) - r0 + 1;
  const rows: number[][] = Array.from({ length: nRows }, () => []);
  let periods = 0;
  let ibHi = -Infinity;
  let ibLo = Infinity;
  // Period high / low from the bars in it.
  const pHi = new Map<number, number>();
  const pLo = new Map<number, number>();
  for (let k = ses.first; k <= ses.last; k++) {
    const p = Math.max(0, Math.floor((time[k] - ses.anchor) / periodSec));
    pHi.set(p, Math.max(pHi.get(p) ?? -Infinity, high[k]));
    pLo.set(p, Math.min(pLo.get(p) ?? Infinity, low[k]));
  }
  for (const [p, h] of pHi) {
    const l = pLo.get(p)!;
    periods = Math.max(periods, p + 1);
    if (p < 2) {
      ibHi = Math.max(ibHi, h);
      ibLo = Math.min(ibLo, l);
    }
    for (let r = Math.floor(l / row + 1e-9) - r0; r <= Math.floor(h / row + 1e-9) - r0; r++) if (r >= 0 && r < nRows) rows[r].push(p);
  }
  for (const r of rows) r.sort((a, z) => a - z);
  // POC: most letters, ties to the row nearest the middle.
  const mid = (nRows - 1) / 2;
  let poc = 0;
  for (let r = 1; r < nRows; r++) {
    if (rows[r].length > rows[poc].length || (rows[r].length === rows[poc].length && Math.abs(r - mid) < Math.abs(poc - mid))) poc = r;
  }
  const total = rows.reduce((a, r) => a + r.length, 0);
  let va0 = poc;
  let va1 = poc;
  let acc = rows[poc].length;
  while (acc < total * 0.7 && (va0 > 0 || va1 < nRows - 1)) {
    const up = va1 < nRows - 1 ? rows[va1 + 1].length : -1;
    const dn = va0 > 0 ? rows[va0 - 1].length : -1;
    if (up >= dn) acc += rows[++va1].length;
    else acc += rows[--va0].length;
  }
  const singles: number[] = [];
  for (let r = 0; r < nRows; r++) if (rows[r].length === 1) singles.push(r);
  return {
    s: ses,
    lo: r0 * row,
    row,
    rows,
    periods,
    poc,
    va0,
    va1,
    ibHi,
    ibLo,
    singles,
    poorHigh: nRows > 1 && rows[nRows - 1].length >= 2,
    poorLow: nRows > 1 && rows[0].length >= 2,
  };
}

function periodColor(p: number, periods: number): string {
  // Early periods blue, late periods orange.
  const t = periods > 1 ? p / (periods - 1) : 0;
  const a = [79, 195, 247];
  const z = [255, 167, 38];
  return `rgb(${Math.round(a[0] + (z[0] - a[0]) * t)},${Math.round(a[1] + (z[1] - a[1]) * t)},${Math.round(a[2] + (z[2] - a[2]) * t)})`;
}

function drawTpo(env: DrawEnv, t: Tpo, inp: Inputs): void {
  const { ctx, ts } = env;
  const rowPx = Math.abs(env.y(0) - env.y(t.row));
  const x0 = ts.indexToX(t.s.first) - ts.barSpacing / 2;
  const fs = Math.max(6, Math.min(13, Math.floor(rowPx * 0.85)));
  const colW = Math.max(3, fs * 0.72);
  const letters = str(inp, "display") === "Letters" && rowPx >= 7;
  const vaColor = tc(str(inp, "vaColor"));
  const pocColor = tc(str(inp, "pocColor"));
  ctx.save();
  ctx.font = `${fs}px ${env.font}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";
  for (let r = 0; r < t.rows.length; r++) {
    const yT = env.y(t.lo + (r + 1) * t.row);
    const yB = env.y(t.lo + r * t.row);
    const ym = (yT + yB) / 2;
    const inVa = r >= t.va0 && r <= t.va1;
    t.rows[r].forEach((p, q) => {
      const x = x0 + q * colW;
      if (x > env.width) return;
      const col = r === t.poc ? pocColor : periodColor(p, t.periods);
      if (letters) {
        ctx.fillStyle = inVa || r === t.poc ? col : alpha(col, 0.55);
        ctx.fillText(LETTERS[p % LETTERS.length], x, ym + 0.5);
      } else {
        ctx.fillStyle = alpha(col, inVa ? 0.85 : 0.45);
        ctx.fillRect(x, yT + 0.5, colW - 1, Math.max(1, yB - yT - 1));
      }
    });
  }
  const xEnd = ts.indexToX(t.s.last) + ts.barSpacing / 2;
  // Value area bracket and POC line.
  ctx.fillStyle = alpha(vaColor, 0.8);
  ctx.fillRect(x0 - 3, env.y(t.lo + (t.va1 + 1) * t.row), 2, env.y(t.lo + t.va0 * t.row) - env.y(t.lo + (t.va1 + 1) * t.row));
  const pocY = env.y(t.lo + (t.poc + 0.5) * t.row);
  ctx.strokeStyle = alpha(pocColor, 0.8);
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(x0, pocY);
  ctx.lineTo(xEnd, pocY);
  ctx.stroke();
  // Initial balance.
  if (bool(inp, "ib") && t.ibHi >= t.ibLo) {
    ctx.strokeStyle = alpha(str(inp, "ibColor"), 0.8);
    ctx.setLineDash([5, 4]);
    for (const p of [t.ibHi, t.ibLo]) {
      ctx.beginPath();
      ctx.moveTo(x0, env.y(p));
      ctx.lineTo(xEnd, env.y(p));
      ctx.stroke();
    }
    ctx.setLineDash([]);
    ctx.fillStyle = str(inp, "ibColor");
    ctx.font = `10px ${env.font}`;
    ctx.fillText("IB", x0 - 16, env.y(t.ibHi) + 6);
  }
  // Single prints: a bar beside the letters.
  if (bool(inp, "singles")) {
    ctx.fillStyle = alpha(str(inp, "singleColor"), 0.85);
    for (const r of t.singles) {
      const yT = env.y(t.lo + (r + 1) * t.row);
      const yB = env.y(t.lo + r * t.row);
      ctx.fillRect(x0 - 7, yT, 3, Math.max(1, yB - yT));
    }
  }
  // Poor high / low: the extreme traded by 2+ periods (no clean auction end).
  if (bool(inp, "poor")) {
    ctx.strokeStyle = str(inp, "poorColor");
    ctx.lineWidth = 2;
    ctx.font = `10px ${env.font}`;
    ctx.fillStyle = str(inp, "poorColor");
    const n = t.rows.length;
    const mark = (r: number, label: string) => {
      const y = env.y(t.lo + (r + 0.5) * t.row);
      ctx.beginPath();
      ctx.moveTo(x0, y);
      ctx.lineTo(Math.min(env.width, xEnd + 40), y);
      ctx.stroke();
      ctx.fillText(label, Math.min(env.width - 60, xEnd + 44), y);
    };
    if (t.poorHigh) mark(n - 1, "Poor high");
    if (t.poorLow) mark(0, "Poor low");
  }
  ctx.restore();
}

const tpoDef: IndicatorDef = {
  id: "tpo-profile",
  name: "TPO Profile (Market Profile)",
  short: "TPO",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("session", "Session", "RTH", ["RTH", "Globex (ETH)"]),
    i("period", "Period (minutes)", 30, 1, 240),
    i("rowTicks", "Row size (ticks)", 20, 1, 1000, { tooltip: "Height of each TPO row. 20 ticks = 5 points on NQ." }),
    i("sessions", "Sessions shown", 3, 1, 50),
    s("display", "Display", "Letters", ["Letters", "Blocks"], { tooltip: "Blocks are easier to read zoomed out." }),
    b("ib", "Initial balance (first 2 periods)", true),
    b("singles", "Single prints", true),
    b("poor", "Poor highs / lows", true),
    c("pocColor", "POC", "#FFD600"),
    c("vaColor", "Value area", "#B2B5BE"),
    c("ibColor", "Initial balance", "#E040FB"),
    c("singleColor", "Single prints", "#00E5FF"),
    c("poorColor", "Poor high / low", "#FF7043"),
  ],
  compute: (ctx, inp) => {
    const periodSec = num(inp, "period") * 60;
    if (!ctx.tf.nonTime && ctx.tf.seconds > periodSec) throw new Error(`Use a chart of ${num(inp, "period")} minutes or less`);
    const sess = sessionsOf(ctx, str(inp, "session") === "RTH").slice(-num(inp, "sessions"));
    const tpos = sess.map((x) => buildTpo(ctx, x, periodSec, num(inp, "rowTicks"))).filter((t): t is Tpo => !!t);
    return { draw: { below: (env) => tpos.forEach((t) => drawTpo(env, t, inp)) } }; // behind the candles
  },
};

// ---------------------------------------------------------------- session summary

interface Value {
  poc: number;
  vah: number;
  val: number;
}

/** Volume value area of bars first..last: footprint rows when available, else each bar's volume at its typical price. */
function valueOf(ctx: ComputeContext, first: number, last: number, rowTicks: number): Value | null {
  const fp = ctx.footprint();
  const row = rowTicks * ctx.spec.tickSize;
  const acc = new Map<number, number>();
  const rows = new Rows();
  const { high, low, close, volume } = ctx.bars;
  for (let k = first; k <= last; k++) {
    if (fp && mergeRows(fp, k, rowTicks, rows)) {
      for (let j = 0; j < rows.n; j++) acc.set(rows.k0 + j, (acc.get(rows.k0 + j) ?? 0) + rows.buy[j] + rows.sell[j]);
    } else {
      const g = Math.floor((high[k] + low[k] + close[k]) / 3 / row);
      acc.set(g, (acc.get(g) ?? 0) + volume[k]);
    }
  }
  if (!acc.size) return null;
  const keys = [...acc.keys()].sort((a, z) => a - z);
  const g0 = keys[0];
  const vals = new Float64Array(keys[keys.length - 1] - g0 + 1);
  for (const [g, v] of acc) vals[g - g0] = v;
  let poc = 0;
  for (let j = 1; j < vals.length; j++) if (vals[j] > vals[poc]) poc = j;
  const total = vals.reduce((a, v) => a + v, 0);
  let a = poc;
  let z = poc;
  let sum = vals[poc];
  while (sum < total * 0.7 && (a > 0 || z < vals.length - 1)) {
    const up = z < vals.length - 1 ? vals[z + 1] : -1;
    const dn = a > 0 ? vals[a - 1] : -1;
    if (up >= dn) sum += vals[++z];
    else sum += vals[--a];
  }
  return { poc: (g0 + poc + 0.5) * row, vah: (g0 + z + 1) * row, val: (g0 + a) * row };
}

const summaryDef: IndicatorDef = {
  id: "session-summary",
  name: "Session Summary",
  short: "Summary",
  category: CAT,
  placement: "overlay",
  autoscale: false,
  inputs: [
    s("session", "Session", "Globex (ETH)", ["Globex (ETH)", "RTH"]),
    i("rowTicks", "Value area row (ticks)", 4, 1, 1000),
    i("ibMin", "Initial balance (minutes from RTH open)", 60, 5, 240),
    s("corner", "Position", "Top right", ["Top left", "Top right", "Bottom left", "Bottom right"]),
  ],
  compute: (ctx, inp) => {
    const n = ctx.n;
    if (!n) return {};
    const rth = str(inp, "session") === "RTH";
    const all = sessionsOf(ctx, rth);
    const cur = all[all.length - 1];
    const prev = all.length > 1 ? all[all.length - 2] : null;
    if (!cur) return {};
    const { open, high, low, close, volume, buyVolume, time } = ctx.bars;
    let hi = -Infinity;
    let lo = Infinity;
    let vol = 0;
    let cum = 0;
    let dMax = 0;
    let dMin = 0;
    for (let k = cur.first; k <= cur.last; k++) {
      hi = Math.max(hi, high[k]);
      lo = Math.min(lo, low[k]);
      vol += volume[k];
      cum += 2 * buyVolume[k] - volume[k];
      dMax = Math.max(dMax, cum);
      dMin = Math.min(dMin, cum);
    }
    // Initial balance: from the RTH open of the current Globex session (or of the RTH session).
    const info = ctx.sessions();
    let ibHi = -Infinity;
    let ibLo = Infinity;
    let ibFirst = -1;
    for (let k = cur.first; k <= cur.last; k++) {
      if (!info.rth[k]) continue;
      if (ibFirst < 0) ibFirst = k;
      const openT = time[ibFirst] - (info.ctMinute[ibFirst] - RTH_OPEN_MIN) * 60;
      if (time[k] >= openT + num(inp, "ibMin") * 60) break;
      ibHi = Math.max(ibHi, high[k]);
      ibLo = Math.min(ibLo, low[k]);
    }
    const v = valueOf(ctx, cur.first, cur.last, num(inp, "rowTicks"));
    const pv = prev ? valueOf(ctx, prev.first, prev.last, num(inp, "rowTicks")) : null;
    const dec = decimalsFor(ctx.spec.tickSize);
    const f = (p: number) => p.toFixed(dec);
    const fv = (x: number) => (Math.abs(x) >= 1e4 ? `${(x / 1e3).toFixed(1)}K` : `${Math.round(x)}`);
    const fd = (x: number) => (x > 0 ? "+" : "") + fv(x);
    const rowsOut: [string, string, string?][] = [
      [rth ? "RTH session" : "Globex session", new Date(time[cur.first] * 1000).toISOString().slice(5, 10)],
      ["Open / Last", `${f(open[cur.first])} / ${f(close[n - 1])}`],
      ["High / Low", `${f(hi)} / ${f(lo)}`],
      ["Range", `${(hi - lo).toFixed(2)} pts`],
      ["Volume", fv(vol)],
      ["Delta", fd(cum), cum >= 0 ? "#26A69A" : "#EF5350"],
      ["Delta max / min", `${fd(dMax)} / ${fd(dMin)}`],
    ];
    if (v) {
      rowsOut.push(["POC", f(v.poc), "#FFD600"]);
      rowsOut.push(["VAH / VAL", `${f(v.vah)} / ${f(v.val)}`]);
    }
    if (ibHi >= ibLo) {
      const ext = hi > ibHi || lo < ibLo ? ` · ext ${((Math.max(hi - ibHi, ibLo - lo, 0) / Math.max(1e-9, ibHi - ibLo))).toFixed(1)}×` : "";
      rowsOut.push(["IB high / low", `${f(ibHi)} / ${f(ibLo)}`]);
      rowsOut.push(["IB range", `${(ibHi - ibLo).toFixed(2)} pts${ext}`]);
    }
    if (v && pv) {
      const where = v.val > pv.vah ? "Higher value" : v.vah < pv.val ? "Lower value" : v.val >= pv.val && v.vah <= pv.vah ? "Inside value" : v.vah > pv.vah && v.val < pv.val ? "Outside value" : v.poc > pv.poc ? "Overlapping, higher" : "Overlapping, lower";
      rowsOut.push(["Prev POC", f(pv.poc)]);
      rowsOut.push(["Prev VAH / VAL", `${f(pv.vah)} / ${f(pv.val)}`]);
      rowsOut.push(["vs previous", where]);
    }
    const corner = str(inp, "corner");
    return {
      draw: {
        above: (env) => {
          const g = env.ctx;
          const w = 236;
          const h = rowsOut.length * 15 + 10;
          const x = corner.endsWith("left") ? 8 : env.width - w - 8;
          const y = corner.startsWith("Top") ? env.top + 30 : env.top + env.height - h - 8;
          g.save();
          const th = chartTheme();
          g.fillStyle = setAlpha(th.background, 0.9);
          g.fillRect(x, y, w, h);
          g.font = `11px ${env.font}`;
          g.textBaseline = "middle";
          rowsOut.forEach(([k, val, col], q) => {
            const yy = y + 12 + q * 15;
            g.textAlign = "left";
            g.fillStyle = q === 0 ? th.textStrong : th.muted;
            g.fillText(k, x + 8, yy);
            g.textAlign = "right";
            g.fillStyle = col ? tc(col) : th.textStrong;
            g.fillText(val, x + w - 8, yy);
          });
          g.restore();
        },
      },
    };
  },
};

export const MARKET_PROFILE_DEFS: IndicatorDef[] = [tpoDef, summaryDef];
