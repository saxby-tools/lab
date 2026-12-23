```ts
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MAX_DATE_MS = 8_640_000_000_000_000;
const GREGORIAN_CYCLE_MS = 146_097 * DAY_MS;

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

interface FieldSpec {
  min: number;
  max: number;
  names?: ReadonlyMap<string, number>;
  sevenIsZero?: boolean;
}

function parseValue(token: string, spec: FieldSpec): number {
  if (/^[0-9]+$/.test(token)) {
    const value = Number(token);
    if (!Number.isInteger(value) || value < spec.min || value > spec.max) {
      throw new SyntaxError(`Value out of range: ${token}`);
    }
    return value;
  }
  if (spec.names !== undefined && /^[A-Za-z]+$/.test(token)) {
    const value = spec.names.get(token.toUpperCase());
    if (value !== undefined) {
      return value;
    }
  }
  throw new SyntaxError(`Invalid value: ${token}`);
}

function parseStep(token: string): number {
  if (!/^[0-9]+$/.test(token)) {
    throw new SyntaxError(`Invalid step: ${token}`);
  }
  const value = Number(token);
  if (!Number.isInteger(value) || value < 1) {
    throw new SyntaxError(`Invalid step: ${token}`);
  }
  return value;
}

function addValue(values: Set<number>, value: number, spec: FieldSpec): void {
  values.add(spec.sevenIsZero === true && value === 7 ? 0 : value);
}

function parseRange(range: string, spec: FieldSpec): [number, number] {
  const parts = range.split("-");
  if (parts.length !== 2) {
    throw new SyntaxError(`Invalid range: ${range}`);
  }
  const start = parseValue(parts[0], spec);
  const end = parseValue(parts[1], spec);
  if (start > end) {
    throw new SyntaxError(`Invalid range: ${range}`);
  }
  return [start, end];
}

function parseItem(item: string, spec: FieldSpec, values: Set<number>): void {
  if (item === "") {
    throw new SyntaxError("Empty item in field");
  }

  if (item.includes("/")) {
    const parts = item.split("/");
    if (parts.length !== 2) {
      throw new SyntaxError(`Invalid item: ${item}`);
    }
    const step = parseStep(parts[1]);
    let start: number;
    let end: number;
    if (parts[0] === "*") {
      start = spec.min;
      end = spec.max;
    } else if (parts[0].includes("-")) {
      [start, end] = parseRange(parts[0], spec);
    } else {
      start = parseValue(parts[0], spec);
      end = spec.max;
    }
    for (let value = start; value <= end; value += step) {
      addValue(values, value, spec);
    }
    return;
  }

  if (item === "*") {
    for (let value = spec.min; value <= spec.max; value++) {
      addValue(values, value, spec);
    }
    return;
  }

  if (item.includes("-")) {
    const [start, end] = parseRange(item, spec);
    for (let value = start; value <= end; value++) {
      addValue(values, value, spec);
    }
    return;
  }

  addValue(values, parseValue(item, spec), spec);
}

function parseField(field: string, spec: FieldSpec): Set<number> {
  const values = new Set<number>();
  for (const item of field.split(",")) {
    if (item === "") {
      throw new SyntaxError("Empty item in field");
    }
    parseItem(item, spec, values);
  }
  if (values.size === 0) {
    throw new SyntaxError("Field has no values");
  }
  return values;
}

export function nextRun(expr: string, after: Date): Date | null {
  if (typeof after?.getTime !== "function") {
    throw new RangeError("after must be a valid Date");
  }
  const afterMs = after.getTime();
  if (Number.isNaN(afterMs)) {
    throw new RangeError("after must be a valid Date");
  }

  if (typeof expr !== "string") {
    throw new SyntaxError("Expression must be a string");
  }

  const trimmed = expr.replace(/^[ \t]+/, "").replace(/[ \t]+$/, "");
  if (trimmed === "") {
    throw new SyntaxError("Expression must have five fields");
  }

  const fields = trimmed.split(/[ \t]+/);
  if (fields.length !== 5) {
    throw new SyntaxError("Expression must have five fields");
  }

  const minutes = parseField(fields[0], { min: 0, max: 59 });
  const hours = parseField(fields[1], { min: 0, max: 23 });
  const daysOfMonth = parseField(fields[2], { min: 1, max: 31 });
  const months = parseField(fields[3], {
    min: 1,
    max: 12,
    names: MONTH_NAMES,
  });
  const daysOfWeek = parseField(fields[4], {
    min: 0,
    max: 7,
    names: DAY_OF_WEEK_NAMES,
    sevenIsZero: true,
  });

  const domOpen = fields[2] === "*";
  const dowOpen = fields[4] === "*";

  const minutesSorted = [...minutes].sort((a, b) => a - b);
  const hoursSorted = [...hours].sort((a, b) => a - b);

  const firstCandidateMs =
    Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  if (firstCandidateMs > MAX_DATE_MS) {
    return