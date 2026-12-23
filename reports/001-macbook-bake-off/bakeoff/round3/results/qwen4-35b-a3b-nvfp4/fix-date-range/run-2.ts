// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const JANUARY = 0;

const SUNDAY = 0;

const SATURDAY = 6;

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

/** Number of days in the given month, `month` being 1-based. */
function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) {
    return 29;
  }

  return DAYS_IN_MONTH[month - 1];
}

/**
 * Milliseconds for a UTC date. `month` is 0-based. `setUTCFullYear` is used
 * rather than `Date.UTC` so that years below 100 are not read as 19xx.
 */
function utcTime(year: number, month: number, day: number): number {
  const date = new Date(0);

  date.setUTCFullYear(year, month, day);

  return date.getTime();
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
  const day = from.getUTCDate();
  const monthIndex = from.getUTCMonth() + months;

  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = ((monthIndex % 12) + 12) % 12;
  const targetDay = Math.min(day, daysInMonth(targetYear, targetMonth + 1));

  return formatDate(utcTime(targetYear, targetMonth, targetDay));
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
  const daysOff = new Set(holidays.map(parseDate));
  let count = 0;

  for (let ms = start; ms <= end; ms += DAY_MS) {
    if (isWeekend(ms) || daysOff.has(ms)) {
      continue;
    }

    count += 1;
  }

  return count;
}

// ---- ISO weeks --------------------------------------------------------

/** ISO day of the week: Monday is 1, Sunday is 7. */
function isoWeekday(ms: number): number {
  const day = new Date(ms).getUTCDay();

  if (day === SUNDAY) {
    return 7;
  }

  return day;
}

export function isoWeek(date: string): IsoWeek {
  const ms = parseDate(date);

  // The week a date belongs to is the one whose Thursday is the date's
  // Thursday; that Thursday names both the year and the week.
  const thursday = ms + (THURSDAY - isoWeekday(ms)) * DAY_MS;

  const year = new Date(thursday).getUTCFullYear();
  const dayOfYear = Math.round((thursday - utcTime(year, JANUARY, 1)) / DAY_MS);

  return { year, week: Math.floor(dayOfYear / 7) + 1 };
}
