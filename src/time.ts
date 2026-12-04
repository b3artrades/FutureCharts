/**
 * Time zone and CME session helpers.
 *
 * Everything internal is unix seconds (UTC). Wall-clock values are computed by
 * adding the zone's UTC offset, which is cached per hour so tight loops stay fast.
 */

/** CME Globex session times are defined in Chicago time. */
export const EXCHANGE_TZ = "America/Chicago";
/** Default display time zone for the chart. */
export const DEFAULT_DISPLAY_TZ = "America/New_York";

/**
 * Which session calendar bars and session indicators follow. "cme": Globex,
 * 17:00 CT to 16:00 CT. "crypto": around the clock, days start 00:00 UTC.
 * "stocks": US equities, days start 00:00 New York, trading 04:00–20:00 ET on
 * weekdays (regular hours 09:30–16:00 ET, the same instants as CME's 08:30–15:00 CT).
 * Set from the data source (a feed's symbols are all one kind).
 */
export type SessionProfile = "cme" | "crypto" | "stocks";
/** US stock market time zone. */
export const STOCKS_TZ = "America/New_York";
let profile: SessionProfile = "cme";

export function setSessionProfile(p: SessionProfile): void {
  profile = p;
}

export function sessionProfile(): SessionProfile {
  return profile;
}

/** Time zone the session calendar is defined in. */
export function sessionTz(): string {
  return profile === "crypto" ? "UTC" : profile === "stocks" ? STOCKS_TZ : EXCHANGE_TZ;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
const offsetCache = new Map<string, Map<number, number>>();

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

/** Seconds to add to a UTC unix time to get wall-clock time in `tz`. */
export function tzOffset(tSec: number, tz: string): number {
  const hourKey = Math.floor(tSec / 3600);
  let zoneCache = offsetCache.get(tz);
  if (!zoneCache) {
    zoneCache = new Map();
    offsetCache.set(tz, zoneCache);
  }
  const hit = zoneCache.get(hourKey);
  if (hit !== undefined) return hit;

  const probe = hourKey * 3600;
  const p: Record<string, number> = {};
  for (const part of partsFormatter(tz).formatToParts(new Date(probe * 1000))) {
    if (part.type !== "literal") p[part.type] = Number(part.value);
  }
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) / 1000;
  const off = wall - probe;
  zoneCache.set(hourKey, off);
  return off;
}

export interface WallClock {
  year: number;
  month: number; // 1-12
  day: number;
  hour: number;
  minute: number;
  second: number;
  dow: number; // 0 = Sunday
  /** Seconds since local midnight. */
  secOfDay: number;
}

export function wallClock(tSec: number, tz: string): WallClock {
  const w = tSec + tzOffset(tSec, tz);
  const d = new Date(w * 1000);
  const secOfDay = ((w % 86400) + 86400) % 86400;
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
    dow: d.getUTCDay(),
    secOfDay,
  };
}

/**
 * Globex equity index session: Sunday 17:00 CT to Friday 16:00 CT, with a
 * daily maintenance halt 16:00-17:00 CT. (Holidays are not modeled.)
 */
export function isSessionOpen(tSec: number): boolean {
  if (profile === "crypto") return true;
  if (profile === "stocks") {
    // Pre-market 04:00 to after-hours 20:00 ET, Monday to Friday (holidays not modeled).
    const s = wallClock(tSec, STOCKS_TZ);
    return s.dow >= 1 && s.dow <= 5 && s.hour >= 4 && s.hour < 20;
  }
  const w = wallClock(tSec, EXCHANGE_TZ);
  const h = w.hour;
  switch (w.dow) {
    case 6: // Saturday
      return false;
    case 0: // Sunday: opens 17:00
      return h >= 17;
    case 5: // Friday: closes 16:00
      return h < 16;
    default:
      return h !== 16;
  }
}

/** Shift so the 17:00 CT session open lands on a day boundary. */
const SESSION_SHIFT = 7 * 3600;

/**
 * Start time of the bar containing `tSec`.
 * Intraday bars that divide an hour align to the clock; everything else aligns to the session
 * open (17:00 CT), so 4H bars start at 17:00, 21:00, 01:00 ... and a daily bar
 * covers one full Globex session.
 */
export function bucketStart(tSec: number, tfSec: number): number {
  // Clock-aligned when the interval divides an hour; custom intervals (7m, 45s...) align to the session open.
  if (tfSec < 3600 && 3600 % tfSec === 0) return Math.floor(tSec / tfSec) * tfSec;
  // Crypto: days (and 4H, 2D... bars) align to 00:00 UTC.
  // Stocks: days (and 4H bars) align to midnight New York.
  const wall = profile === "crypto" ? tSec : profile === "stocks" ? tSec + tzOffset(tSec, STOCKS_TZ) : tSec + tzOffset(tSec, EXCHANGE_TZ) + SESSION_SHIFT;
  const rem = ((wall % tfSec) + tfSec) % tfSec;
  return tSec - rem;
}

/** Trading date of a session that starts at `sessionStart` (CME: named for the day it ends; crypto: the UTC day; stocks: the New York day). */
export function sessionDate(sessionStart: number): number {
  return profile === "cme" ? sessionStart + SESSION_SHIFT : sessionStart;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DOW = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const p2 = (n: number) => (n < 10 ? "0" + n : String(n));

export function fmtHM(w: WallClock): string {
  return `${p2(w.hour)}:${p2(w.minute)}`;
}
export function fmtHMS(w: WallClock): string {
  return `${p2(w.hour)}:${p2(w.minute)}:${p2(w.second)}`;
}
export function fmtDayMonth(w: WallClock): string {
  return `${w.day} ${MONTHS[w.month - 1]}`;
}
export function fmtMonth(w: WallClock): string {
  return MONTHS[w.month - 1];
}
export function fmtFullDate(w: WallClock): string {
  return `${DOW[w.dow]} ${w.day} ${MONTHS[w.month - 1]} '${String(w.year).slice(2)}`;
}

/** Short zone label like "ET" / "CT" for known zones, else the IANA name. */
export function tzLabel(tz: string): string {
  const known: Record<string, string> = {
    "America/New_York": "New York (ET)",
    "America/Chicago": "Chicago (CT)",
    "America/Los_Angeles": "Los Angeles (PT)",
    "Europe/London": "London",
    UTC: "UTC",
  };
  return known[tz] ?? tz;
}
