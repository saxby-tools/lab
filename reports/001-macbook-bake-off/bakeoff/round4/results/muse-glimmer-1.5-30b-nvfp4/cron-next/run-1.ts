interface FieldDefinition {
  readonly min: number;
  readonly max: number;
  readonly names: ReadonlyMap<string, number> | null;
}

interface ParsedField {
  readonly values: ReadonlySet<number>;
  readonly sorted: readonly number[];
  readonly isStar: boolean;
}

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

const DAY_OF_WEEK_NAMES: ReadonlyMap<string, number> = new Map([
  ["SUN", 0],
  ["MON", 1],
  ["TUE", 2],
  ["WED", 3],
  ["THU", 4],
  ["FRI", 5],
  ["SAT", 6],
]);

const FIELD_DEFINITIONS: readonly FieldDefinition[] = [
  { min: 0, max: 59, names: null },
  { min: 0, max: 23, names: null },
  { min: 1, max: 31, names: null },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 0, max: 7, names: DAY_OF_WEEK_NAMES },
];

function parseValue(text: string, definition: FieldDefinition): number {
  if (/^\d+$/.test(text)) {
    const value = Number(text);
    if (value < definition.min || value > definition.max) {
      throw new SyntaxError(`Value out of range: ${text}`);
    }
    return value;
  }

  if (definition.names !== null) {
    const value = definition.names.get(text.toUpperCase());
    if (value !== undefined) {
      return value;
    }
  }

  throw new SyntaxError(`Invalid value: ${text}`);
}

function parseStep(text: string): number {
  if (!/^\d+$/.test(text)) {
    throw new SyntaxError(`Invalid step: ${text}`);
  }
  const step = Number(text);
  if (!(step >= 1)) {
    throw new SyntaxError(`Invalid step: ${text}`);
  }
  return step;
}

function addRange(
  start: number,
  end: number,
  step: number,
  values: Set<number>,
  normalizeDayOfWeek: boolean,
): void {
  for (let value = start; value <= end; value += step) {
    values.add(normalizeDayOfWeek && value === 7 ? 0 : value);
  }
}

function parseField(
  fieldText: string,
  definition: FieldDefinition,
  normalizeDayOfWeek: boolean,
): ParsedField {
  const values = new Set<number>();
  const items = fieldText.split(",");

  for (const item of items) {
    if (item.length === 0) {
      throw new SyntaxError("Empty item in cron field");
    }

    const slashParts = item.split("/");
    if (slashParts.length > 2) {
      throw new SyntaxError(`Invalid item: ${item}`);
    }

    const base = slashParts[0]!;
    let step: number | undefined;
    if (slashParts.length === 2) {
      step = parseStep(slashParts[1]!);
    }

    if (base === "*") {
      addRange(
        definition.min,
        definition.max,
        step ?? 1,
        values,
        normalizeDayOfWeek,
      );
    } else if (base.includes("-")) {
      const rangeParts = base.split("-");
      if (rangeParts.length !== 2) {
        throw new SyntaxError(`Invalid item: ${item}`);
      }
      const start = parseValue(rangeParts[0]!, definition);
      const end = parseValue(rangeParts[1]!, definition);
      if (start > end) {
        throw new SyntaxError(`Invalid range: ${item}`);
      }
      addRange(start, end, step ?? 1, values, normalizeDayOfWeek);
    } else {
      const start = parseValue(base, definition);
      if (step !== undefined) {
        addRange(start, definition.max, step, values, normalizeDayOfWeek);
      } else {
        values.add(normalizeDayOfWeek && start === 7 ? 0 : start);
      }
    }
  }

  const sorted = Array.from(values).sort((a, b) => a - b);
  return { values, sorted, isStar: fieldText === "*" };
}

function nextGreater(
  sorted: readonly number[],
  current: number,
): number | undefined {
  for (const value of sorted) {
    if (value > current) {
      return value;
    }
  }
  return undefined;
}

function startOfNextMonth(date: Date): Date {
  const next = new Date(date.getTime());
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  next.setUTCHours(0, 0, 0, 0);
  return next;
}

function startOfNextDay(date: Date): Date {
  const next = new Date(date.getTime());
  next.setUTCHours(0, 0, 0, 0);
  next.setUTCDate(next.getUTCDate() + 1);
  return next;
}

function atHourMinute(date: Date, hour: number, minute: number): Date {
  const next = new Date(date.getTime());
  next.setUTCHours(hour, minute, 0, 0);
  return next;
}

function startOfNextHour(date: Date): Date {
  const next = new Date(date.getTime());
  next.setUTCHours(next.getUTCHours() + 1, 0, 0, 0);
  return next;
}

export function nextRun(expr: string, after: Date): Date | null {
  if (!(after instanceof Date) || Number.isNaN(after.getTime())) {
    throw new RangeError("after must be a valid Date");
  }
  if (typeof expr !== "string") {
    throw new SyntaxError("Cron expression must be a string");
  }

  const trimmed = expr.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
  if (trimmed.length === 0) {
    throw new SyntaxError("Cron expression must have exactly five fields");
  }

  const fieldTexts = trimmed.split(/[ \t]+/);
  if (fieldTexts.length !== 5) {
    throw new SyntaxError("Cron expression must have exactly five fields");
  }

  const parsedFields = FIELD_DEFINITIONS.map((definition, index) =>
    parseField(fieldTexts[index]!, definition, index === 4)
  );
  const minutes = parsedFields[0]!;
  const hours = parsedFields[1]!;
  const daysOfMonth = parsedFields[2]!;
  const months = parsedFields[3]!;
  const daysOfWeek = parsedFields[4]!;

  // First whole minute strictly after `after`.
  let candidate = new Date(
    Math.floor(after.getTime() / 60_000) * 60_000 + 60_000,
  );
  if (Number.isNaN(candidate.getTime())) {
    return null;
  }

  // The Gregorian calendar, including weekdays, repeats every 400 years.
  // If there is a match, the earliest one is within this bound.
  const limit = new Date(candidate.getTime());
  limit.setUTCFullYear(limit.getUTCFullYear() + 400);

  while (candidate.getTime() <= limit.getTime()) {
    if (!months.values.has(candidate.getUTCMonth() + 1)) {
      candidate = startOfNextMonth(candidate);
      continue;
    }

    const dayOfMonthRestricted = !daysOfMonth.isStar;
    const dayOfWeekRestricted = !daysOfWeek.isStar;
    const dayOfMonthMatches = daysOfMonth.values.has(candidate.getUTCDate());
    const dayOfWeekMatches = daysOfWeek.values.has(candidate.getUTCDay());

    const dayMatches =
      !dayOfMonthRestricted && !dayOfWeekRestricted
        ? true
        : dayOfMonthRestricted && dayOfWeekRestricted
        ? dayOfMonthMatches || dayOfWeekMatches
        : dayOfMonthRestricted
        ? dayOfMonthMatches
        : dayOfWeekMatches;

    if (!dayMatches) {
      candidate = startOfNextDay(candidate);
      continue;
    }

    const hour = candidate.getUTCHours();
    if (!hours.values.has(hour)) {
      const nextHour = nextGreater(hours.sorted, hour);
      candidate = nextHour === undefined
        ? startOfNextDay(candidate)
        : atHourMinute(candidate, nextHour, 0);
      continue;
    }

    const minute = candidate.getUTCMinutes();
    if (!minutes.values.has(minute)) {
      const nextMinute = nextGreater(minutes.sorted, minute);
      candidate = nextMinute === undefined
        ? startOfNextHour(candidate)
        : atHourMinute(candidate, hour, nextMinute);
      continue;
    }

    return candidate;
  }

  return null;
}
