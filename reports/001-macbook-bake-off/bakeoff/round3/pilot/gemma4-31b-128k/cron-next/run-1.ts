/**
 * nextRun finds the earliest date strictly later than 'after' that matches
 * the provided five-field cron expression.
 */
export function nextRun(expr: string, after: Date): Date | null {
  if (isNaN(after.getTime())) {
    throw new RangeError("Invalid Date object provided as 'after'");
  }

  const parsed = parseCron(expr);
  const result = new Date(after);
  
  // A result is always on a whole minute: seconds and milliseconds are 0.
  result.setUTCSeconds(0, 0);
  // We need the earliest time strictly later than 'after'.
  // If 'after' is already a whole minute, we must start searching from the next minute.
  if (result.getTime() <= after.getTime()) {
    result.setUTCMinutes(result.getUTCMinutes() + 1);
  }

  // The Gregorian calendar repeats every 400 years. 
  // If no match is found within 400 years, it will never match.
  const limit = new Date(result.getTime());
  limit.setUTCFullYear(limit.getUTCFullYear() + 400);

  while (result.getTime() < limit.getTime()) {
    if (matches(result, parsed)) {
      return result;
    }

    // Optimization: Jump to the next possible matching time to avoid minute-by-minute iteration.
    const min = result.getUTCMinutes();
    const hour = result.getUTCHours();
    const date = result.getUTCDate();
    const month = result.getUTCMonth() + 1;
    const dayOfWeek = result.getUTCDay();

    // 1. Check Minute
    if (!parsed.minutes.has(min)) {
      let nextMin = -1;
      for (let m = min + 1; m < 60; m++) {
        if (parsed.minutes.has(m)) {
          nextMin = m;
          break;
        }
      }
      if (nextMin === -1) {
        result.setUTCMinutes(0);
        result.setUTCHours(hour + 1);
        continue;
      } else {
        result.setUTCMinutes(nextMin);
        continue;
      }
    }

    // 2. Check Hour
    if (!parsed.hours.has(hour)) {
      let nextHour = -1;
      for (let h = hour + 1; h < 24; h++) {
        if (parsed.hours.has(h)) {
          nextHour = h;
          break;
        }
      }
      if (nextHour === -1) {
        result.setUTCHours(0);
        result.setUTCMinutes(0);
        result.setUTCDate(date + 1);
        continue;
      } else {
        result.setUTCHours(nextHour);
        result.setUTCMinutes(0);
        continue;
      }
    }

    // 3. Check Days/Months (Complex relationship between DOM and DOW)
    if (!matchesDays(result, parsed)) {
      result.setUTCDate(date + 1);
      result.setUTCHours(0);
      result.setUTCMinutes(0);
      continue;
    }

    // If we reached here, the current minute/hour/day match, 
    // but the date as a whole might not (e.g. month doesn't match).
    // Since we've already checked minutes and hours, 
    // we simply increment by one minute and loop.
    result.setUTCMinutes(min + 1);
  }

  return null;
}

interface ParsedCron {
  minutes: Set<number>;
  hours: Set<number>;
  dom: Set<number>;
  domOpen: boolean;
  month: Set<number>;
  dow: Set<number>;
  dowOpen: boolean;
}

function matches(date: Date, parsed: ParsedCron): boolean {
  if (!parsed.month.has(date.getUTCMonth() + 1)) return false;
  if (!parsed.hours.has(date.getUTCHours())) return false;
  if (!parsed.minutes.has(date.getUTCMinutes())) return false;
  return matchesDays(date, parsed);
}

function matchesDays(date: Date, parsed: ParsedCron): boolean {
  const dom = date.getUTCDate();
  const dow = date.getUTCDay();

  const domMatch = parsed.dom.has(dom);
  const dowMatch = parsed.dow.has(dow) || (dow === 0 && parsed.dow.has(7));

  if (parsed.domOpen && parsed.dowOpen) return true;
  if (!parsed.domOpen && !parsed.dowOpen) return domMatch || dowMatch;
  if (!parsed.domOpen) return domMatch;
  return dowMatch;
}

function parseCron(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) throw new SyntaxError("Expression must have exactly five fields");

  const monthNames: Record<string, number> = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
    JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
  };
  const dowNames: Record<string, number> = {
    SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
  };

  const parseField = (fieldStr: string, min: number, max: number, names: Record<string, number> | null) => {
    const isOpen = fieldStr === "*";
    const values = new Set<number>();
    const items = fieldStr.split(",");

    for (const item of items) {
      if (!item) throw new SyntaxError("Empty item in cron expression");
      
      const [rangePart, stepPart] = item.split("/");
      if (stepPart !== undefined) {
        const s = parseInt(stepPart, 10);
        if (isNaN(s) || s <= 0 || !/^\d+$/.test(stepPart)) {
          throw new SyntaxError(`Invalid step: ${stepPart}`);
        }

        let start: number;
        let end = max;

        if (rangePart === "*") {
          start = min;
        } else if (rangePart.includes("-")) {
          const [sRange, eRange] = rangePart.split("-");
          start = parseValue(sRange, names, min, max);
          end = parseValue(eRange, names, min, max);
          if (start > end) throw new SyntaxError(`Range backward: ${rangePart}`);
        } else {
          start = parseValue(rangePart, names, min, max);
        }

        for (let v = start; v <= end; v += s) {
          values.add(v);
        }
      } else {
        if (rangePart === "*") {
          // this case is handled by the loop over range if step was present, 
          // but here we just fill the set.
        }
        // Handle standard item (a, a-b)
        if (item === "*") {
          for (let v = min; v <= max; v++) values.add(v);
        } else if (item.includes("-")) {
          const [sRange, eRange] = item.split("-");
          const start = parseValue(sRange, names, min, max);
          const end = parseValue(eRange, names, min, max);
          if (start > end) throw new SyntaxError(`Range backward: ${item}`);
          for (let v = start; v <= end; v++) values.add(v);
        } else {
          values.add(parseValue(item, names, min, max));
        }
      }
    }
    return { values, isOpen };
  };

  const parseValue = (val: string, names: Record<string, number> | null, min: number, max: number): number => {
    if (/^\d+$/.test(val)) {
      const n = parseInt(val, 10);
      if (n < min || n > max) throw new SyntaxError(`Value ${val} out of range`);
      return n;
    }
    if (names && names[val.toUpperCase()]) {
      return names[val.toUpperCase()];
    }
    throw new SyntaxError(`Invalid value or name: ${val}`);
  };

  const minF = parseField(fields[0], 0, 59, null);
  const hourF = parseField(fields[1], 0, 23, null);
  const domF = parseField(fields[2], 1, 31, null);
  const monthF = parseField(fields[3], 1, 12, monthNames);
  const dowF = parseField(fields[4], 0, 7, dowNames);

  return {
    minutes: minF.values,
    hours: hourF.values,
    dom: domF.values,
    domOpen: domF.isOpen,
    month: monthF.values,
    dow: dowF.values,
    dowOpen: dowF.isOpen,
  };
}
