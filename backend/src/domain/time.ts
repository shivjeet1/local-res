// src/domain/time.ts
//
// Reporting must use the restaurant's timezone, not the server's local zone.
// All ranges returned here are absolute UTC instants ready for Prisma.

export function dateKeyInTimeZone(date: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: safeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

function safeZone(timeZone: string): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
    return timeZone;
  } catch {
    return "UTC";
  }
}

function timeZoneOffsetMs(date: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: safeZone(timeZone),
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(date);

  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const asUtc = Date.UTC(
    get("year"), get("month") - 1, get("day"),
    get("hour") % 24, get("minute"), get("second"),
  );
  return asUtc - date.getTime();
}

/** UTC instant for 00:00:00 local time on YYYY-MM-DD in `timeZone`. */
export function zonedDayStart(dateKey: string, timeZone: string): Date {
  const [y, m, d] = dateKey.split("-").map(Number);
  if (!y || !m || !d) throw new Error(`Invalid date: ${dateKey}`);

  let ts = Date.UTC(y, m - 1, d);
  // Two passes handle DST offset changes around the target date.
  for (let i = 0; i < 2; i++) {
    ts = Date.UTC(y, m - 1, d) - timeZoneOffsetMs(new Date(ts), timeZone);
  }
  return new Date(ts);
}

export function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

export interface DayRange {
  dateKey: string;
  start:   Date;
  end:     Date;
}

/** Half-open-ish inclusive range for one local calendar day. */
export function dayRange(dateKey: string, timeZone: string): DayRange {
  const start = zonedDayStart(dateKey, timeZone);
  const nextStart = zonedDayStart(addDays(dateKey, 1), timeZone);
  const end = new Date(nextStart.getTime() - 1);
  return { dateKey, start, end };
}

/** Last N local calendar days ending on `todayKey`, inclusive. */
export function recentDayRanges(todayKey: string, days: number, timeZone: string): DayRange[] {
  const result: DayRange[] = [];
  for (let i = days - 1; i >= 0; i--) {
    result.push(dayRange(addDays(todayKey, -i), timeZone));
  }
  return result;
}
