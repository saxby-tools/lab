export function nextRun(expr: string, after: Date): Date | null {
  if (Number.isNaN(after.getTime())) {
    throw new RangeError("after is not a valid date");
  }

  const fields = expr.trim().split(/[ \t]+/);
  if (fields.length !== 5) {
    throw new SyntaxError("expected exactly 5 fields");
  }
  for (const f of fields) {
    if (f.length === 0) {
      throw new SyntaxError("empty field");
    }
  }

  const monthNames: Record<string, number> = {
    JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
    JUL: 7, AUG: 8, SEP: 9, OCT: 10, NOV: 11, DEC: 12,
  };
  const dowNames: Record<string, number> = {
    SUN: 0, MON: 1, TUE: 2, WED: 3, THU: 4, FRI: 5, SAT: 6,
  };

  const domOpen = fields[2] === "*";
  const dowOpen = fields[4] === "*";

  const minutes = parseField(fields[0], 0, 59, null);
  const hours = parseField(fields[1], 0, 23, null);
  const doms = parseField(fields[2], 1, 31, null);
  const months = parseField(fields[3], 1, 12, monthNames);
  let dows = parseField(fields[4], 0, 7, dowNames);

  // 7 → 0 (both mean Sunday); do the conversion after all items are built
  if (dows.has(7)) {
    dows.delete(7);
    dows.add(0);
  }

  const sortedMinutes = [...minutes].sort((a, b) => a - b);
  const sortedHours = [...hours].sort((a, b) => a - b);

  // First candidate minute strictly after `after`
  const nxt = new Date(after.getTime());
  nxt.setUTCSeconds(0);
  nxt.setUTCMilliseconds(0);
  nxt.setUTCMinutes(nxt.getUTCMinutes() + 1);

  let year = nxt.getUTCFullYear();
  let month = nxt.getUTCMonth();
  let day = nxt.getUTCDate();
  const firstHour = nxt.getUTCHours();
  const firstMinute = nxt.getUTCMinutes();

  let first = true;
  const LIMIT = 366 * 12 + 1; // covers the 8-year leap gap plus buffer

  for (let i = 0; i < LIMIT; i++) {
    // --- month check ---
    if (!months.has(month + 1)) {
      const d = new Date(Date.UTC(year, month + 1, 1));
      year = d.getUTCFullYear();
      month = d.getUTCMonth();
      day = 1;
      first = false;
      continue;
    }

    // --- day check (dom / dow logic) ---
    const dow = new Date(Date.UTC(year, month, day)).getUTCDay();
    const domHit = doms.has(day);
    const dowHit = dows.has(dow);

    let dayOk: boolean;
    if (domOpen && dowOpen) {
      dayOk = true;
    } else if (!domOpen && !dowOpen) {
      dayOk = domHit || dowHit;
    } else if (!domOpen) {
      dayOk = domHit;
    } else {
      dayOk = dowHit;
    }

    if (!dayOk) {
      const d = new Date(Date.UTC(year, month, day + 1));
      year = d.getUTCFullYear();
      month = d.getUTCMonth();
      day = d.getUTCDate();
      first = false;
      continue;
    }

    // --- hour / minute search on this day ---
    const h0 = first ? firstHour : 0;
    const m0 = first ? firstMinute : 0;
    first = false;

    for (const h of sortedHours) {
      if (h < h0) continue;
      for (const m of sortedMinutes) {
        if (h === h0 && m < m0) continue;
        return new Date(Date.UTC(year, month, day, h, m, 0, 0));
      }
    }

    // No matching time on this day; advance to the next day
    const d = new Date(Date.UTC(year, month, day + 1));
    year = d.getUTCFullYear();
    month = d.getUTCMonth();
    day = d.getUTCDate();
  }

  return null;
}

// ---------------------------------------------------------------------------

function parseField(
  field: string,
  lo: number,
  hi: number,
  names: Record<string, number> | null,
): Set<number> {
  const items = field.split(",");
  const out = new Set<number>();

  for (const item of items) {
    if (item.length === 0) throw new SyntaxError("empty item");

    let base = item;
    let step = 1;
    let hasStep = false;

    const slash = item.indexOf("/");
    if (slash !== -1) {
      base = item.substring(0, slash);
      const s = item.substring(slash + 1);
      if (s === "" || !/^\d+$/.test(s)) {
        throw new SyntaxError("invalid step");
      }
      step = parseInt(s, 10);
      if (step === 0) throw new SyntaxError("step must be at least 1");
      hasStep = true;
    }

    if (base === "*") {
      for (let v = lo; v <= hi; v += step) out.add(v);
    } else if (base.includes("-")) {
      const parts = base.split("-");
      if (parts.length !== 2) throw new SyntaxError("invalid range");
      const a = parseVal(parts[0], lo, hi, names);
      const b = parseVal(parts[1], lo, hi, names);
      if (a > b) throw new SyntaxError("range start greater than end");
      for (let v = a; v <= b; v += step) out.add(v);
    } else {
      const a = parseVal(base, lo, hi, names);
      if (hasStep) {
        for (let v = a; v <= hi; v += step) out.add(v);
      } else {
        out.add(a);
      }
    }
  }

  return out;
}

function parseVal(
  s: string,
  lo: number,
  hi: number,
  names: Record<string, number> | null,
): number {
  if (/^\d+$/.test(s)) {
    const v = parseInt(s, 10);
    if (v < lo || v > hi) throw new SyntaxError(`value ${v} out of range`);
    return v;
  }
  if (names !== null) {
    const v = names[s.toUpperCase()];
    if (v !== undefined) return v;
  }
  throw new SyntaxError(`invalid value: ${s}`);
}
