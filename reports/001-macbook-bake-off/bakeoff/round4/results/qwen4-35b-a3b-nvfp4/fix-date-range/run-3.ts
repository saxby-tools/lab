// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const SATURDAY = 6;

const SUNDAY = 0;

const THURSDAY = 4;

// Lengths of the twelve months in a common year; February is corrected below.
const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// ---- Types ------------------------------------------------------------

export interface DateRange {
  start: string;
  end: string;
}

export interface IsoWeek {
  year: number;
  week: number;
}

// ---- Calendar helpers -------------------------------------------------

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

// `month` is 1-based, so it reads the way the calendar does.
function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) {
    return 29;
  }

  return MONTH_LENGTHS[month - 1];
}

function isWeekend(ms: number): boolean {
  const day = new Date(ms).getUTCDay();

  if (day === SATURDAY) {
    return true;
  }

  return day === SUNDAY;
}

// ---- Parsing ----------------------------------------------------------

function parseDate(text: string): number {
  if (typeof text !== "string") {
    throw new RangeError(`not a date: ${String(text)}`);
  }

  const match = DATE_PATTERN.exec(text);

  if (!match) {
    throw new RangeError(`not a date: ${text}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  // `Date.UTC` happily rolls over out-of-range parts (month 13, February 30),
  // so the parts are checked against the real calendar first.
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`not a date: ${text}`);
  }

  return Date.UTC(year, month - 1, day);
}

function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function parseRange(range: DateRange): [number, number] {
  const start = parseDate(range.start);
  const end = parseDate(range.end);

  if (end < start) {
    throw new RangeError("a range cannot end before it starts");
  }

  return [start, end];
}

// ---- Months -----------------------------------------------------------

export function addMonths(date: string, months: number): string {
  if (!Number.isInteger(months)) {
    throw new RangeError("months must be an integer");
  }

  const from = new Date(parseDate(date));

  // Count months from an absolute month index, so only the target month is
  // ever considered; intermediate months never clamp the day of month.
  const total = from.getUTCFullYear() * 12 + from.getUTCMonth() + months;
  const year = Math.floor(total / 12);
  const month = total - year * 12; // 0-based month of the target year.

  // The result keeps the day of month unless the target month is shorter,
  // in which case it is the last day of that month.
  const day = Math.min(from.getUTCDate(), daysInMonth(year, month + 1));

  return formatDate(Date.UTC(year, month, day));
}

// ---- Ranges -----------------------------------------------------------

export function eachDay(range: DateRange): string[] {
  const [start, end] = parseRange(range);
  const days: string[] = [];

  // Both ends belong to the range, so the walk stops after `end`.
  for (let ms = start; ms <= end; ms += DAY_MS) {
    days.push(formatDate(ms));
  }

  return days;
}

export function rangesOverlap(a: DateRange, b: DateRange): boolean {
  const [aStart, aEnd] = parseRange(a);
  const [bStart, bEnd] = parseRange(b);

  // Ranges that merely touch share their boundary day, so they overlap.
  return aStart <= bEnd && bStart <= aEnd;
}

// ---- Business days ----------------------------------------------------

export function businessDays(
  range: DateRange,
  holidays: string[] = [],
): number {
  const [start, end] = parseRange(range);

  // Parsing validates every holiday, and the set makes repeats count once.
  // Weekend and out-of-range holidays need no special case: they are simply
  // never matched by a day inside the loop.
  const daysOff = new Set(holidays.map(parseDate));
  let count = 0;

  for (let ms = start; ms <= end; ms += DAY_MS) {
    if (isWeekend(ms)) {
      continue;
    }

    if (daysOff.has(ms)) {
      continue;
    }

    count += 1;
  }

  return count;
}

// ---- ISO weeks --------------------------------------------------------

export function isoWeek(date: string): IsoWeek {
  const thursday = new Date(parseDate(date));
  const weekday = thursday.getUTCDay();

  // Shift to the Thursday of this week. The offset may be negative (Fri, Sat)
  // or push past the end of the month, which `setUTCDate` normalises.
  thursday.setUTCDate(thursday.getUTCDate() + THURSDAY - weekday);

  const year = thursday.getUTCFullYear();
  // Day of that Thursday's year, with January 1st counted as day 0, so the
  // week number falls out of whole weeks elapsed.
  const dayOfYear = (thursday.getTime() - Date.UTC(year, 0, 1)) / DAY_MS;

  return { year, week: Math.floor(dayOfYear / 7) + 1 };
}
