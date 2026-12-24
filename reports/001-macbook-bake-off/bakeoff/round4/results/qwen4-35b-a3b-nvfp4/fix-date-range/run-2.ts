// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

// Four digits, a hyphen, a two digit month, a hyphen, a two digit day, and
// nothing else: no time part, no whitespace, no single digit fields.
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const MONTHS_PER_YEAR = 12;

const JANUARY = 1;
const FEBRUARY = 2;
const DECEMBER = 12;

// Length of every month in a common year, indexed by the 1-based month.
const COMMON_MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const SUNDAY = 0;

const SATURDAY = 6;

// `Date#getUTCDay` value for Thursday. ISO weeks run Monday to Sunday and
// week 1 of a year is the week that holds that year's first Thursday, so the
// Thursday of a week identifies the year and the week.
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

// ---- Calendar arithmetic ----------------------------------------------

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** Length of a month, `month` being 1-based. */
function daysInMonth(year: number, month: number): number {
  if (month === FEBRUARY) {
    return isLeapYear(year) ? 29 : 28;
  }

  return COMMON_MONTH_LENGTHS[month - 1];
}

/**
 * Midnight UTC of a calendar date. `Date.UTC` reads the years 0 to 99 as
 * 1900 to 1999, so those are corrected afterwards.
 */
function utcTime(year: number, month: number, day: number): number {
  const ms = Date.UTC(year, month, day);

  if (year >= 0 && year < 100) {
    const date = new Date(ms);

    date.setUTCFullYear(year, month, day);

    return date.getTime();
  }

  return ms;
}

function formatDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Midnight UTC of a `YYYY-MM-DD` string. Anything that is not the shape of a
 * date, or that does not name a real day of the calendar, is a `RangeError`.
 */
function parseDate(text: string): number {
  const match = DATE_PATTERN.exec(text);

  if (!match) {
    throw new RangeError(`not a date: ${text}`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < JANUARY || month > DECEMBER) {
    throw new RangeError(`not a date: ${text}`);
  }

  if (day < 1 || day > daysInMonth(year, month)) {
    throw new RangeError(`not a date: ${text}`);
  }

  return utcTime(year, month - 1, day);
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
  const dayOfMonth = from.getUTCDate();

  // Counting months since the epoch keeps the arithmetic exact when the
  // months run past December or back before January.
  const monthsSinceEpoch = from.getUTCFullYear() * MONTHS_PER_YEAR +
    from.getUTCMonth() + months;
  const year = Math.floor(monthsSinceEpoch / MONTHS_PER_YEAR);
  const monthIndex = monthsSinceEpoch - year * MONTHS_PER_YEAR;

  // Only the target month matters: a day the target month does not have
  // becomes its last day.
  const day = Math.min(dayOfMonth, daysInMonth(year, monthIndex + 1));

  return formatDate(utcTime(year, monthIndex, day));
}

// ---- Ranges -----------------------------------------------------------

export function eachDay(range: DateRange): string[] {
  const [start, end] = parseRange(range);
  const days: string[] = [];

  // Both ends belong to the range.
  for (let ms = start; ms <= end; ms += DAY_MS) {
    days.push(formatDate(ms));
  }

  return days;
}

export function rangesOverlap(a: DateRange, b: DateRange): boolean {
  const [aStart, aEnd] = parseRange(a);
  const [bStart, bEnd] = parseRange(b);

  // Both ends are inclusive, so ranges that merely touch share a day and do
  // overlap.
  return aStart <= bEnd && bStart <= aEnd;
}

// ---- Business days ----------------------------------------------------

function isWeekend(ms: number): boolean {
  const day = new Date(ms).getUTCDay();

  return day === SATURDAY || day === SUNDAY;
}

export function businessDays(
  range: DateRange,
  holidays: string[] = [],
): number {
  const [start, end] = parseRange(range);

  // Every holiday is parsed, even one outside the range, and the set drops
  // duplicates.
  const daysOff = new Set(holidays.map(parseDate));
  let count = 0;

  // Only the days inside the range are looked at, so a weekend holiday or a
  // holiday outside the range changes nothing.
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

  return day === SUNDAY ? 7 : day;
}

export function isoWeek(date: string): IsoWeek {
  const ms = parseDate(date);

  // Step back or forward to the Thursday of the same Monday to Sunday week.
  const thursday = ms + (THURSDAY - isoWeekday(ms)) * DAY_MS;
  const year = new Date(thursday).getUTCFullYear();

  // Thursdays are seven days apart and the first one of a year falls in the
  // first seven days of that year, so the whole week number is the zero based
  // day of the year divided by seven.
  const dayOfYear = (thursday - utcTime(year, 0, 1)) / DAY_MS;

  return { year, week: Math.floor(dayOfYear / 7) + 1 };
}
