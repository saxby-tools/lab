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

interface ParsedField {
  values: Set<number>;
  open: boolean;
}

function countChar(value: string, ch: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === ch) count++;
  }
  return count;
}

function parseValueToken(
  token: string,
  min: number,
  max: number,
  names: ReadonlyMap<string, number> | null,
): number {
  if (token.length === 0) {
    throw new SyntaxError("Empty cron value");
  }
  if (/^[0-9]+$/.test(token)) {
    const stripped = token.replace(/^0+/, "");
    if (stripped.length > 2) {
      // At least 100, above every field maximum (59).
      throw new SyntaxError(`Cron value out of range: "${token}"`);
    }
    const value = stripped === "" ? 0 : Number(stripped);
    if (value < min || value > max) {
      throw new SyntaxError(`Cron value out of range: "${token}"`);
    }
    return value;
  }
  if (/^[A-Za-z]+$/.test(token)) {
    if (names === null || token.length !== 3) {
      throw new SyntaxError(`Invalid cron name: "${token}"`);
    }
    const value = names.get(token.toUpperCase());
    if (value === undefined) {
      throw new SyntaxError(`Unknown cron name: "${token}"`);
    }
    return value;
  }
  throw new SyntaxError(`Invalid cron value: "${token}"`);
}

function parseStepToken(token: string): number {
  if (token.length === 0 || !/^[0-9]+$/.test(token)) {
    throw new SyntaxError(`Invalid cron step: "${token}"`);
  }
  const stripped = token.replace(/^0+/, "");
  if (stripped === "") {
    throw new SyntaxError("Cron step must be at least 1");
  }
  if (stripped.length > 2) {
    // At least 100, wider than any field range; only the first value results.
    return 1000;
  }
  const value = Number(stripped);
  if (value < 1) {
    throw new SyntaxError("Cron step must be at least 1");
  }
  return value;
}

function parseField(
  field: string,
  min: number,
  max: number,
  names: ReadonlyMap<string, number> | null,
  normalizeSeven: boolean,
): ParsedField {
  const values = new Set<number>();
  const items = field.split(",");
  for (const item of items) {
    if (item.length === 0) {
      throw new SyntaxError(`Empty item in cron field "${field}"`);
    }
    if (countChar(item, "/") > 1) {
      throw new SyntaxError(`Invalid cron item "${item}"`);
    }
    let base = item;
    let step: number | undefined;
    const slashIndex = item.indexOf("/");
    if (slashIndex !== -1) {
      base = item.slice(0, slashIndex);
      if (base.length === 0) {
        throw new SyntaxError(`Invalid cron item "${item}"`);
      }
      step = parseStepToken(item.slice(slashIndex + 1));
    }

    let start: number;
    let end: number;
    if (base === "*") {
      start = min;
      end = max;
    } else if (base.includes("-")) {
      if (countChar(base, "-") > 1) {
        throw new SyntaxError(`Invalid cron range "${base}"`);
      }
      const dashIndex = base.indexOf("-");
      const aToken = base.slice(0, dashIndex);
      const bToken = base.slice(dashIndex + 1);
      if (aToken.length === 0 || bToken.length === 0) {
        throw new SyntaxError(`Invalid cron range "${base}"`);
      }
      const a = parseValueToken(aToken, min, max, names);
      const b = parseValueToken(bToken, min, max, names);
      if (a > b) {
        throw new SyntaxError(`Cron range runs backward: "${base}"`);
      }
      start = a;
      end = b;
    } else {
      const a = parseValueToken(base, min, max, names);
      start = a;
      end = step !== undefined ? max : a;
    }

    const effectiveStep = step ?? 1;
    for (let value = start; value <= end; value += effectiveStep) {
      values.add(normalizeSeven && value === 7 ? 0 : value);
    }
  }
  if (values.size === 0) {
    throw new SyntaxError(`Cron field has no values: "${field}"`);
  }
  return { values, open: field === "*" };
}

function makeUtcDate(
  year: number,
  monthIndex: number,
  day: number,
  hour: number,
  minute: number,
): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  date.setUTCHours(hour, minute, 0, 0);
  return date;
}

export function nextRun(expr: string, after: Date): Date | null {
  if (typeof expr !== "string") {
    throw new SyntaxError("Cron expression must be a string");
  }
  const afterMs = after.getTime();
  if (Number.isNaN(afterMs)) {
    throw new RangeError("after must be a valid Date");
  }

  const trimmed = expr.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
  if (trimmed.length === 0) {
    throw new SyntaxError("Cron expression is empty");
  }
  const fields = trimmed.split(/[ \t]+/);
  if (fields.length !== 5) {
    throw new SyntaxError("Cron expression must have exactly five fields");
  }

  const minuteField = parseField(fields[0], 0, 59, null, false);
  const hourField = parseField(fields[1], 0, 23, null, false);
  const dayOfMonthField = parseField(fields[2], 1, 31, null, false);
  const monthField = parseField(fields[3], 1, 12, MONTH_NAMES, false);
  const dayOfWeekField = parseField(fields[4], 0, 7, DAY_OF_WEEK_NAMES, true);

  const minutes = [...minuteField.values].sort((a, b) => a - b);
  const hours = [...hourField.values].sort((a, b) => a - b);

  const firstCandidateMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  if (!Number.isFinite(firstCandidateMs)) {
    return null;
  }

  // The Gregorian calendar repeats every 400 years, so a full 400-year
  // window contains a match whenever any future match exists.
  // 400 * 366 + 2 days is safely more than the 146,097 days in 400 years,
  // including the boundary date.
  const maxDays = 400 * 366 + 2;
  let cursorMs = firstCandidateMs;

  for (let dayIndex = 0; dayIndex < maxDays; dayIndex++) {
    const cursor = new Date(cursorMs);
    if (Number.isNaN(cursor.getTime())) {
      return null;
    }
    const year = cursor.getUTCFullYear();
    const monthIndex = cursor.getUTCMonth();
    const dayOfMonth = cursor.getUTCDate();
    const dayOfWeek = cursor.getUTCDay();

    if (monthField.values.has(monthIndex + 1)) {
      let dayMatches: boolean;
      if (dayOfMonthField.open && dayOfWeekField.open) {
        dayMatches = true;
      } else if (dayOfMonthField.open) {
        dayMatches = dayOfWeekField.values.has(dayOfWeek);
      } else if (dayOfWeekField.open) {
        dayMatches = dayOfMonthField.values.has(dayOfMonth);
      } else {
        dayMatches = dayOfMonthField.values.has(dayOfMonth) ||
          dayOfWeekField.values.has(dayOfWeek);
      }

      if (dayMatches) {
        const thresholdHour = cursor.getUTCHours();
        const thresholdMinute = cursor.getUTCMinutes();
        for (const hour of hours) {
          if (hour < thresholdHour) continue;
          if (hour === thresholdHour) {
            for (const minute of minutes) {
              if (minute >= thresholdMinute) {
                return makeUtcDate(year, monthIndex, dayOfMonth, hour, minute);
              }
            }
          } else {
            const firstMinute = minutes[0];
            if (firstMinute !== undefined) {
              return makeUtcDate(year, monthIndex, dayOfMonth, hour, firstMinute);
            }
          }
        }
      }
    }

    const midnightMs = makeUtcDate(year, monthIndex, dayOfMonth, 0, 0).getTime();
    cursorMs = midnightMs + 86_400_000;
    if (!Number.isFinite(cursorMs)) {
      return null;
    }
  }

  return null;
}
