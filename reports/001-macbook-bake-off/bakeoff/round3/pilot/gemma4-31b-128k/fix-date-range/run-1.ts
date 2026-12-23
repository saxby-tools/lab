// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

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

// ---- Parsing ----------------------------------------------------------

function parseDate(text: string): number {
  const match = DATE_PATTERN.exec(text);

  if (!match) {
    throw new RangeError(`not a date: ${text}`);
  }

  const year = parseInt(match[1], 10);
  const month = parseInt(match[2], 10);
  const day = parseInt(match[3], 10);

  if (year < 1900 || year > 2999) {
    throw new RangeError(`year out of range: ${text}`);
  }

  // Date.UTC creates a date object. We must verify the components to ensure
  // the date is real (e.g., 2025-02-30 is not allowed).
  const ms = Date.UTC(year, month - 1, day);
  const date = new Date(ms);

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new RangeError(`not a date: ${text}`);
  }

  return ms;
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

  const startMs = parseDate(date);
  const start = new Date(startMs);
  const year = start.getUTCFullYear();
  const month = start.getUTCMonth();
  const day = start.getUTCDate();

  const totalMonths = month + months;
  const targetYear = year + Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;

  // Determine the last day of the target month to handle clipping
  const lastDayOfTargetMonth = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const finalDay = Math.min(day, lastDayOfTargetMonth);

  return formatDate(Date.UTC(targetYear, targetMonth, finalDay));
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

export function businessDays(
  range: DateRange,
  holidays: string[] = [],
): number {
  const [start, end] = parseRange(range);
  
  // Holidays are validated and stored in a Set to handle duplicates and O(1) lookup
  const holidaySet = new Set<number>();
  for (const h of holidays) {
    holidaySet.add(parseDate(h));
  }

  let count = 0;
  for (let ms = start; ms <= end; ms += DAY_MS) {
    const date = new Date(ms);
    const dayOfWeek = date.getUTCDay();

    const isWeekend = dayOfWeek === SATURDAY || dayOfWeek === SUNDAY;
    const isHoliday = holidaySet.has(ms);

    if (!isWeekend && !isHoliday) {
      count++;
    }
  }

  return count;
}

// ---- ISO weeks --------------------------------------------------------

export function isoWeek(date: string): IsoWeek {
  const ms = parseDate(date);
  const d = new Date(ms);
  const dayOfWeek = d.getUTCDay(); // 0: Sun, 1: Mon, ..., 6: Sat

  // ISO 8601: Week 1 contains the first Thursday of the year.
  // We find the Thursday of the current week.
  // JS getUTCDay mapping: Sun=0, Mon=1, Tue=2, Wed=3, Thu=4, Fri=5, Sat=6.
  const diffToThursday = THURSDAY - dayOfWeek;
  const thursdayMs = ms + diffToThursday * DAY_MS;
  const thursday = new Date(thursdayMs);

  const year = thursday.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1);
  
  // Calculate days between Jan 1st of the ISO year and the current week's Thursday
  const daysSinceJan1 = Math.floor((thursdayMs - jan1) / DAY_MS);
  const week = Math.floor(daysSinceJan1 / 7) + 1;

  return { year, week };
}
