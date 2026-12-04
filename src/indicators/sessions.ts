/**
 * Per-bar session facts for CME equity index futures, computed once per series.
 * Globex session: 17:00 CT to 16:00 CT next day. RTH: 08:30 to 15:00 CT.
 */
import type { BarSeries } from "../data/barSeries";
import { EXCHANGE_TZ, bucketStart, sessionDate, sessionProfile, sessionTz, wallClock } from "../time";

export const RTH_START_MIN = 8 * 60 + 30; // 08:30 CT
export const RTH_END_MIN = 15 * 60; // 15:00 CT

export interface SessionInfo {
  /** Globex session start (unix s) of each bar. */
  sessionStart: Float64Array;
  /** Running session number (0, 1, 2...). */
  sessionId: Int32Array;
  /** Minutes since midnight, Chicago time. */
  ctMinute: Int16Array;
  /** Minutes since midnight, New York time. */
  etMinute: Int16Array;
  /** Bar opens inside regular trading hours. */
  rth: Uint8Array;
  /** Week number (Monday-based) of the session's trading date. */
  weekId: Int32Array;
  /** year*12 + month of the session's trading date. */
  monthId: Int32Array;
  /** Index of the first bar of each session, by session number. */
  sessionFirstBar: number[];
}

const cache = new WeakMap<BarSeries, { length: number; lastTime: number; info: SessionInfo }>();

export function sessionInfo(s: BarSeries): SessionInfo {
  const hit = cache.get(s);
  if (hit && hit.length === s.length && hit.lastTime === s.lastTime) return hit.info;
  const n = s.length;
  const info: SessionInfo = {
    sessionStart: new Float64Array(n),
    sessionId: new Int32Array(n),
    ctMinute: new Int16Array(n),
    etMinute: new Int16Array(n),
    rth: new Uint8Array(n),
    weekId: new Int32Array(n),
    monthId: new Int32Array(n),
    sessionFirstBar: [],
  };
  // Crypto trades around the clock: every bar counts as regular hours.
  const allDay = sessionProfile() === "crypto";
  const dayTz = sessionTz();
  let sid = -1;
  let prevStart = NaN;
  for (let i = 0; i < n; i++) {
    const t = s.time[i];
    const start = bucketStart(t, 86400);
    if (start !== prevStart) {
      sid++;
      prevStart = start;
      info.sessionFirstBar.push(i);
    }
    info.sessionStart[i] = start;
    info.sessionId[i] = sid;
    const ct = wallClock(t, EXCHANGE_TZ);
    const et = wallClock(t, "America/New_York");
    info.ctMinute[i] = ct.hour * 60 + ct.minute;
    info.etMinute[i] = et.hour * 60 + et.minute;
    info.rth[i] = allDay || (info.ctMinute[i] >= RTH_START_MIN && info.ctMinute[i] < RTH_END_MIN) ? 1 : 0;
    const d = wallClock(sessionDate(start), dayTz);
    const localDays = Math.floor(Date.UTC(d.year, d.month - 1, d.day) / 86400000);
    info.weekId[i] = Math.floor((localDays + 3) / 7);
    info.monthId[i] = d.year * 12 + d.month;
  }
  cache.set(s, { length: n, lastTime: s.lastTime, info });
  return info;
}

/** True if a bar of this timeframe can carry intraday session logic. */
export function isIntraday(tfSeconds: number): boolean {
  return tfSeconds < 86400;
}

/** Parses "HHMM-HHMM" into [startMinute, endMinute]; handles ranges that cross midnight. */
export function parseRange(text: string): [number, number] | null {
  const m = /^\s*(\d{2}):?(\d{2})\s*-\s*(\d{2}):?(\d{2})\s*$/.exec(String(text));
  if (!m) return null;
  const a = Number(m[1]) * 60 + Number(m[2]);
  const b = Number(m[3]) * 60 + Number(m[4]);
  if (a > 1440 || b > 1440) return null;
  return [a, b];
}

export function inRange(minute: number, r: [number, number]): boolean {
  return r[0] <= r[1] ? minute >= r[0] && minute < r[1] : minute >= r[0] || minute < r[1];
}
