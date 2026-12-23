// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Days per month, January first; February is adjusted for leap years. */
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const SATURDAY = 6;

const SUNDAY = 0;

const THURSDAY = 4;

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

/** `month` is one-based, like the month part of a date string. */
function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) {
    return 29;
  }

  return DAYS_IN_MONTH[month - 1];
}

/**
 * Milliseconds at midnight UTC for a validated calendar day. `Date.UTC`
 * reads years 0-99 as 1900-1999, so the year is pinned explicitly to keep
 * the parse/format round trip exact.
 */
function utcTime(year: number, month: number, day: number): number {
  const at = new Date(Date.UTC(year, month, day));

  if (at.getUTCFullYear() !== year) {
    at.setUTCFullYear(year, month, day);
  }

  return at.getTime();
}

// ---- Parsing ----------------------------------------------------------

function parseDate(text: string): number {
  const match = DATE_PATTERN.exec(text);

  if (!match) {
    throw new RangeError(`not a date: ${text}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`not a date: ${text}`);
  }

  return utcTime(year, month - 1, day);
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
  const year = from.getUTCFullYear();
  const monthIndex = from.getUTCMonth() + months;

  // Split year and month so a negative or out-of-range offset still lands
  // on the intended month rather than rolling over from the source date.
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;

  // Only the target month's length matters; a day the month cannot hold
  // clamps to that month's last day.
  const day = Math.min(
    from.getUTCDate(),
    daysInMonth(targetYear, targetMonth + 1),
  );

  return formatDate(utcTime(targetYear, targetMonth, day));
}

// ---- Ranges -----------------------------------------------------------

export function eachDay(range: DateRange): string[] {
  const [start, end] = parseRange(range);
  const days: string[] = [];

  for (let ms = start; ms <= end; ms += DAY_MS) {
    days.push(formatDate(ms));
  }

  return days;
}

export function rangesOverlap(a: DateRange, b: DateRange): boolean {
  const [aStart, aEnd] = parseRange(a);
  const [bStart, bEnd] = parseRange(b);

  // Both ends are part of a range, so touching ranges overlap.
  return aStart <= bEnd && bStart <= aEnd;
}

// ---- Business days ----------------------------------------------------

function isWeekend(ms: number): boolean {
  const day = new Date(ms).getUTCDay();

  if (day === SATURDAY) {
    return true;
  }

  return day === SUNDAY;
}

export function businessDays(
  range: DateRange,
  holidays: string[] = [],
): number {
  const [start, end] = parseRange(range);

  // Validated up front, including holidays outside the range; a Set makes
  // repeats count once and ignores days the range does not contain.
  const daysOff = new Set(holidays.map((holiday) => parseDate(holiday)));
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
  const week = new Date(parseDate(date));

  // Monday is 1 and Sunday is 7, so a Sunday belongs to the week ending on
  // the day itself and not to the week that starts the next day.
  const isoDayOfWeek = ((week.getUTCDay() + 6) % 7) + 1;

  // The Thursday of the week decides both the year and the week number.
  week.setUTCDate(week.getUTCDate() + THURSDAY - isoDayOfWeek);

  const year = week.getUTCFullYear();
  const dayOfYear = (week.getTime() - utcTime(year, 0, 1)) / DAY_MS;

  return { year, week: Math.floor(dayOfYear / 7) + 1 };
}
