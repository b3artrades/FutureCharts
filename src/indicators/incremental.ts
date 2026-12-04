/**
 * Incremental indicator results. A closed bar never changes, so per-bar
 * results for closed bars are kept between runs and only the forming bar is
 * recomputed on live ticks. Kept per bar series and per indicator settings;
 * a new series, a trimmed one (first bar changed) or new settings start fresh.
 */
import type { BarSeries } from "../data/barSeries";
import type { ComputeContext, Inputs } from "./types";

interface Entry {
  t0: number;
  perBar: Map<number, unknown>;
  ends: Map<string, { checked: number; end: number }>;
  state: Record<string, unknown>;
}

let store = new WeakMap<BarSeries, Map<string, Entry>>();

/** Forgets every kept result (tests: compare incremental results with a full recalculation). */
export function resetMemos(): void {
  store = new WeakMap();
}

export class Memo {
  constructor(
    private readonly ctx: ComputeContext,
    private readonly e: Entry,
  ) {}

  /** Bar k's result: computed once when the bar has closed (k < n - 1), every time for the forming bar. */
  bar<T>(k: number, fn: () => T): T {
    const closed = k < this.ctx.n - 1;
    const t = this.ctx.bars.time[k];
    if (closed && this.e.perBar.has(t)) return this.e.perBar.get(t) as T;
    const v = fn();
    if (closed) this.e.perBar.set(t, v);
    return v;
  }

  /**
   * First bar from `from` on where `test` holds (-1 if none), for tests that
   * stay true once true (a level traded through). Found ends are kept; open
   * ones resume from the last closed bar checked.
   */
  end(id: string, from: number, test: (k: number) => boolean): number {
    let m = this.e.ends.get(id);
    if (!m) {
      m = { checked: from - 1, end: -1 };
      this.e.ends.set(id, m);
    }
    if (m.end >= 0) return m.end;
    const n = this.ctx.n;
    for (let k = Math.max(from, m.checked + 1); k < n; k++) {
      if (test(k)) {
        m.end = k;
        return k;
      }
    }
    m.checked = n - 2;
    return -1;
  }

  /** Free-form state kept between runs (sequential indicators). */
  get state(): Record<string, unknown> {
    return this.e.state;
  }
}

/** The memo for an indicator (`scope`) with these inputs on this chart's series. */
export function memo(ctx: ComputeContext, scope: string, inp: Inputs, extra: unknown = ""): Memo {
  let byKey = store.get(ctx.bars);
  if (!byKey) store.set(ctx.bars, (byKey = new Map()));
  const key = `${scope}|${JSON.stringify(inp)}|${JSON.stringify(extra)}`;
  const t0 = ctx.n ? ctx.bars.time[0] : NaN;
  let e = byKey.get(key);
  if (!e || e.t0 !== t0) {
    // Keep a few settings per indicator kind (several copies on one chart); drop the oldest.
    const same = [...byKey.keys()].filter((k) => k.startsWith(`${scope}|`));
    // Enhancements run an indicator at up to 7 lengths, so keep that many plus spare.
    if (same.length >= 12) byKey.delete(same[0]);
    e = { t0, perBar: new Map(), ends: new Map(), state: {} };
    byKey.set(key, e);
  }
  return new Memo(ctx, e);
}
