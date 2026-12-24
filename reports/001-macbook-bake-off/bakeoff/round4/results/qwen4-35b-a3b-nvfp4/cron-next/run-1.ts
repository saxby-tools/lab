/**
 * When does a cron expression run next?
 *
 * The expression is the classic five-field form, read and evaluated in UTC
 * only:
 *
 *     minute  hour  day-of-month  month  day-of-week
 *
 * Every field is a list of one or more comma separated items. An item is `*`,
 * a single value, a `low-high` range, or any of those with a `/step` suffix
 * (`a/s` means `a-max/s`). The month and day of week fields also accept the
 * three letter English short names.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/**
 * Month lengths, leap years and weekdays all line up again every 400 years
 * (146 097 days is a whole number of weeks), so searching 400 years ahead is
 * enough to be certain that an expression can never match.
 */
const DAYS_IN_CYCLE = 146_097;
const SEARCH_YEARS = 400;

/** Days from 0000-03-01, the epoch of the date arithmetic below, to 1970-01-01. */
const EPOCH_SHIFT = 719_468;

const MONTH_LENGTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const MONTH_NAMES = new Map<string, number>([
  ["JAN", 1],
  ["FEB", 2],
  ["MAR", 3],
  ["APR", 4],
  ["MAY", 5],
  ["JUN", 6],
  ["JUL", 7],
  ["AUG", 8],
  ["SEP", 9],
  ["OCT", 10],
  ["NOV", 11],
  ["DEC", 12],
]);

const WEEKDAY_NAMES = new Map<string, number>([
  ["SUN", 0],
  ["MON", 1],
  ["TUE", 2],
  ["WED", 3],
  ["THU", 4],
  ["FRI", 5],
  ["SAT", 6],
]);

const DIGITS = /^[0-9]+$/;
const SHORT_NAME = /^[A-Za-z]{3}$/;
const EDGE_BLANKS = /^[ \t]+|[ \t]+$/g;
const BLANK_RUN = /[ \t]+/;

/** What one field of an expression accepts. */
type FieldSpec = {
  readonly label: string;
  readonly min: number;
  readonly max: number;
  /** Names, for the two fields that have them. */
  readonly names: ReadonlyMap<string, number> | null;
};

const MINUTE_FIELD: FieldSpec = { label: "minute", min: 0, max: 59, names: null };
const HOUR_FIELD: FieldSpec = { label: "hour", min: 0, max: 23, names: null };
const DOM_FIELD: FieldSpec = { label: "day of month", min: 1, max: 31, names: null };
const MONTH_FIELD: FieldSpec = { label: "month", min: 1, max: 12, names: MONTH_NAMES };
const DOW_FIELD: FieldSpec = { label: "day of week", min: 0, max: 7, names: WEEKDAY_NAMES };

/** The values a field accepts, smallest first. */
type ValueSet = {
  readonly values: readonly number[];
  has(value: number): boolean;
};

type Cron = {
  readonly minutes: ValueSet;
  readonly hours: ValueSet;
  readonly daysOfMonth: ValueSet;
  readonly months: ValueSet;
  readonly daysOfWeek: ValueSet;
  /** True only when the day of month field is written exactly as `*`. */
  readonly dayOfMonthOpen: boolean;
  /** True only when the day of week field is written exactly as `*`. */
  readonly dayOfWeekOpen: boolean;
};

/**
 * The earliest whole minute, in UTC, strictly after `after` that `expr`
 * matches, or `null` when the expression can never match.
 *
 * @throws {SyntaxError} when `expr` is not a valid five field expression.
 * @throws {RangeError} when `after` is not a valid Date.
 */
export function nextRun(expr: string, after: Date): Date | null {
  const afterMs = after instanceof Date ? after.getTime() : Number.NaN;
  if (Number.isNaN(afterMs)) {
    throw new RangeError("`after` must be a valid Date");
  }

  const cron = parseCron(expr);

  // The first whole minute strictly after `after`. Flooring to the minute and
  // adding one covers an `after` that is already whole and one that carries
  // seconds or milliseconds alike.
  const start = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const startDay = Math.floor(start / DAY_MS);
  const startMinute = (start - startDay * DAY_MS) / MINUTE_MS;

  const firstYear = civilFromDays(startDay).year;

  for (let year = firstYear; year <= firstYear + SEARCH_YEARS - 1; year++) {
    // `months` is sorted, so months and days are walked in order.
    for (const month of cron.months.values) {
      for (let day = 1; day <= daysInMonth(year, month); day++) {
        const dayIndex = daysFromCivil(year, month, day);
        if (dayIndex < startDay) continue; // earlier than `after`
        if (!matchesDay(cron, day, dayIndex)) continue;
        const minute = firstMinuteOfDay(cron, dayIndex === startDay ? startMinute : 0);
        if (minute !== null) {
          return new Date(dayIndex * DAY_MS + minute * MINUTE_MS);
        }
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseCron(expr: string): Cron {
  const fields = splitFields(expr);

  const minute = parseField(fields[0], MINUTE_FIELD);
  const hour = parseField(fields[1], HOUR_FIELD);
  const daysOfMonth = parseField(fields[2], DOM_FIELD);
  const months = parseField(fields[3], MONTH_FIELD);
  const daysOfWeek = parseField(fields[4], DOW_FIELD);

  // 7 is Sunday as well, but only once the item has been worked out.
  const weekdays = new Set<number>();
  for (const value of daysOfWeek) {
    weekdays.add(value === 7 ? 0 : value);
  }

  return {
    minutes: valueSet(minute),
    hours: valueSet(hour),
    daysOfMonth: valueSet(daysOfMonth),
    months: valueSet(months),
    daysOfWeek: valueSet(weekdays),
    dayOfMonthOpen: fields[2] === "*",
    dayOfWeekOpen: fields[4] === "*",
  };
}

function splitFields(expr: string): string[] {
  const trimmed = expr.replace(EDGE_BLANKS, "");
  const fields = trimmed.split(BLANK_RUN);
  if (fields.length !== 5) {
    throw new SyntaxError(
      `A cron expression has five fields, "${expr}" has ${fields.length}`,
    );
  }
  return fields;
}

/** The sorted, de-duplicated values of a whole field. */
function parseField(text: string, spec: FieldSpec): number[] {
  const values = new Set<number>();
  for (const item of text.split(",")) {
    if (item === "") fail(spec, text, "an item is empty");
    for (const value of parseItem(item, spec)) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

function parseItem(item: string, spec: FieldSpec): number[] {
  const parts = item.split("/");
  if (parts.length > 2) fail(spec, item, `"${item}" is not a valid item`);

  let step = 1;
  if (parts.length === 2) {
    const raw = parts[1];
    if (!DIGITS.test(raw)) fail(spec, item, `the step "${raw}" is not a number`);
    step = Number(raw);
    if (step < 1) fail(spec, item, "the step must be 1 or more");
  }

  const range = parts[0];
  let low: number;
  let high: number;
  if (range === "*") {
    low = spec.min;
    high = spec.max;
  } else if (range.includes("-")) {
    const ends = range.split("-");
    if (ends.length !== 2) fail(spec, item, `"${range}" is not a valid range`);
    low = parseValue(ends[0], spec, item);
    high = parseValue(ends[1], spec, item);
    if (low > high) fail(spec, item, `the range "${range}" runs backwards`);
  } else {
    low = parseValue(range, spec, item);
    high = low;
  }

  const values: number[] = [];
  for (let value = low; value <= high; value += step) values.push(value);
  return values;
}

function parseValue(token: string, spec: FieldSpec, item: string): number {
  if (spec.names !== null && SHORT_NAME.test(token)) {
    const named = spec.names.get(token.toUpperCase());
    if (named === undefined) fail(spec, item, `"${token}" is not a known name`);
    return named;
  }
  if (!DIGITS.test(token)) {
    fail(spec, item, `"${token}" is neither a number nor a name`);
  }
  const value = Number(token);
  if (value < spec.min || value > spec.max) {
    fail(spec, item, `${value} is outside ${spec.min}-${spec.max} for ${spec.label}`);
  }
  return value;
}

function valueSet(values: Iterable<number>): ValueSet {
  const sorted = [...values].sort((a, b) => a - b);
  const members = new Set(sorted);
  return { values: sorted, has: (value: number) => members.has(value) };
}

function fail(spec: FieldSpec, text: string, reason: string): never {
  throw new SyntaxError(`Invalid ${spec.label} field "${text}": ${reason}`);
}

// ---------------------------------------------------------------------------
// Matching
// ---------------------------------------------------------------------------

/**
 * Whether a day of the given month matches. The month itself already matched,
 * because the walk only visits months the field lists.
 */
function matchesDay(cron: Cron, day: number, dayIndex: number): boolean {
  if (cron.dayOfMonthOpen && cron.dayOfWeekOpen) return true;
  const byMonth = cron.daysOfMonth.has(day);
  const byWeekday = cron.daysOfWeek.has(weekdayOf(dayIndex));
  if (cron.dayOfMonthOpen) return byWeekday;
  if (cron.dayOfWeekOpen) return byMonth;
  return byMonth || byWeekday;
}

/** The earliest minute of day `from` that the hour and minute fields accept. */
function firstMinuteOfDay(cron: Cron, from: number): number | null {
  for (const hour of cron.hours.values) {
    const base = hour * 60;
    if (base < from) continue;
    for (const minute of cron.minutes.values) {
      if (base + minute >= from) return base + minute;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The real UTC calendar
// ---------------------------------------------------------------------------

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeapYear(year)) return 29;
  return MONTH_LENGTH[month - 1];
}

/** Day of week with Sunday as 0. 1970-01-01 was a Thursday, which is 4. */
function weekdayOf(dayIndex: number): number {
  return (((dayIndex + 4) % 7) + 7) % 7;
}

/** Days from 1970-01-01 to the given civil date, month counted from 1. */
function daysFromCivil(year: number, month: number, day: number): number {
  const shifted = year - (month <= 2 ? 1 : 0);
  const era = Math.floor(shifted / DAYS_IN_CYCLE);
  const yearOfEra = shifted - era * DAYS_IN_CYCLE; // 0 to 399
  const dayOfYear =
    Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 +
    Math.floor(yearOfEra / 4) -
    Math.floor(yearOfEra / 100) +
    dayOfYear;
  return era * DAYS_IN_CYCLE + dayOfEra - EPOCH_SHIFT;
}

/** The civil date `dayIndex` days from 1970-01-01, month counted from 1. */
function civilFromDays(dayIndex: number): {
  year: number;
  month: number;
  day: number;
} {
  const z = dayIndex + EPOCH_SHIFT;
  const era = Math.floor(z / DAYS_IN_CYCLE);
  const dayOfEra = z - era * DAYS_IN_CYCLE; // 0 to 146 096
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36524) -
      Math.floor(dayOfEra / 146096)) /
      365,
  );
  const dayOfYear =
    dayOfEra -
    (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthIndex = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthIndex + 2) / 5) + 1;
  const month = monthIndex + (monthIndex < 10 ? 3 : -9);
  const year = yearOfEra + era * DAYS_IN_CYCLE + (month <= 2 ? 1 : 0);
  return { year, month, day };
}
