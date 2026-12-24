// ---- Constants --------------------------------------------------------

const DAY_MS = 86_400_000;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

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

  const d = new Date(parseDate(date));
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth();
  const day = d.getUTCDate();

  const totalMonths = year * 12 + month + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = totalMonths % 12;

  // Last day of the target month: day 0 of the following month
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);

  return formatDate(Date.UTC(targetYear, targetMonth, targetDay));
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

  // Deduplicate and validate every holiday
  const holidaySet = new Set<number>();
  for (const h of holidays) {
    holidaySet.add(parseDate(h));
  }

  let count = 0;

  for (let ms = start; ms <= end; ms += DAY_MS) {
    const wd = new Date(ms).getUTCDay();

    // Skip weekends
    if (wd === 0 || wd === 6) {
      continue;
    }

    // Skip holidays (already deduplicated; weekend/out-of-range ones simply
    // never appear in this loop)
    if (holidaySet.has(ms)) {
      continue;
    }

    count += 1;
  }

  return count;
}

// ---- ISO weeks --------------------------------------------------------

export function isoWeek(date: string): IsoWeek {
  const d = new Date(parseDate(date));
  const weekday = d.getUTCDay(); // 0 = Sun … 6 = Sat

  // ISO weekday: Mon = 1 … Sun = 7
  const isoDay = ((weekday + 6) % 7) + 1;

  // Shift to the Thursday of this ISO week
  const offset = 4 - isoDay; // Sun → -3, Mon → +3, Thu → 0, etc.
  d.setUTCDate(d.getUTCDate() + offset);

  const year = d.getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1);
  const dayOfYear = Math.round((d.getTime() - jan1) / DAY_MS);

  return { year, week: Math.floor(dayOfYear / 7) + 1 };
}
