// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** `Date#getUTCDay()` values of the two weekend days (Sunday = 0 ... Saturday = 6). */
const SUNDAY = 0;
const SATURDAY = 6;

/**
 * ISO-8601 indexes the days of a week from Monday = 0 to Sunday = 6, so
 * Thursday sits at index 3. The Thursday of a week decides which year and
 * which week number the date belongs to.
 */
const THURSDAY = 3;

/** Length of each month in a common year, indexed by 0-based month. */
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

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

/** `monthIndex` is 0-based (0 = January). */
function daysInMonth(year: number, monthIndex: number): number {
  if (monthIndex !== 1) {
    return DAYS_IN_MONTH[monthIndex];
  }

  return isLeapYear(year) ? 29 : 28;
}

/** Smallest possible day of the month, for clamping an overflowing day. */
function clampDay(year: number, monthIndex: number, day: number): number {
  return Math.min(day, daysInMonth(year, monthIndex));
}

// ---- Parsing ----------------------------------------------------------

/**
 * Parses a `YYYY-MM-DD` string into a UTC timestamp. The string must match
 * the shape *and* name a real calendar day; anything else throws a
 * `RangeError`.
 */
function parseDate(text: string): number {
  const match = typeof text === "string" ? DATE_PATTERN.exec(text) : null;

  if (!match) {
    throw new RangeError(`not a date: ${text}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);

  if (month < 0 || month > 11 || day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`not a date: ${text}`);
  }

  return Date.UTC(year, month, day);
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

/**
 * Moves `date` by `months` calendar months, keeping the day of the month
 * when it exists in the target month and falling back to the last day of
 * the target month otherwise. Only the target month is considered, so
 * stepping over a short month on the way has no effect.
 */
export function addMonths(date: string, months: number): string {
  if (!Number.isInteger(months)) {
    throw new RangeError("months must be an integer");
  }

  const from = new Date(parseDate(date));
  const totalMonths =
    from.getUTCFullYear() * 12 + from.getUTCMonth() + months;
  const year = Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12;
  const day = clampDay(year, month, from.getUTCDate());

  return formatDate(Date.UTC(year, month, day));
}

// ---- Ranges -----------------------------------------------------------

/** Every day of the range, both ends included, oldest first. */
export function eachDay(range: DateRange): string[] {
  const [start, end] = parseRange(range);
  const days: string[] = [];

  for (let ms = start; ms <= end; ms += DAY_MS) {
    days.push(formatDate(ms));
  }

  return days;
}

/** `true` when the two inclusive ranges share at least one day. */
export function rangesOverlap(a: DateRange, b: DateRange): boolean {
  const [aStart, aEnd] = parseRange(a);
  const [bStart, bEnd] = parseRange(b);

  return aStart <= bEnd && bStart <= aEnd;
}

// ---- Business days ----------------------------------------------------

function isWeekend(ms: number): boolean {
  const day = new Date(ms).getUTCDay();

  return day === SUNDAY || day === SATURDAY;
}

/**
 * Counts the days of the range that are not a weekend and not a holiday.
 * Holidays are deduplicated, and those landing on a weekend or outside the
 * range simply do not affect the count.
 */
export function businessDays(
  range: DateRange,
  holidays: string[] = [],
): number {
  const [start, end] = parseRange(range);
  const daysOff = new Set<number>();

  for (const holiday of holidays) {
    daysOff.add(parseDate(holiday));
  }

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

/**
 * The ISO-8601 week of `date`: weeks run Monday to Sunday, week 1 is the
 * week holding the year's first Thursday, and the reported year is the
 * year that week belongs to.
 */
export function isoWeek(date: string): IsoWeek {
  const thursday = new Date(parseDate(date));
  const isoDayOfWeek = (thursday.getUTCDay() + 6) % 7;

  thursday.setUTCDate(thursday.getUTCDate() + THURSDAY - isoDayOfWeek);

  const year = thursday.getUTCFullYear();
  const dayOfYear = (thursday.getTime() - Date.UTC(year, 0, 1)) / DAY_MS;

  return { year, week: Math.floor(dayOfYear / 7) + 1 };
}
