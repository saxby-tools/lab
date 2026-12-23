interface FieldDefinition {
  min: number;
  max: number;
  names?: Readonly<Record<string, number>>;
  normalizeSeven?: boolean;
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DAY_OF_WEEK_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const FIELD_DEFINITIONS: readonly FieldDefinition[] = [
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31 },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 0, max: 7, names: DAY_OF_WEEK_NAMES, normalizeSeven: true },
];

const DIGITS_PATTERN = /^[0-9]+$/;
const NAME_PATTERN = /^[A-Za-z]{3}$/;
const MAX_DATE_MS = 8640000000000000;
const DAYS_IN_400_YEARS = 146097;
const MS_PER_MINUTE = 60000;
const MS_PER_HOUR = 3600000;
const MS_PER_DAY = 86400000;

function parseValue(token: string, definition: FieldDefinition): number {
  if (DIGITS_PATTERN.test(token)) {
    const value = Number(token);
    if (value < definition.min || value > definition.max) {
      throw new SyntaxError(
        `Value "${token}" is out of range ${definition.min}-${definition.max}`,
      );
    }
    return value;
  }

  if (definition.names !== undefined && NAME_PATTERN.test(token)) {
    const value = definition.names[token.toUpperCase()];
    if (value === undefined) {
      throw new SyntaxError(`Unknown name "${token}"`);
    }
    return value;
  }

  throw new SyntaxError(`Invalid value "${token}"`);
}

function parseField(field: string, definition: FieldDefinition): Set<number> {
  if (field.length === 0) {
    throw new SyntaxError("Empty cron field");
  }

  const values = new Set<number>();

  for (const item of field.split(",")) {
    if (item.length === 0) {
      throw new SyntaxError("Empty item in cron field");
    }

    const slashParts = item.split("/");
    if (slashParts.length > 2) {
      throw new SyntaxError(`Invalid item "${item}"`);
    }

    const base = slashParts[0] ?? "";
    let step = 1;
    let hasStep = false;

    if (slashParts.length === 2) {
      hasStep = true;
      const stepToken = slashParts[1] ?? "";
      if (!DIGITS_PATTERN.test(stepToken)) {
        throw new SyntaxError(`Invalid step "${stepToken}" in item "${item}"`);
      }
      step = Number(stepToken);
      if (step < 1) {
        throw new SyntaxError(`Invalid step "${stepToken}" in item "${item}"`);
      }
    }

    if (base.length === 0) {
      throw new SyntaxError(`Invalid item "${item}"`);
    }

    let start: number;
    let end: number;

    if (base === "*") {
      start = definition.min;
      end = definition.max;
    } else {
      const rangeParts = base.split("-");
      if (rangeParts.length > 2) {
        throw new SyntaxError(`Invalid item "${item}"`);
      }
      if (rangeParts.length === 1) {
        const value = parseValue(rangeParts[0] ?? "", definition);
        start = value;
        end = hasStep ? definition.max : value;
      } else {
        const first = parseValue(rangeParts[0] ?? "", definition);
        const last = parseValue(rangeParts[1] ?? "", definition);
        if (first > last) {
          throw new SyntaxError(`Range "${base}" runs backwards`);
        }
        start = first;
        end = last;
      }
    }

    for (let value = start; value <= end; value += step) {
      values.add(definition.normalizeSeven && value === 7 ? 0 : value);
    }
  }

  return values;
}

export function nextRun(expr: string, after: Date): Date | null {
  const trimmed = expr.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
  if (trimmed.length === 0) {
    throw new SyntaxError("Cron expression must contain exactly five fields");
  }

  const fieldStrings = trimmed.split(/[ \t]+/);
  if (fieldStrings.length !== 5) {
    throw new SyntaxError("Cron expression must contain exactly five fields");
  }

  const parsed = fieldStrings.map((field, index) =>
    parseField(field, FIELD_DEFINITIONS[index] as FieldDefinition)
  );

  const afterTime = after.getTime();
  if (Number.isNaN(afterTime)) {
    throw new RangeError("after must be a valid Date");
  }

  const minuteSet = parsed[0] as Set<number>;
  const hourSet = parsed[1] as Set<number>;
  const dayOfMonthSet = parsed[2] as Set<number>;
  const monthSet = parsed[3] as Set<number>;
  const dayOfWeekSet = parsed[4] as Set<number>;

  const minutes = Array.from(minuteSet).sort((a, b) => a - b);
  const hours = Array.from(hourSet).sort((a, b) => a - b);

  const dayOfMonthOpen = fieldStrings[2] === "*";
  const dayOfWeekOpen = fieldStrings[4] === "*";

  // First whole minute strictly after `after`.
  const startMinuteDate = new Date(0);
  startMinuteDate.setUTCFullYear(
    after.getUTCFullYear(),
    after.getUTCMonth(),
    after.getUTCDate(),
  );
  startMinuteDate.setUTCHours(
    after.getUTCHours(),
    after.getUTCMinutes(),
    0,
    0,
  );
  const startMinuteMs = startMinuteDate.getTime() + MS_PER_MINUTE;

  const firstDayDate = new Date(0);
  firstDayDate.setUTCFullYear(
    after.getUTCFullYear(),
    after.getUTCMonth(),
    after.getUTCDate(),
  );
  firstDayDate.setUTCHours(0, 0, 0, 0);
  let dayStartMs = firstDayDate.getTime();

  // The Gregorian calendar repeats every 400 years (146097 days), so
  // searching one full cycle beyond the first day is sufficient to
  // decide whether any future match exists.
  for (let dayIndex = 0; dayIndex <= DAYS_IN_400_YEARS; dayIndex++) {
    const dayDate = new Date(dayStartMs);
    if (Number.isNaN(dayDate.getTime())) {
      return null;
    }

    if (monthSet.has(dayDate.getUTCMonth() + 1)) {
      const dayOfMonth = dayDate.getUTCDate();
      const dayOfWeek = dayDate.getUTCDay();

      let dayMatches: boolean;
      if (dayOfMonthOpen && dayOfWeekOpen) {
        dayMatches = true;
      } else if (dayOfMonthOpen) {
        dayMatches = dayOfWeekSet.has(dayOfWeek);
      } else if (dayOfWeekOpen) {
        dayMatches = dayOfMonthSet.has(dayOfMonth);
      } else {
        dayMatches = dayOfMonthSet.has(dayOfMonth) ||
          dayOfWeekSet.has(dayOfWeek);
      }

      if (dayMatches) {
        for (const hour of hours) {
          for (const minute of minutes) {
            const candidateMs = dayStartMs + hour * MS_PER_HOUR +
              minute * MS_PER_MINUTE;
            if (candidateMs > MAX_DATE_MS) {
              return null;
            }
            if (candidateMs >= startMinuteMs) {
              return new Date(candidateMs);
            }
          }
        }
      }
    }

    dayStartMs += MS_PER_DAY;
  }

  return null;
}
