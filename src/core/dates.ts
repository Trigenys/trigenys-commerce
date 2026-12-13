/**
 * Business-calendar helpers. A business date is a local calendar day (YYYY-MM-DD)
 * in the shop's time zone (default Africa/Douala). Calendar arithmetic is done on
 * plain dates in UTC so it never depends on the host time zone.
 */

export type Period = "day" | "week" | "month";
export const PERIODS: readonly Period[] = ["day", "week", "month"];

export interface DateRange {
  from: string;
  to: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Accepts ISO 8601 instants with an explicit offset or Z. */
export function isIsoInstant(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
}

function parts(instant: Date, timeZone: string): Record<string, string> {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const out: Record<string, string> = {};
  for (const p of fmt.formatToParts(instant)) out[p.type] = p.value;
  return out;
}

export function businessDate(instant: Date, timeZone: string): string {
  const p = parts(instant, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
}

/** Local wall-clock time HH:MM. */
export function localTime(instant: Date, timeZone: string): string {
  const p = parts(instant, timeZone);
  return `${p.hour}:${p.minute}`;
}

function toUtc(date: string): Date {
  return new Date(`${date}T00:00:00Z`);
}

function fmt(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const d = toUtc(date);
  d.setUTCDate(d.getUTCDate() + days);
  return fmt(d);
}

/** `date` moved by whole months, the day clamped to the target month (2026-03-31 - 1 month = 2026-02-28). */
export function addMonths(date: string, months: number): string {
  const d = toUtc(date);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return fmt(d);
}

/** Range of the period that contains `date` (weeks start on Monday). */
export function periodRange(period: Period, date: string): DateRange {
  const d = toUtc(date);
  if (period === "day") return { from: date, to: date };
  if (period === "week") {
    const offset = (d.getUTCDay() + 6) % 7; // Monday = 0
    const from = addDays(date, -offset);
    return { from, to: addDays(from, 6) };
  }
  const from = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
  const to = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
  return { from: fmt(from), to: fmt(to) };
}

/** Range of the period immediately before the one containing `date`. */
export function previousPeriodRange(period: Period, date: string): DateRange {
  const current = periodRange(period, date);
  return periodRange(period, addDays(current.from, -1));
}

/** True when HH:MM `time` falls in the quiet window [start, end), which may wrap midnight. */
export function inQuietHours(time: string, start: string, end: string): boolean {
  if (start === end) return false;
  return start < end ? time >= start && time < end : time >= start || time < end;
}

const WEEKDAYS = ["dimanche", "lundi", "mardi", "mercredi", "jeudi", "vendredi", "samedi"];
const MONTHS = [
  "janvier", "février", "mars", "avril", "mai", "juin",
  "juillet", "août", "septembre", "octobre", "novembre", "décembre",
];

/** French label of a period: "mardi 10 décembre", "semaine du 7 au 13 décembre", "décembre 2026". */
export function periodLabel(period: Period, date: string): string {
  const range = periodRange(period, date);
  const from = toUtc(range.from);
  const to = toUtc(range.to);
  if (period === "day") return `${WEEKDAYS[from.getUTCDay()]} ${from.getUTCDate()} ${MONTHS[from.getUTCMonth()]}`;
  if (period === "month") return `${MONTHS[from.getUTCMonth()]} ${from.getUTCFullYear()}`;
  const sameMonth = from.getUTCMonth() === to.getUTCMonth();
  return sameMonth
    ? `semaine du ${from.getUTCDate()} au ${to.getUTCDate()} ${MONTHS[to.getUTCMonth()]}`
    : `semaine du ${from.getUTCDate()} ${MONTHS[from.getUTCMonth()]} au ${to.getUTCDate()} ${MONTHS[to.getUTCMonth()]}`;
}
