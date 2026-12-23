type NameMap = Record<string, number>;

interface FieldSpec {
  min: number;
  max: number;
  names: NameMap | null;
}

const MONTH_NAMES: NameMap = {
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

const DAY_OF_WEEK_NAMES: NameMap = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const FIELD_SPECS: FieldSpec[] = [
  { min: 0, max: 59, names: null },
  { min: 0, max: 23, names: null },
  { min: 1, max: 31, names: null },
  { min: 1, max: 12, names: MONTH_NAMES },
  { min: 0, max: 7, names: DAY_OF_WEEK_NAMES },
];

function parseValue(token: string, spec: FieldSpec): number {
  if (/^\d+$/.test(token)) {
    const value = Number(token);
    if (!Number.isFinite(value) || value < spec.min || value > spec.max) {
      throw new SyntaxError(`value out of range: ${token}`);
    }
    return value;
  }
  if (spec.names !== null && /^[A-Za-z]{3}$/.test(token)) {
    const name = token.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(spec.names, name)) {
      return spec.names[name]!;
    }
  }
  throw new SyntaxError(`invalid value: ${token}`);
}

function parseStep(token: string): number {
  if (!/^\d+$/.test(token)) {
    throw new SyntaxError(`invalid step: ${token}`);
  }
  const step = Number(token);
  if (!(step >= 1)) {
    throw new SyntaxError(`invalid step: ${token}`);
  }
  return step;
}

function addValue(
  values: Set<number>,
  value: number,
  isDayOfWeek: boolean,
): void {
  values.add(isDayOfWeek && value === 7 ? 0 : value);
}

function parseField(
  field: string,
  spec: FieldSpec,
  isDayOfWeek: boolean,
): Set<number> {
  const values = new Set<number>();
  const items = field.split(",");

  for (const item of items) {
    if (item === "") {
      throw new SyntaxError("empty item in field");
    }

    const slashParts = item.split("/");
    if (slashParts.length > 2) {
      throw new SyntaxError(`invalid item: ${item}`);
    }

    const base = slashParts[0]!;
    let step: number | undefined;
    if (slashParts.length === 2) {
      step = parseStep(slashParts[1]!);
    }

    if (base === "") {
      throw new SyntaxError(`invalid item: ${item}`);
    }

    if (base === "*") {
      if (step === undefined) {
        for (let value = spec.min; value <= spec.max; value++) {
          addValue(values, value, isDayOfWeek);
        }
      } else {
        for (let value = spec.min; value <= spec.max; value += step) {
          addValue(values, value, isDayOfWeek);
        }
      }
      continue;
    }

    const dashParts = base.split("-");
    if (dashParts.length === 1) {
      const start = parseValue(dashParts[0]!, spec);
      if (step === undefined) {
        addValue(values, start, isDayOfWeek);
      } else {
        for (let value = start; value <= spec.max; value += step) {
          addValue(values, value, isDayOfWeek);
        }
      }
    } else if (dashParts.length === 2) {
      const start = parseValue(dashParts[0]!, spec);
      const end = parseValue(dashParts[1]!, spec);
      if (start > end) {
        throw new SyntaxError(`invalid range: ${base}`);
      }
      if (step === undefined) {
        for (let value = start; value <= end; value++) {
          addValue(values, value, isDayOfWeek);
        }
      } else {
        for (let value = start; value <= end; value += step) {
          addValue(values, value, isDayOfWeek);
        }
      }
    } else {
      throw new SyntaxError(`invalid item: ${item}`);
    }
  }

  return values;
}

export function nextRun(expr: string, after: Date): Date | null {
  const afterMs = after.getTime();
  if (Number.isNaN(afterMs)) {
    throw new RangeError("after is an invalid Date");
  }

  if (typeof expr !== "string") {
    throw new SyntaxError("expression must be a string");
  }

  const trimmed = expr.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
  if (trimmed === "") {
    throw new SyntaxError("expression must have exactly five fields");
  }

  const fields = trimmed.split(/[ \t]+/);
  if (fields.length !== 5) {
    throw new SyntaxError("expression must have exactly five fields");
  }

  const minutes = parseField(fields[0]!, FIELD_SPECS[0]!, false);
  const hours = parseField(fields[1]!, FIELD_SPECS[1]!, false);
  const daysOfMonth = parseField(fields[2]!, FIELD_SPECS[2]!, false);
  const months = parseField(fields[3]!, FIELD_SPECS[3]!, false);
  const daysOfWeek = parseField(fields[4]!, FIELD_SPECS[4]!, true);

  const domOpen = fields[2] === "*";
  const dowOpen = fields[4] === "*";

  const candidateMs = Math.floor(afterMs / 60000) * 60000 + 60000;
  const candidate = new Date(candidateMs);
  if (Number.isNaN(candidate.getTime())) {
    return null;
  }

  const startYear = candidate.getUTCFullYear();
  const candidateHour = candidate.getUTCHours();
  const candidateMinute = candidate.getUTCMinutes();

  const minutesSorted = [...minutes].sort((a, b) => a - b);
  const hoursSorted = [...hours].sort((a, b) => a - b);

  let dayStartMs = Math.floor(candidateMs / 86400000) * 86400000;
  let isFirstDay = true;

  // The Gregorian calendar repeats every 400 years (146097 days,
  // an exact number of weeks). Checking through the end of
  // startYear + 400 includes 400 complete years, so if no match
  // is found by then, no match exists at all.
  while (true) {
    const day = new Date(dayStartMs);
    if (Number.isNaN(day.getTime())) {
      return null;
    }
    if (day.getUTCFullYear() > startYear + 400) {
      return null;
    }

    if (months.has(day.getUTCMonth() + 1)) {
      const dom = day.getUTCDate();
      const dow = day.getUTCDay();

      let dayMatches: boolean;
      if (!domOpen && !dowOpen) {
        dayMatches = daysOfMonth.has(dom) || daysOfWeek.has(dow);
      } else if (!domOpen) {
        dayMatches = daysOfMonth.has(dom);
      } else if (!dowOpen) {
        dayMatches = daysOfWeek.has(dow);
      } else {
        dayMatches = true;
      }

      if (dayMatches) {
        if (!isFirstDay) {
          return new Date(
            dayStartMs + hoursSorted[0]! * 3600000 + minutesSorted[0]! * 60000,
          );
        }
        for (const hour of hoursSorted) {
          if (hour < candidateHour) continue;
          for (const minute of minutesSorted) {
            if (hour === candidateHour && minute < candidateMinute) continue;
            return new Date(dayStartMs + hour * 3600000 + minute * 60000);
          }
        }
      }
    }

    isFirstDay = false;
    dayStartMs += 86400000;
  }
}
