import type { BarSeries } from "../data/barSeries";
import { fmtFullDate, fmtHM, fmtHMS, fmtMonth, sessionDate, wallClock } from "../time";
import type { TimeScale } from "./timeScale";

export interface TimeTick {
  x: number;
  label: string;
  /** Higher-level boundary (new day / month / year): drawn brighter. */
  major: boolean;
}

const MIN = 60;
const HOUR = 3600;
const DAY = 86400;
const INTERVALS = [1, 5, 10, 15, 30, MIN, 2 * MIN, 5 * MIN, 10 * MIN, 15 * MIN, 30 * MIN, HOUR, 2 * HOUR, 3 * HOUR, 4 * HOUR, 6 * HOUR, 12 * HOUR, DAY, 7 * DAY, 30 * DAY, 91 * DAY, 365 * DAY];
const LABEL_GAP_PX = 90;

/** Time used for labels: daily+ bars are labeled by trading date, not session start. */
export function labelTime(t: number, tfSec: number): number {
  return tfSec >= DAY ? sessionDate(t) : t;
}

/** Picks a label interval for the zoom level and emits one label per boundary crossed. */
export function timeTicks(series: BarSeries, ts: TimeScale, tfSec: number, tz: string): TimeTick[] {
  const { from, to } = ts.visibleRange();
  if (to < from) return [];
  const barsPerLabel = LABEL_GAP_PX / ts.barSpacing;
  const interval = INTERVALS.find((iv) => iv >= tfSec && iv / tfSec >= barsPerLabel) ?? 365 * DAY;

  const ticks: TimeTick[] = [];
  let prevKey = from > 0 ? key(labelTime(series.time[from - 1], tfSec), interval, tz) : null;
  let prevDay = from > 0 ? dayKey(labelTime(series.time[from - 1], tfSec), tz) : null;
  let lastX = -Infinity;
  for (let i = from; i <= to; i++) {
    const t = labelTime(series.time[i], tfSec);
    const k = key(t, interval, tz);
    const d = dayKey(t, tz);
    if (prevKey !== null && k !== prevKey) {
      const x = ts.indexToX(i);
      const w = wallClock(t, tz);
      let label: string;
      let major = false;
      if (interval >= 365 * DAY) {
        label = String(w.year);
        major = true;
      } else if (interval >= 30 * DAY) {
        label = w.month === 1 ? String(w.year) : fmtMonth(w);
        major = w.month === 1;
      } else if (interval >= DAY) {
        if (w.month !== wallClock(labelTime(series.time[i - 1], tfSec), tz).month) {
          label = w.month === 1 ? String(w.year) : fmtMonth(w);
          major = true;
        } else label = String(w.day);
      } else if (d !== prevDay) {
        label = String(w.day);
        major = true;
      } else {
        label = interval < MIN ? fmtHMS(w) : fmtHM(w);
      }
      if (x - lastX >= LABEL_GAP_PX * 0.6) {
        ticks.push({ x, label, major });
        lastX = x;
      } else if (major && ticks.length) {
        // A day/month boundary wins over a nearby time label.
        ticks[ticks.length - 1] = { x, label, major };
        lastX = x;
      }
    }
    prevKey = k;
    prevDay = d;
  }
  return ticks;
}

function dayKey(t: number, tz: string): number {
  const w = wallClock(t, tz);
  return w.year * 400 + w.month * 32 + w.day;
}

function key(t: number, interval: number, tz: string): number {
  const w = wallClock(t, tz);
  if (interval >= 365 * DAY) return w.year;
  if (interval >= 91 * DAY) return w.year * 4 + Math.floor((w.month - 1) / 3);
  if (interval >= 30 * DAY) return w.year * 12 + w.month;
  if (interval >= 7 * DAY) {
    // Week key: days since epoch of the local date, grouped by Monday-start week.
    const localDays = Math.floor(Date.UTC(w.year, w.month - 1, w.day) / 86400000);
    return Math.floor((localDays + 3) / 7);
  }
  if (interval >= DAY) return dayKey(t, tz);
  // Intraday: bucket local seconds-of-day; include the date so midnight always crosses.
  return dayKey(t, tz) * 100000 + Math.floor(w.secOfDay / interval);
}

/** Text for the crosshair label on the time axis. */
export function crosshairTimeLabel(t: number, tfSec: number, tz: string): string {
  const w = wallClock(labelTime(t, tfSec), tz);
  if (tfSec >= DAY) return fmtFullDate(w);
  return `${fmtFullDate(w)}   ${tfSec < MIN ? fmtHMS(w) : fmtHM(w)}`;
}
