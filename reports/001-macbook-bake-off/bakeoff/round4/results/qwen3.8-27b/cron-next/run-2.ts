const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

const MAX_DAYS: readonly number[] = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

interface ParsedField {
  values: Set<number>;
  isOpen: boolean;
}

function parseValue(
  s: string,
  min: number,
  max: number,
  names: Record<string, number> | null,
): number {
  if (/^\d+$/.test(s)) {
    const v = parseInt(s, 10);
    if (v < min || v > max) throw new SyntaxError(`Value out of range: ${s}`);
    return v;
  }
  if (names !== null) {
    const key = s.toUpperCase();
    if (Object.prototype.hasOwnProperty.call(names, key)) return names[key];
  }
  throw new SyntaxError(`Invalid value: ${s}`);
}

function parseItem(
  item: string,
  min: number,
  max: number,
  names: Record<string, number> | null,
  out: Set<number>,
): void {
  if (item === '') throw new SyntaxError('Empty item in cron field');

  const slashParts = item.split('/');
  if (slashParts.length > 2) throw new SyntaxError(`Invalid item: ${item}`);

  const rangePart = slashParts[0];
  let step = 1;

  if (slashParts.length === 2) {
    const ss = slashParts[1];
    if (ss === '' || !/^\d+$/.test(ss)) throw new SyntaxError(`Invalid step: ${item}`);
    step = parseInt(ss, 10);
    if (step < 1) throw new SyntaxError(`Step must be at least 1: ${item}`);
  }

  let lo: number, hi: number;

  if (rangePart === '*') {
    lo = min;
    hi = max;
  } else {
    const dashParts = rangePart.split('-');
    if (dashParts.length === 1) {
      lo = parseValue(rangePart, min, max, names);
      hi = slashParts.length === 2 ? max : lo;
    } else if (dashParts.length === 2) {
      lo = parseValue(dashParts[0], min, max, names);
      hi = parseValue(dashParts[1], min, max, names);
      if (lo > hi) throw new SyntaxError(`Backward range: ${rangePart}`);
    } else {
      throw new SyntaxError(`Invalid range: ${rangePart}`);
    }
  }

  for (let v = lo; v <= hi; v += step) out.add(v);
}

function parseField(
  field: string,
  min: number,
  max: number,
  names: Record<string, number> | null,
): ParsedField {
  const isOpen = field === '*';
  const values = new Set<number>();
  for (const item of field.split(',')) parseItem(item, min, max, names, values);
  return { values, isOpen };
}

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function dayMatches(
  day: number,
  dow: number,
  dom: ParsedField,
  dowF: ParsedField,
  dowSet: Set<number>,
): boolean {
  if (dom.isOpen && dowF.isOpen) return true;
  const dm = dom.values.has(day);
  const dw = dowSet.has(dow);
  if (dom.isOpen) return dw;
  if (dowF.isOpen) return dm;
  return dm || dw;
}

export function nextRun(expr: string, after: Date): Date | null {
  // Validate the `after` parameter
  if (Number.isNaN(after.getTime())) throw new RangeError('Invalid date');

  // Parse the five-field expression
  const trimmed = expr.replace(/^[\t ]+/, '').replace(/[\t ]+$/, '');
  if (trimmed === '') throw new SyntaxError('Empty cron expression');

  const fields = trimmed.split(/[\t ]+/);
  if (fields.length !== 5) throw new SyntaxError('Cron expression must have exactly 5 fields');

  const minF = parseField(fields[0], 0, 59, null);
  const hrF  = parseField(fields[1], 0, 23, null);
  const domF = parseField(fields[2], 1, 31, null);
  const monF = parseField(fields[3], 1, 12, MONTH_NAMES);
  const dowF = parseField(fields[4], 0, 7, DOW_NAMES);

  // Map 7 → 0 for day-of-week
  const dowSet = new Set<number>();
  for (const v of dowF.values) dowSet.add(v === 7 ? 0 : v);

  // Structural check: can the expression ever match a real calendar date?
  if (dowF.isOpen) {
    // DOW is open, so the day matches only via DOM.
    // Need at least one (month, day) pair where day ≤ max days in that month.
    let ok = false;
    for (const m of monF.values) {
      const md = MAX_DAYS[m - 1];
      for (const d of domF.values) {
        if (d <= md) { ok = true; break; }
      }
      if (ok) break;
    }
    if (!ok) return null;
  }
  // If DOW is restricted, the OR logic guarantees a match:
  // DOW set is always non-empty, and every valid (month, day) falls on every
  // weekday in some year, so at least one day in the month satisfies DOW.

  // Advance to the first whole minute strictly after `after`
  const t = new Date(after.getTime());
  t.setUTCSeconds(0, 0);
  if (t.getTime() <= after.getTime()) {
    t.setUTCMinutes(t.getUTCMinutes() + 1);
  }

  // Upper bound: 400-year proleptic Gregorian cycle
  const limit = t.getTime() + 400 * 366 * 24 * 3600 * 1000;

  while (t.getTime() <= limit) {
    const min = t.getUTCMinutes();
    const hr  = t.getUTCHours();
    const day = t.getUTCDate();
    const mon = t.getUTCMonth() + 1;
    const yr  = t.getUTCFullYear();
    const dow = t.getUTCDay();

    // Skip to next matching month
    if (!monF.values.has(mon)) {
      t.setUTCMonth(t.getUTCMonth() + 1, 1);
      t.setUTCHours(0, 0, 0);
      continue;
    }

    // Skip to next matching day
    if (!dayMatches(day, dow, domF, dowF, dowSet)) {
      t.setUTCDate(day + 1);
      t.setUTCHours(0, 0, 0);
      continue;
    }

    // Skip to next matching hour
    if (!hrF.values.has(hr)) {
      t.setUTCHours(hr + 1);
      t.setUTCMinutes(0);
      continue;
    }

    // Skip to next matching minute
    if (!minF.values.has(min)) {
      t.setUTCMinutes(min + 1);
      continue;
    }

    // All fields match
    return new Date(t.getTime());
  }

  return null;
}
