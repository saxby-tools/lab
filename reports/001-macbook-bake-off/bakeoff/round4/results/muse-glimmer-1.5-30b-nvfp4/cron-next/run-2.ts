type FieldSpec = {
  readonly min: number;
  readonly max: number;
  readonly names: ReadonlyMap<string, number> | null;
};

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

const FIELD_SPECS: readonly FieldSpec[] = [
  { min: 0, max: 59, names: null },
  { min: 0, max: 23, names: null },
  { min: 1, max: 31, names: null },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 0, max: 7, names: DAY_OF_WEEK_NAMES },
];

function makeUTCDate(
  year: number,
  monthIndex: number,
  day: number,
  hour = 0,
  minute = 0,
): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  date.setUTCHours(hour, minute, 0, 0);
  return date;
}

function parseValueToken(token: string, spec: FieldSpec): number {
  if (token.length === 0) {
    throw new SyntaxError("empty value in cron expression");
  }

  if (/^[0-9]+$/.test(token)) {
    const value = Number(token);
    if (value < spec.min || value > spec.max) {
      throw new SyntaxError(`value out of range: ${token}`);
    }
    return value;
  }

  if (/^[A-Za-z]+$/.test(token)) {
    if (spec.names !== null && token.length === 3) {
      const value = spec.names.get(token.toUpperCase());
      if (value !== undefined) {
        return value;
      }
    }
    throw new SyntaxError(`unknown or misplaced name: ${token}`);
  }

  throw new SyntaxError(`invalid value: ${token}`);
}

function parseStep(stepText: string): number {
  if (!/^[0-9]+$/.test(stepText)) {
    throw new SyntaxError(`invalid step: ${stepText}`);
  }
  const step = Number(stepText);
  if (step < 1) {
    throw new SyntaxError("step must be at least 1");
  }
  return step;
}

function addRange(
  values: Set<number>,
  start: number,
  end: number,
  step: number,
  isDayOfWeek: boolean,
): void {
  for (let value = start; value <= end; value += step) {
    values.add(isDayOfWeek && value === 7 ? 0 : value);
  }
}

function parseRange(text: string, spec: FieldSpec): [number, number] {
  const parts = text.split("-");
  if (parts.length !== 2) {
    throw new SyntaxError(`invalid range: ${text}`);
  }
  const first = parts[0];
  const second = parts[1];
  if (first === undefined || second === undefined) {
    throw new SyntaxError(`invalid range: ${text}`);
  }
  const start = parseValueToken(first, spec);
  const end = parseValueToken(second, spec);
  if (start > end) {
    throw new SyntaxError(`range runs backward: ${text}`);
  }
  return [start, end];
}

function parseField(
  field: string,
  spec: FieldSpec,
  isDayOfWeek: boolean,
): Set<number> {
  const values = new Set<number>();
  const items = field.split(",");

  for (const item of items) {
    if (item.length === 0) {
      throw new SyntaxError("empty item in cron field");
    }

    const slashParts = item.split("/");
    if (slashParts.length > 2) {
      throw new SyntaxError(`invalid item: ${item}`);
    }

    if (slashParts.length === 2) {
      const base = slashParts[0];
      const stepText = slashParts[1];
      if (base === undefined || stepText === undefined) {
        throw new SyntaxError(`invalid item: ${item}`);
      }
      const step = parseStep(stepText);

      if (base === "*") {
        addRange(values, spec.min, spec.max, step, isDayOfWeek);
      } else if (base.includes("-")) {
        const [start, end] = parseRange(base, spec);
        addRange(values, start, end, step, isDayOfWeek);
      } else {
        if (base.length === 0) {
          throw new SyntaxError(`invalid item: ${item}`);
        }
        const start = parseValueToken(base, spec);
        addRange(values, start, spec.max, step, isDayOfWeek);
      }
      continue;
    }

    const single = slashParts[0];
    if (single === undefined) {
      throw new SyntaxError(`invalid item: ${item}`);
    }

    if (single === "*") {
      addRange(values, spec.min, spec.max, 1, isDayOfWeek);
    } else if (single.includes("-")) {
      const [start, end] = parseRange(single, spec);
      addRange(values, start, end, 1, isDayOfWeek);
    } else {
      const value = parseValueToken(single, spec);
      values.add(isDayOfWeek && value === 7 ? 0 : value);
    }
  }

  return values;
}

type ParsedExpression = {
  readonly minutes: Set<number>;
  readonly hours: Set<number>;
  readonly daysOfMonth: Set<number>;
  readonly months: Set<number>;
  readonly daysOfWeek: Set<number>;
  readonly dayOfMonthOpen: boolean;
  readonly dayOfWeekOpen: boolean;
};

function parseExpression(expr: string): ParsedExpression {
  if (typeof expr !== "string") {
    throw new SyntaxError("cron expression must be a string");
  }

  const trimmed = expr.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
  if (trimmed.length === 0) {
    throw new SyntaxError("cron expression must have five fields");
  }

  const fields = trimmed.split(/[ \t]+/);
  if (fields.length !== 5) {
    throw new SyntaxError("cron expression must have five fields");
  }

  const parsedFields: Set<number>[] = [];
  for (let index = 0; index < 5; index++) {
    const field = fields[index];
    const spec = FIELD_SPECS[index];
    if (field === undefined || spec === undefined) {
      throw new SyntaxError("cron expression must have five fields");
    }
    parsedFields.push(parseField(field, spec, index === 4));
  }

  const minutes = parsedFields[0];
  const hours = parsedFields[1];
  const daysOfMonth = parsedFields[2];
  const months = parsedFields[3];
  const daysOfWeek = parsedFields[4];
  const dayOfMonthField = fields[2];
  const dayOfWeekField = fields[4];

  if (
    minutes === undefined || hours === undefined ||
    daysOfMonth === undefined || months === undefined ||
    daysOfWeek === undefined || dayOfMonthField === undefined ||
    dayOfWeekField === undefined
  ) {
    throw new SyntaxError("cron expression must have five fields");
  }

  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    dayOfMonthOpen: dayOfMonthField === "*",
    dayOfWeekOpen: dayOfWeekField === "*",
  };
}

export function nextRun(expr: string, after: Date): Date | null {
  const parsed = parseExpression(expr);

  const afterTime = after.getTime();
  if (Number.isNaN(afterTime)) {
    throw new RangeError("after must be a valid Date");
  }

  const startMs = Math.floor(afterTime / 60000) * 60000 + 60000;
  const start = new Date(startMs);
  const startYear = start.getUTCFullYear();
  const startMonthIndex = start.getUTCMonth();
  const startDay = start.getUTCDate();
  const startHour = start.getUTCHours();
  const startMinute = start.getUTCMinutes();
  const startMidnightMs = makeUTCDate(
    startYear,
    startMonthIndex,
    startDay,
  ).getTime();

  // The Gregorian calendar, including weekdays, repeats every 400
  // years. Searching through the end of startYear + 400 is therefore
  // enough to find a match if one ever occurs.
  const endYear = startYear + 400;

  const sortedMinutes = [...parsed.minutes].sort((a, b) => a - b);
  const sortedHours = [...parsed.hours].sort((a, b) => a - b);

  let cursorMs = startMidnightMs;
  while (true) {
    const cursor = new Date(cursorMs);
    const year = cursor.getUTCFullYear();
    if (year > endYear) {
      break;
    }

    const monthIndex = cursor.getUTCMonth();
    const month = monthIndex + 1;

    if (!parsed.months.has(month)) {
      cursorMs = makeUTCDate(year, monthIndex + 1, 1).getTime();
      continue;
    }

    const dayOfMonth = cursor.getUTCDate();
    const dayOfWeek = cursor.getUTCDay();

    let dayMatches: boolean;
    if (parsed.dayOfMonthOpen && parsed.dayOfWeekOpen) {
      dayMatches = true;
    } else if (parsed.dayOfMonthOpen) {
      dayMatches = parsed.daysOfWeek.has(dayOfWeek);
    } else if (parsed.dayOfWeekOpen) {
      dayMatches = parsed.daysOfMonth.has(dayOfMonth);
    } else {
      dayMatches = parsed.daysOfMonth.has(dayOfMonth) ||
        parsed.daysOfWeek.has(dayOfWeek);
    }

    if (dayMatches) {
      const isFirstDay = cursorMs === startMidnightMs;
      for (const hour of sortedHours) {
        if (isFirstDay && hour < startHour) {
          continue;
        }
        for (const minute of sortedMinutes) {
          if (isFirstDay && hour === startHour && minute < startMinute) {
            continue;
          }
          return makeUTCDate(year, monthIndex, dayOfMonth, hour, minute);
        }
      }
    }

    cursorMs += 86_400_000;
  }

  return null;
}
