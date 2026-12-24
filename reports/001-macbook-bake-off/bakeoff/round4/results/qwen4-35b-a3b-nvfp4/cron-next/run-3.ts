/**
 * When does a cron job run next?
 *
 * A classic five-field cron expression, evaluated in UTC:
 *
 * | field        | values | names            |
 * | ------------ | ------ | ---------------- |
 * | minute       | 0-59   |                  |
 * | hour         | 0-23   |                  |
 * | day of month | 1-31   |                  |
 * | month        | 1-12   | JAN (1) .. DEC   |
 * | day of week  | 0-7    | SUN (0) .. SAT   |
 *
 * @module
 */

/** One or more ASCII digits; leading zeros are allowed. */
const NUMBER = /^[0-9]+$/;
/** Three ASCII letters: a month or weekday name, in any case. */
const NAME = /^[A-Za-z]{3}$/;
/** Spaces and tabs pad the expression and separate its fields. */
const PADDING = /^[ \t]+|[ \t]+$/g;
const GAP = /[ \t]+/;

const MONTH_NAMES: ReadonlyMap<string, number> = new Map([
  ["JAN", 1], ["FEB", 2], ["MAR", 3], ["APR", 4], ["MAY", 5], ["JUN", 6],
  ["JUL", 7], ["AUG", 8], ["SEP", 9], ["OCT", 10], ["NOV", 11], ["DEC", 12],
]);

const WEEKDAY_NAMES: ReadonlyMap<string, number> = new Map([
  ["SUN", 0], ["MON", 1], ["TUE", 2], ["WED", 3], ["THU", 4], ["FRI", 5],
  ["SAT", 6],
]);

interface FieldSpec {
  /** Name used in error messages. */
  readonly name: string;
  readonly min: number;
  readonly max: number;
  /** Value names, for the fields that have any. */
  readonly names?: ReadonlyMap<string, number>;
}

const MINUTE: FieldSpec = { name: "minute", min: 0, max: 59 };
const HOUR: FieldSpec = { name: "hour", min: 0, max: 23 };
const DAY_OF_MONTH: FieldSpec = { name: "day of month", min: 1, max: 31 };
const MONTH: FieldSpec = { name: "month", min: 1, max: 12, names: MONTH_NAMES };
const DAY_OF_WEEK: FieldSpec = { name: "day of week", min: 0, max: 7, names: WEEKDAY_NAMES };

const FIELD_SPECS: readonly FieldSpec[] = [MINUTE, HOUR, DAY_OF_MONTH, MONTH, DAY_OF_WEEK];

const MONTH_LENGTHS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const MINUTES_PER_HOUR = 60;
const MS_PER_MINUTE = 60_000;
/** Length of one Gregorian calendar cycle, in years. */
const CYCLE = 400;

interface Field {
  /** True only when the field is written exactly `*`. */
  readonly open: boolean;
  /** Distinct values, ascending. */
  readonly values: readonly number[];
}

interface Schedule {
  /** Minute of the day, ascending. */
  readonly minutesOfDay: readonly number[];
  /** Months that match, ascending. */
  readonly months: readonly number[];
  readonly daysOfMonth: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domOpen: boolean;
  readonly dowOpen: boolean;
}

/**
 * The earliest UTC time that the expression matches and that is strictly
 * later than `after`. The result is a whole minute, in a new `Date`;
 * `after` is not modified.
 *
 * Returns `null` when no year can ever match the expression.
 *
 * @param expr - five fields: minute, hour, day of month, month, day of week.
 * @param after - the lower bound, exclusive.
 * @throws {SyntaxError} when `expr` is not a well formed expression.
 * @throws {RangeError} when `after` is not a valid `Date`.
 */
export function nextRun(expr: string, after: Date): Date | null {
  const schedule = parseCron(expr);
  const afterMs = after instanceof Date ? after.getTime() : Number.NaN;
  if (Number.isNaN(afterMs)) {
    throw new RangeError("nextRun: `after` must be a valid Date");
  }
  return search(schedule, afterMs);
}

// ---------------------------------------------------------------- parsing ---

function parseCron(expr: string): Schedule {
  const fields = expr.replace(PADDING, "").split(GAP);
  if (fields.length !== FIELD_SPECS.length) {
    throw new SyntaxError(
      `cron: expected ${FIELD_SPECS.length} fields in ${JSON.stringify(expr)}, found ${fields.length}`,
    );
  }

  const [minuteText, hourText, dayOfMonthText, monthText, dayOfWeekText] = fields;
  const minute = parseField(minuteText, MINUTE);
  const hour = parseField(hourText, HOUR);
  const dayOfMonth = parseField(dayOfMonthText, DAY_OF_MONTH);
  const month = parseField(monthText, MONTH);
  const dayOfWeek = parseField(dayOfWeekText, DAY_OF_WEEK);

  const minutesOfDay = new Set<number>();
  for (const value of hour.values) {
    for (const value2 of minute.values) {
      minutesOfDay.add(value * MINUTES_PER_HOUR + value2);
    }
  }

  // Day of week is worked out as written, 0 to 7, and only then folded.
  const daysOfWeek = new Set<number>();
  for (const value of dayOfWeek.values) daysOfWeek.add(value === 7 ? 0 : value);

  return {
    minutesOfDay: [...minutesOfDay].sort((a, b) => a - b),
    months: month.values,
    daysOfMonth: new Set(dayOfMonth.values),
    daysOfWeek,
    domOpen: dayOfMonth.open,
    dowOpen: dayOfWeek.open,
  };
}

function parseField(text: string, spec: FieldSpec): Field {
  const values = new Set<number>();
  for (const item of text.split(",")) {
    for (const value of parseItem(item, spec)) values.add(value);
  }
  return { open: text === "*", values: [...values].sort((a, b) => a - b) };
}

/**
 * One comma-free item: `*`, `a`, `a-b`, `*/s`, `a-b/s` or `a/s`.
 */
function parseItem(item: string, spec: FieldSpec): number[] {
  if (item === "") {
    throw new SyntaxError(`cron: empty item in the ${spec.name} field`);
  }

  let base = item;
  let step: number | null = null;
  const slash = item.indexOf("/");
  if (slash >= 0) {
    base = item.slice(0, slash);
    const stepText = item.slice(slash + 1);
    if (stepText.indexOf("/") >= 0) {
      throw new SyntaxError(`cron: malformed step in the ${spec.name} field: "${item}"`);
    }
    step = parseStep(stepText, spec);
  }

  if (base === "*") {
    return spread(spec.min, spec.max, step ?? 1);
  }

  const dash = base.indexOf("-");
  if (dash >= 0) {
    const ends = base.split("-");
    if (ends.length !== 2) {
      throw new SyntaxError(`cron: malformed range in the ${spec.name} field: "${item}"`);
    }
    const from = parseValue(ends[0], spec);
    const to = parseValue(ends[1], spec);
    if (from > to) {
      throw new SyntaxError(`cron: backwards range in the ${spec.name} field: "${item}"`);
    }
    return spread(from, to, step ?? 1);
  }

  const single = parseValue(base, spec);
  // A bare value stands alone; a value with a step runs to the top of the field.
  return step === null ? [single] : spread(single, spec.max, step);
}

function parseValue(text: string, spec: FieldSpec): number {
  if (NUMBER.test(text)) {
    const value = Number(text);
    if (value < spec.min || value > spec.max) {
      throw new SyntaxError(
        `cron: ${value} is out of range for the ${spec.name} field (${spec.min}-${spec.max})`,
      );
    }
    return value;
  }
  if (spec.names !== undefined && NAME.test(text)) {
    const value = spec.names.get(text.toUpperCase());
    if (value !== undefined) return value;
  }
  throw new SyntaxError(`cron: unknown value "${text}" in the ${spec.name} field`);
}

function parseStep(text: string, spec: FieldSpec): number {
  if (!NUMBER.test(text)) {
    throw new SyntaxError(`cron: malformed step in the ${spec.name} field: "${text}"`);
  }
  const value = Number(text);
  if (value < 1) {
    throw new SyntaxError(`cron: step must be 1 or more in the ${spec.name} field`);
  }
  return value;
}

function spread(from: number, to: number, step: number): number[] {
  const values: number[] = [];
  for (let value = from; value <= to; value += step) values.push(value);
  return values;
}

// --------------------------------------------------------------- searching ---

function search(schedule: Schedule, afterMs: number): Date | null {
  const firstYear = new Date(afterMs).getUTCFullYear();
  // The Gregorian calendar repeats exactly every 400 years, so walking one
  // whole cycle tells "not yet" apart from "never".
  for (let year = firstYear; year <= firstYear + CYCLE; year++) {
    const monthStarts = weekdayOfFirsts(year);
    for (const month of schedule.months) {
      const startWeekday = monthStarts[month - 1];
      const lastDay = daysInMonth(year, month);
      for (let day = 1; day <= lastDay; day++) {
        if (!matchesDay(schedule, day, (startWeekday + day - 1) % 7)) continue;
        const midnight = Date.UTC(year, month - 1, day);
        for (const minuteOfDay of schedule.minutesOfDay) {
          const when = midnight + minuteOfDay * MS_PER_MINUTE;
          if (when > afterMs) return new Date(when);
        }
      }
    }
  }
  return null;
}

/**
 * Day matching. Each of day of month and day of week is either open (written
 * exactly `*`) or restricted; two restricted fields match a day that either
 * one matches, and one restricted field matches on its own.
 */
function matchesDay(schedule: Schedule, day: number, weekday: number): boolean {
  if (schedule.domOpen) {
    return schedule.dowOpen || schedule.daysOfWeek.has(weekday);
  }
  if (schedule.dowOpen) {
    return schedule.daysOfMonth.has(day);
  }
  return schedule.daysOfMonth.has(day) || schedule.daysOfWeek.has(weekday);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2 && isLeap(year)) return 29;
  return MONTH_LENGTHS[month - 1];
}

function isLeap(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

/** Weekday (0 = Sunday) of the first day of every month of `year`. */
function weekdayOfFirsts(year: number): number[] {
  const firsts = new Array<number>(12);
  let weekday = new Date(Date.UTC(year, 0, 1)).getUTCDay();
  for (let month = 1; month <= 12; month++) {
    firsts[month - 1] = weekday;
    weekday = (weekday + daysInMonth(year, month)) % 7;
  }
  return firsts;
}
