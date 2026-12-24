const MONTH_NAMES: Record<string, number> = {
  JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
  JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
};

function parseValue(
  s: string,
  min: number,
  max: number,
  names: Record<string, number> | null,
): number {
  if (/^\d+$/.test(s)) {
    const v = parseInt(s, 10);
    if (v < min || v > max) {
      throw new SyntaxError(`Value ${v} out of range [${min}-${max}]`);
    }
    return v;
  }
  if (names) {
    const key = s.toUpperCase();
    const v = names[key];
    if (v !== undefined) return v;
  }
  throw new SyntaxError(`Invalid value: "${s}"`);
}

function parseItem(
  item: string,
  min: number,
  max: number,
  names: Record<string, number> | null,
  out: Set<number>,
): void {
  let base: string;
  let step = 1;
  let hasStep = false;

  const slashParts = item.split("/");
  if (slashParts.length > 1) {
    if (slashParts.length !== 2) {
      throw new SyntaxError(`Invalid item: "${item}"`);
    }
    base = slashParts[0];
    const stepStr = slashParts[1];
    if (!/^\d+$/.test(stepStr)) {
      throw new SyntaxError(`Invalid step in "${item}"`);
    }
    step = parseInt(stepStr, 10);
    if (step < 1) {
      throw new SyntaxError(`Step must be at least 1 in "${item}"`);
    }
    hasStep = true;
  } else {
    base = item;
  }

  if (base === "") {
    throw new SyntaxError(`Empty base in item "${item}"`);
  }

  let start: number;
  let end: number;

  if (base === "*") {
    start = min;
    end = max;
  } else if (base.includes("-")) {
    const dashParts = base.split("-");
    if (dashParts.length !== 2) {
      throw new SyntaxError(`Invalid range in "${item}"`);
    }
    start = parseValue(dashParts[0], min, max, names);
    end = parseValue(dashParts[1], min, max, names);
    if (start > end) {
      throw new SyntaxError(`Range ${start}-${end} goes backward`);
    }
  } else {
    start = parseValue(base, min, max, names);
    end = hasStep ? max : start;
  }

  for (let v = start; v <= end; v += step) {
    out.add(v);
  }
}

function parseField(
  field: string,
  min: number,
  max: number,
  names: Record<string, number> | null,
): Set<number> {
  const items = field.split(",");
  const values = new Set<number>();
  for (const item of items) {
    if (item === "") {
      throw new SyntaxError("Empty item in field");
    }
    parseItem(item, min, max, names, values);
  }
  return values;
}

export function nextRun(expr: string, after: Date): Date | null {
  if (Number.isNaN(after.getTime())) {
    throw new RangeError("after is not a valid date");
  }

  const trimmed = expr.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new SyntaxError(`Expected 5 fields, got ${fields.length}`);
  }

  const [minF, hourF, domF, monF, dowF] = fields;

  const minutes = parseField(minF, 0, 59, null);
  const hours = parseField(hourF, 0, 23, null);
  const doms = parseField(domF, 1, 31, null);
  const months = parseField(monF, 1, 12, MONTH_NAMES);
  const dows = parseField(dowF, 0, 7, DOW_NAMES);

  // 7 is Sunday; fold it into 0 so getUTCDay() (0–6) matches.
  if (dows.has(7)) {
    dows.add(0);
  }

  const domOpen = domF === "*";
  const dowOpen = dowF === "*";

  const matchesDay = (d: Date): boolean => {
    const dom = d.getUTCDate();
    const dow = d.getUTCDay();
    if (domOpen && dowOpen) return true;
    if (!domOpen && !dowOpen) return doms.has(dom) || dows.has(dow);
    if (!domOpen) return doms.has(dom);
    return dows.has(dow);
  };

  // Start from the first whole minute strictly after `after`.
  const d = new Date(after.getTime());
  d.setUTCSeconds(0, 0);
  if (d.getTime() <= after.getTime()) {
    d.setUTCMinutes(d.getUTCMinutes() + 1);
  }

  // Upper bound: the longest gap between matches is 8 years (Feb 29 around
  // the year 2100), so 9 years is a safe search window.
  const limit = d.getTime() + 9 * 366 * 86_400_000;

  while (d.getTime() <= limit) {
    // Month
    if (!months.has(d.getUTCMonth() + 1)) {
      d.setUTCMonth(d.getUTCMonth() + 1, 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }

    // Day of month / day of week
    if (!matchesDay(d)) {
      d.setUTCDate(d.getUTCDate() + 1);
      d.setUTCHours(0, 0, 0, 0);
      continue;
    }

    // Hour
    if (!hours.has(d.getUTCHours())) {
      d.setUTCHours(d.getUTCHours() + 1);
      d.setUTCMinutes(0, 0, 0);
      continue;
    }

    // Minute
    if (!minutes.has(d.getUTCMinutes())) {
      d.setUTCMinutes(d.getUTCMinutes() + 1);
      d.setUTCSeconds(0, 0);
      continue;
    }

    return new Date(d.getTime());
  }

  return null;
}
