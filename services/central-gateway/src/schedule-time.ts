// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Commercial
/** Calendar times are civil minutes in the saved zone. Intervals are elapsed
 * minutes anchored to an absolute instant, so DST never stretches an interval. */
export type ScheduleRule =
  | { kind: "interval"; timeZone: string; minutes: number; anchor: number }
  | { kind: "once"; timeZone: string; date: string; at: string }
  | { kind: "daily" | "weekdays" | "weekly"; timeZone: string; at: string; days?: number[] };

const MINUTE = 60_000, DAY = 86_400_000;
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string) {
  if (!zone || /^[+-]/.test(zone)) throw Error("SCHEDULE_ZONE_INVALID");
  let value = formatters.get(zone);
  if (value) return value;
  try {
    value = new Intl.DateTimeFormat("en-CA", {timeZone:zone,calendar:"gregory",numberingSystem:"latn",hourCycle:"h23",
      year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
  } catch { throw Error("SCHEDULE_ZONE_INVALID"); }
  formatters.set(zone,value);
  return value;
}

/** UTC arithmetic here is only an index over calendar fields; it is not the
 * execution instant until local-to-zone conversion round trips successfully. */
function wall(instant: number, zone: string): number {
  const parts = formatter(zone).formatToParts(instant);
  const number = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find(p=>p.type===type)?.value);
  return Date.UTC(number("year"), number("month") - 1, number("day"), number("hour"), number("minute"));
}

function resolveMinute(local: number, zone: string): number | undefined {
  // Probe both sides of offset changes, including non-hour changes and date-line
  // moves. Gaps are skipped. A repeated clock minute has one trigger, the first.
  const offsets = new Set<number>();
  for (const sample of [local - 2 * DAY, local, local + 2 * DAY]) offsets.add(wall(sample,zone) - sample);
  const valid = [...offsets].map(offset=>local-offset).filter(instant=>wall(instant,zone)===local);
  return valid.length ? Math.min(...valid) : undefined;
}

function dateAndTime(date: string, at: string) {
  const value = Date.parse(`${date}T${at}:00Z`);
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(value) || new Date(value).toISOString().slice(0,10)!==date) throw Error("SCHEDULE_DATE_INVALID");
  return value;
}

export function scheduleRule(input: unknown, now: number): ScheduleRule {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw Error("SCHEDULE_RULE_INVALID");
  const data = input as Record<string,unknown>;
  const { kind, timeZone, at } = data;
  if (typeof timeZone !== "string") throw Error("SCHEDULE_ZONE_INVALID");
  formatter(timeZone);
  if (kind === "interval") {
    const minutes = Number(data.minutes), anchor = data.anchor ?? Math.floor(now / MINUTE) * MINUTE + minutes * MINUTE;
    if (typeof data.minutes !== "number" || !Number.isSafeInteger(minutes) || minutes < 1 || !Number.isSafeInteger(minutes * MINUTE)
      || typeof anchor !== "number" || !Number.isSafeInteger(anchor) || !Number.isFinite(new Date(anchor).getTime())) throw Error("SCHEDULE_INTERVAL_INVALID");
    return {kind, timeZone, minutes, anchor};
  }
  if (typeof at !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(at)) throw Error("SCHEDULE_TIME_INVALID");
  if (kind === "once" && typeof data.date === "string") {
    if (resolveMinute(dateAndTime(data.date,at),timeZone) === undefined) throw Error("SCHEDULE_LOCAL_TIME_MISSING: 本地时间不存在，请另选时刻");
    return {kind,timeZone,at,date:data.date};
  }
  if (kind === "daily" || kind === "weekdays") return {kind,timeZone,at};
  if (kind === "weekly" && Array.isArray(data.days) && data.days.length && data.days.every(n=>Number.isInteger(n) && n>=0 && n<=6)) {
    return {kind,timeZone,at,days:[...new Set<number>(data.days)].sort()};
  }
  throw Error("SCHEDULE_RULE_INVALID");
}

function occurrence(rule: ScheduleRule, reference: number, direction: 1 | -1) {
  if (!Number.isFinite(reference)) throw Error("SCHEDULE_TIME_INVALID");
  if (rule.kind === "interval") {
    const step = rule.minutes * MINUTE;
    const index = Math.floor((reference - rule.anchor) / step) + (direction > 0 ? 1 : 0);
    const candidate = rule.anchor + Math.max(index,0) * step;
    if (direction < 0 && index < 0) return;
    if (!Number.isSafeInteger(candidate) || !Number.isFinite(new Date(candidate).getTime())) throw Error("SCHEDULE_INTERVAL_INVALID");
    return candidate;
  }
  const matches = (value: number) => direction > 0 ? value > reference : value <= reference;
  if (rule.kind === "once") {
    const instant = resolveMinute(dateAndTime(rule.date,rule.at),rule.timeZone);
    return instant !== undefined && matches(instant) ? instant : undefined;
  }
  const minutes = Number(rule.at.slice(0,2))*60 + Number(rule.at.slice(3));
  const localDate = Math.floor(wall(reference,rule.timeZone)/DAY) * DAY;
  // A valid weekly rule repeats within a week. A date skipped by a time-zone
  // transition just moves the search to the following matching date.
  for (let day = 0; day < 22; day++) {
    const candidate = localDate + direction * day * DAY;
    const weekday = new Date(candidate).getUTCDay();
    if (rule.kind === "weekdays" && (weekday === 0 || weekday === 6)) continue;
    if (rule.kind === "weekly" && !rule.days?.includes(weekday)) continue;
    const instant = resolveMinute(candidate + minutes * MINUTE,rule.timeZone);
    if (instant !== undefined && matches(instant)) return instant;
  }
  throw Error("SCHEDULE_RULE_INVALID");
}

/** Always advance from the last persisted instant, never the current wall minute. */
export function nextOccurrence(rule: ScheduleRule, after: number) {
  return occurrence(rule,after,1);
}
export function lastOccurrence(rule: ScheduleRule, at: number) {
  return occurrence(rule,at,-1);
}
export function previewOccurrences(rule: ScheduleRule, now: number) {
  const times: number[] = [];
  for (let i=0; i<5; i++) {
    const instant = nextOccurrence(rule,times.at(-1) ?? now);
    if (instant === undefined) break;
    times.push(instant);
  }
  return times;
}
