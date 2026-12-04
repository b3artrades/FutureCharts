/**
 * Deciding whether a rule's conditions are met.
 *
 * Two ways to look at the data:
 * - On the live bar (frequencies "once", "bar", "minute"): each check compares the values now
 *   with the values at the previous check, so a crossing fires the moment it happens.
 * - At bar close ("close"): the bar that just closed is compared with the one before it.
 *
 * The data comes through a Reader (the engine's view of bars, indicators and drawings), so this
 * file is plain logic and easy to test.
 */
import { isChannel, isCross, isMoving, operandLabel, type Group, type Leaf, type Operand } from "./model";

/** A drawing's shape at one bar. */
export type Shape = { kind: "line"; price: number } | { kind: "levels"; levels: { l: number; p: number }[] } | { kind: "band"; lo: number; hi: number };

export interface Reader {
  /** An operand's value at bar i (NaN when unknown: no data yet, outside a drawing's span). */
  num(o: Operand, i: number): number;
  /** A drawing's shape at bar i, or null (deleted, or outside its span). */
  shape(o: Operand, i: number): Shape | null;
}

/** What one leaf looked like at one moment. */
interface Sample {
  l: number;
  r: number;
  lo: number;
  hi: number;
  levels: { l: number; p: number }[] | null;
}

export interface CheckResult {
  hit: boolean;
  /** Values that decided it, by label (for the message and the history). */
  values: Record<string, number | string>;
  /** Something is missing (no data yet, indicator still computing): the rule can't be checked. */
  missing: string | null;
}

function sample(leaf: Leaf, r: Reader, i: number): Sample {
  const s: Sample = { l: r.num(leaf.left, i), r: NaN, lo: NaN, hi: NaN, levels: null };
  const right = leaf.right;
  if (right?.kind === "drawing") {
    const sh = r.shape(right, i);
    if (sh?.kind === "line") s.r = sh.price;
    else if (sh?.kind === "levels") s.levels = sh.levels;
    else if (sh?.kind === "band") {
      s.lo = sh.lo;
      s.hi = sh.hi;
    }
  } else if (right) s.r = r.num(right, i);
  if (isChannel(leaf.op) && right?.kind !== "drawing") {
    s.lo = leaf.lower ? r.num(leaf.lower, i) : NaN;
    s.hi = leaf.upper ? r.num(leaf.upper, i) : NaN;
    if (s.lo > s.hi) [s.lo, s.hi] = [s.hi, s.lo];
  }
  return s;
}

const ok = (...v: number[]) => v.every((x) => x === x && Number.isFinite(x));
const crossed = (op: string, pl: number, pr: number, cl: number, cr: number): boolean => {
  if (!ok(pl, pr, cl, cr)) return false;
  const up = pl <= pr && cl > cr;
  const down = pl >= pr && cl < cr;
  return op === "crossUp" ? up : op === "crossDown" ? down : up || down;
};
const inside = (s: Sample) => ok(s.l, s.lo, s.hi) && s.l >= s.lo && s.l <= s.hi;

function decide(leaf: Leaf, prev: Sample, cur: Sample, r: Reader, i: number, values: Record<string, number | string>): boolean {
  const op = leaf.op;
  values[operandLabel(leaf.left)] = cur.l;
  if (isMoving(op)) {
    const bars = Math.max(1, Math.round(leaf.bars ?? 1));
    const base = r.num(leaf.left, i - bars);
    if (!ok(cur.l, base)) return false;
    const amt = leaf.amount ?? 0;
    const change = op === "up" || op === "down" ? cur.l - base : base === 0 ? NaN : ((cur.l - base) / Math.abs(base)) * 100;
    values.change = Math.round(change * 1e6) / 1e6;
    return op === "up" || op === "upPct" ? change >= amt : change <= -amt;
  }
  if (isChannel(op)) {
    values.lower = cur.lo;
    values.upper = cur.hi;
    const now = inside(cur);
    if (!ok(cur.l, cur.lo, cur.hi)) return false;
    if (op === "inside") return now;
    if (op === "outside") return !now;
    const was = inside(prev);
    if (!ok(prev.l, prev.lo, prev.hi)) return false;
    return op === "enter" ? !was && now : was && !now;
  }
  if (cur.levels) {
    // A Fibonacci drawing: any level counts; the first one crossed is reported.
    const pl = prev.levels;
    if (!pl) return false;
    for (const lv of cur.levels) {
      const before = pl.find((x) => x.l === lv.l);
      if (!before) continue;
      if (isCross(op) ? crossed(op, prev.l, before.p, cur.l, lv.p) : op === "gt" ? cur.l > lv.p : op === "lt" ? cur.l < lv.p : false) {
        values.level = String(lv.l);
        values[`level ${lv.l}`] = lv.p;
        return true;
      }
    }
    return false;
  }
  if (leaf.right && leaf.right.kind !== "value") values[operandLabel(leaf.right)] = cur.r;
  if (isCross(op)) return crossed(op, prev.l, prev.r, cur.l, cur.r);
  if (!ok(cur.l, cur.r)) return false;
  return op === "gt" ? cur.l > cur.r : op === "lt" ? cur.l < cur.r : false;
}

/** Why a leaf can't be checked at bar i (missing data), or null. */
function missing(leaf: Leaf, s: Sample): string | null {
  const name = (o: Operand | undefined) => operandLabel(o);
  if (!ok(s.l)) return `${name(leaf.left)} has no value yet`;
  if (isMoving(leaf.op)) return null;
  if (isChannel(leaf.op)) return ok(s.lo, s.hi) ? null : leaf.right?.kind === "drawing" ? `${name(leaf.right)} isn't on this bar` : "The channel bounds have no value yet";
  if (s.levels) return null;
  if (leaf.right && !ok(s.r)) return leaf.right.kind === "drawing" ? `${name(leaf.right)} isn't on this bar (deleted, or past its end)` : `${name(leaf.right)} has no value yet`;
  return null;
}

/**
 * Checks a condition tree.
 *
 * - `mode: "live"` checks bar `i` (the live bar) against the previous check, kept in `memory`
 *   (the first check only records). Every leaf is sampled each time, so the memory stays current.
 * - `mode: "close"` checks closed bar `i` against bar i - 1.
 */
export function check(group: Group, r: Reader, i: number, mode: "live" | "close", memory: Map<string, Sample>): CheckResult {
  const values: Record<string, number | string> = {};
  let firstMissing: string | null = null;
  const walk = (g: Group, path: string): boolean => {
    const results = g.items.map((item, k) => {
      const key = `${path}.${k}`;
      if (item.kind === "group") return walk(item, key);
      const cur = sample(item, r, i);
      const why = item.left.kind === "largestTrade" ? null : missing(item, cur);
      if (why && !firstMissing) firstMissing = why;
      let prev: Sample | undefined;
      if (mode === "close") prev = sample(item, r, i - 1);
      else {
        prev = memory.get(key);
        memory.set(key, cur);
        if (!prev) return false;
      }
      return decide(item, prev, cur, r, i, values);
    });
    if (!results.length) return false;
    return g.join === "and" ? results.every(Boolean) : results.some(Boolean);
  };
  const hit = walk(group, "w");
  return { hit, values, missing: firstMissing };
}

export type { Sample };
