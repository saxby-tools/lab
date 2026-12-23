// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

const SATURDAY = 6;

const SUNDAY = 0;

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

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const ms = Date.UTC(year, month - 1, day);
  const d = new Date(ms);

  // Reject impossible calendar dates such as 2025-02-30 or 2023-02-29.
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day
  ) {
    throw new RangeError(`not a date: ${text}`);
  }

  return ms;
}

function formatDate(ms: number): string {
  const d = new Date(ms);
  const year = String(d.getUTCFullYear()).padStart(4, "0");
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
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

  const ms = parseDate(date);
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth(); // 0-based
  const day = d.getUTCDate();

  // Compute the target year and 0-based month, handling overflow/underflow.
  const totalMonth = month + months;
  const targetYear = year + Math.floor(totalMonth / 12);
  const targetMonthIdx = ((totalMonth % 12) + 12) % 12;

  // Last day of the target month (month 1-based passed as the "month" arg,
  // day 0 gives the last day of the preceding month, i.e. the target month).
  const lastDay = new Date(Date.UTC(targetYear, targetMonthIdx + 1, 0)).getUTCDate();

  const resultDay = Math.min(day, lastDay);

  return formatDate(Date.UTC(targetYear, targetMonthIdx, resultDay));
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

  return aEnd >= bStart && bEnd >= aStart;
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

  // Parse every holiday (validates the string) and deduplicate.
  const holidaySet = new Set<number>();
  for (const h of holidays) {
    holidaySet.add(parseDate(h));
  }

  let count = 0;

  for (let ms = start; ms <= end; ms += DAY_MS) {
    if (!isWeekend(ms) && !holidaySet.has(ms)) {
      count += 1;
    }
  }

  return count;
}

// ---- ISO weeks --------------------------------------------------------

export function isoWeek(date: string): IsoWeek {
  const ms = parseDate(date);
  const d = new Date(ms);
  const weekday = d.getUTCDay(); // 0 = Sun, 1 = Mon, … 6 = Sat

  // Convert to ISO weekday (1 = Mon … 7 = Sun) and find the Thursday.
  const isoWeekday = (weekday + 6) % 7 + 1;
  const offset = 4 - isoWeekday; // days to add to land on Thursday

  const thursday = new Date(ms);
  thursday.setUTCDate(thursday.getUTCDate() + offset);

  const year = thursday.getUTCFullYear();
  const startOfYear = Date.UTC(year, 0, 1);
  const dayOfYear = (thursday.getTime() - startOfYear) / DAY_MS;

  return { year, week: Math.floor(dayOfYear / 7) + 1 };
}
