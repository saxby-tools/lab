 *
 * @module
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

/**
 * How far ahead the search may look, in years. Eight is the widest gap any
 * matchable expression needs: `0 0 29 2 *` asks for February 29th, and because
 * 2100 is not a leap year, 2096 sits eight years short of 2104. Every other
 * shape is satisfied inside a single year.
 */
const MAX_YEAR_SPAN = 8;

/** Days per month in a common year, indexed by zero based month. */
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

const DIGITS = /^[0-9]+$/;
/** One or more spaces or tabs between fields. */
const SEPARATORS = /[ \t]+/;
/** Spaces and tabs around the whole expression. */
const EDGES = /^[ \t]+|[ \t]+$/g;

const MONTH_NAMES: ReadonlyMap<string, number> = new Map([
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

const WEEKDAY_NAMES: ReadonlyMap<string, number> = new Map([
  ["SUN", 0],
  ["MON", 1],
  ["TUE", 2],
  ["WED", 3],
  ["THU", 4],
  ["FRI", 5],
  ["SAT", 6],
]);

/** What a single field accepts, before items are worked out. */
interface FieldSpec {
  readonly min: number;
  readonly max: number;
  /** Three letter short names, where the field has any. */
  readonly names: ReadonlyMap<string, number> | undefined;
}

const MINUTE_FIELD: FieldSpec = { min: 0, max: 59, names: undefined };
const HOUR_FIELD: FieldSpec = { min: 0, max: 23, names: undefined };
const DAY_OF_MONTH_FIELD: FieldSpec = { min: 1, max: 31, names: undefined };
const MONTH_FIELD: FieldSpec = { min: 1, max: 12, names: MONTH_NAMES };
const DAY_OF_WEEK_FIELD: FieldSpec = { min: 0, max: 7, names: WEEKDAY_NAMES };

/** A parsed expression. */
interface Cron {
  /** Ascending. */
  readonly minutes: number[];
  /** Ascending. */
  readonly hours: number[];
  /** Ascending, zero based so it feeds the calendar helpers directly. */
  readonly months: number[];
  readonly daysOfMonth: ReadonlySet<number>;
  /** Sunday is 0; the field's 7 has already been folded onto it. */
  readonly daysOfWeek: ReadonlySet<number>;
  /** True only for a day field written as exactly `*`. */
  readonly daysOfMonthOpen: boolean;
  readonly daysOfWeekOpen: boolean;
}

/**
 * The earliest UTC time strictly later than `after` that `expr` matches, as a
 * new whole-minute `Date`, or `null` when the expression can never match.
 *
 * `after` is left untouched.
 *
 * @param expr - a five field cron expression.
 * @param after - the time to look past.
 * @throws {SyntaxError} when `expr` is not a well formed expression.
 * @throws {RangeError} when `after` is not a valid `Date`.
 */
export function nextRun(expr: string, after: Date): Date | null {
  const cron = parseCron(expr);

  const time = after instanceof Date ? after.getTime() : Number.NaN;
  if (Number.isNaN(time)) {
    throw new RangeError("`after` must be a Date with a valid time");
  }

  if (!canMatch(cron)) return null;

  // Only whole minutes count and the answer must be strictly later than `after`,
  // so the scan starts at the minute `after` falls in and asks of each candidate
  // whether it is later — a matching `after` itself is then simply passed over.
  const anchor = new Date(Math.floor(time / MINUTE_MS) * MINUTE_MS);
  const firstYear = anchor.getUTCFullYear();

  for (let year = firstYear; year <= firstYear + MAX_YEAR_SPAN; year++) {
    if (Number.isNaN(Date.UTC(year, 0, 1))) break; // past the last representable year

    for (const month of cron.months) {
      const length = monthLength(year, month);
      for (let day = 1; day <= length; day++) {
        const dayMs = daysFromCivil(year, month + 1, day) * DAY_MS;
        if (!matchesDay(cron, day, weekdayOfDay(dayMs))) continue;

        const at = firstMomentInDay(cron, dayMs, time);
        if (at !== null) return new Date(at);
      }
    }
  }

  return null;
}

/** Reads a five field expression, throwing a `SyntaxError` for anything else. */
function parseCron(expr: string): Cron {
  const trimmed = expr.replace(EDGES, "");
  const fields = trimmed === "" ? [] : trimmed.split(SEPARATORS);

  if (fields.length !== 5) {
    throw new SyntaxError(
      `a cron expression has five fields, found ${fields.length}: ${JSON.stringify(expr)}`,
    );
  }

  const minutes = parseField(fields[0], MINUTE_FIELD, "minute");
  const hours = parseField(fields[1], HOUR_FIELD, "hour");
  const daysOfMonth = parseField(fields[2], DAY_OF_MONTH_FIELD, "day of month");
  const months = parseField(fields[3], MONTH_FIELD, "month");
  const daysOfWeek = parseField(fields[4], DAY_OF_WEEK_FIELD, "day of week");

  return {
    minutes: [...minutes].sort(ascending),
    hours: [...hours].sort(ascending),
    months: [...months].sort(ascending).map((month) => month - 1),
    daysOfMonth,
    daysOfWeek: toWeekdays(daysOfWeek),
    daysOfMonthOpen: fields[2] === "*",
    daysOfWeekOpen: fields[4] === "*",
  };
}

/** Every value one field gives, deduplicated. */
function parseField(text: string | undefined, spec: FieldSpec, label: string): Set<number> {
  if (text === undefined) throw new SyntaxError(`missing ${label} field`);

  const values = new Set<number>();
  for (const item of text.split(",")) {
    for (const value of parseItem(item, spec, label)) values.add(value);
  }
  return values;
}

/** One comma separated item: `*`, `a`, `a-b`, `*/s`, `a-b/s` or `a/s`. */
function parseItem(item: string, spec: FieldSpec, label: string): number[] {
  if (item === "") throw new SyntaxError(`empty item in ${label} field`);

  let range = item;
  let step = 1;

  const slash = item.indexOf("/");
  if (slash !== -1) {
    range = item.slice(0, slash);
    const stepText = item.slice(slash + 1);
    if (!DIGITS.test(stepText)) {
      throw new SyntaxError(`the step of ${label} "${item}" is not a number`);
    }
    step = Number(stepText);
    if (step < 1) {
      throw new SyntaxError(`the step of ${label} "${item}" is smaller than 1`);
    }
  }

  let low: number;
  let high: number;
  if (range === "*") {
    low = spec.min;
    high = spec.max;
  } else {
    const dash = range.indexOf("-");
    if (dash === -1) {
      // A lone value counts up to the top of the field, with or without a step.
      low = parseValue(range, spec, label);
      high = spec.max;
    } else {
      low = parseValue(range.slice(0, dash), spec, label);
      high = parseValue(range.slice(dash + 1), spec, label);
      if (low > high) {
        throw new SyntaxError(`the ${label} range "${range}" runs backward`);
      }
    }
  }

  const values: number[] = [];
  for (let value = low; value <= high; value += step) values.push(value);
  return values;
}

/** A number or a short name, checked against the field's own range. */
function parseValue(text: string, spec: FieldSpec, label: string): number {
  const named = spec.names?.get(text.toUpperCase());
  if (named !== undefined) return named;

  if (!DIGITS.test(text)) {
    throw new SyntaxError(
      spec.names === undefined
        ? `invalid ${label} value "${text}"`
        : `unknown ${label} value "${text}"`,
    );
  }

  const value = Number(text);
  if (value < spec.min || value > spec.max) {
    throw new SyntaxError(
      `${label} value ${value} is outside ${spec.min}-${spec.max}`,
    );
  }
  return value;
}

/** Day of week is worked out on 0-7 as written; only now does 7 become Sunday. */
function toWeekdays(values: ReadonlySet<number>): Set<number> {
  const days = new Set<number>();
  for (const value of values) days.add(value === 7 ? 0 : value);
  return days;
}

/**
 * Can any year satisfy the expression? Only a restricted day of month paired
 * with an open day of week can fail: the day of week alone covers every month,
 * none of which is shorter than seven days.
 */
function canMatch(cron: Cron): boolean {
  if (cron.daysOfMonthOpen || !cron.daysOfWeekOpen) return true;

  let smallest = Number.POSITIVE_INFINITY;
  for (const day of cron.daysOfMonth) smallest = Math.min(smallest, day);

  let longest = 0;
  for (const month of cron.months) longest = Math.max(longest, monthMaxLength(month));

  return smallest <= longest;
}

/** Whether a day of the month satisfies the two day fields together. */
function matchesDay(cron: Cron, dayOfMonth: number, dayOfWeek: number): boolean {
  const dom = cron.daysOfMonth.has(dayOfMonth);
  const dow = cron.daysOfWeek.has(dayOfWeek);

  if (cron.daysOfMonthOpen && cron.daysOfWeekOpen) return true;
  if (cron.daysOfMonthOpen) return dow;
  if (cron.daysOfWeekOpen) return dom;
  return dom || dow;
}

/**
 * The earliest moment of one day that is later than `time`, or `null` when the
 * day holds none. Hours and minutes ascend, so the first hit is the smallest.
 */
function firstMomentInDay(cron: Cron, dayMs: number, time: number): number | null {
  if (dayMs + DAY_MS <= time) return null; // the whole day is already behind us

  for (const hour of cron.hours) {
    const hourMs = dayMs + hour * HOUR_MS;
    if (hourMs + HOUR_MS - MINUTE_MS <= time) continue; // no minute of this hour is later

    for (const minute of cron.minutes) {
      const at = hourMs + minute * MINUTE_MS;
      if (at > time) return at;
    }
  }

  return null;
}

/** Length of a month in a given year. */
function monthLength(year: number, month: number): number {
  return month === 1 && isLeapYear(year) ? 29 : DAYS_IN_MONTH[month];
}

/** Length the same month can reach in some year: February gains a leap day. */
function monthMaxLength(month: number): number {
  return month === 1 ? 29 : DAYS_IN_MONTH[month];
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** Week day of the day starting at `dayMs`; 1970-01-01 was a Thursday. */
function weekdayOfDay(dayMs: number): number {
  return (((dayMs / DAY_MS + 4) % 7) + 7) % 7;
}

/**
 * Days from 1970-01-01 to a proleptic Gregorian date. Working in plain integers
 * keeps years below 100 and beyond 2400 out of the constructor's quirks.
 * `month` is 1-12.
 */
function daysFromCivil(year: number, month: number, day: number): number {
  const shifted = month <= 2 ? year - 1 : year;
  const era = Math.floor(shifted / 400);
  const yearOfEra = shifted - era * 400;
  const marchMonth = (month + 9) % 12; // March is the start of the era
  const dayOfYear = Math.floor((153 * marchMonth + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 +
    Math.floor(yearOfEra / 4) -
    Math.floor(yearOfEra / 100) +
    dayOfYear;
  return era * 146_097 + dayOfEra - 719_468;
}

const ascending = (a: number, b: number): number => a - b;
