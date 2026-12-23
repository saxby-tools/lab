/**
 * Validator for data coming from HTML form posts and JSON bodies.
 *
 * `validate` walks a schema alongside an input, converts strings into real
 * types, reports every problem it finds (in a stable order) and returns a
 * brand new value. It never throws and never touches the input.
 */

export type Schema =
  | StringSchema
  | NumberSchema
  | IntegerSchema
  | BooleanSchema
  | EnumSchema
  | ArraySchema
  | ObjectSchema;

interface Common {
  required?: boolean;
  default?: unknown;
}

export interface StringSchema extends Common {
  type: "string";
  trim?: boolean;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
}

export interface NumberSchema extends Common {
  type: "number";
  min?: number;
  max?: number;
}

export interface IntegerSchema extends Common {
  type: "integer";
  min?: number;
  max?: number;
}

export interface BooleanSchema extends Common {
  type: "boolean";
}

export interface EnumSchema extends Common {
  type: "enum";
  values: string[];
}

export interface ArraySchema extends Common {
  type: "array";
  items: Schema;
  minItems?: number;
  maxItems?: number;
}

export interface ObjectSchema extends Common {
  type: "object";
  fields: Record<string, Schema>;
  unknownKeys?: "strip" | "error";
}

export interface FieldError {
  path: string;
  code: string;
}

export type Result =
  | { ok: true; value: unknown }
  | { ok: false; errors: FieldError[] };

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/**
 * Marks "this value produced no output". It never escapes into a result
 * value: object fields that are `ABSENT` are left out, and the root maps it
 * back to `undefined`.
 */
const ABSENT: unique symbol = Symbol("absent");

/** `"42"`, `"-3.50"`, `"007"`; never `"+1"`, `"1e3"`, `"0x10"`, `".5"`, `"5."`. */
const DECIMAL = /^-?\d+(?:\.\d+)?$/;
/** As `DECIMAL`, but without the fractional part. */
const WHOLE = /^-?\d+$/;

const TRUTHY_WORDS = new Set(["true", "1", "yes", "on"]);
const FALSY_WORDS = new Set(["false", "0", "no", "off"]);

/**
 * Check `input` against `schema`.
 *
 * Returns `{ ok: true, value }` with the converted value when there is no
 * error, otherwise `{ ok: false, errors }` holding every error found.
 */
export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const value = walk(schema, input, "", false, errors);
  return errors.length > 0
    ? { ok: false, errors }
    : { ok: true, value: value === ABSENT ? undefined : value };
}

/** Steps 1-4 for one value (the root, a field, an item). */
function walk(
  schema: Schema,
  raw: unknown,
  path: string,
  forceRequired: boolean,
  errors: FieldError[],
): unknown {
  // 1. Trim strings — every schema type, except a string schema that opted out.
  const value =
    typeof raw === "string" && !(schema.type === "string" && schema.trim === false)
      ? raw.trim()
      : raw;

  // 2. Missing: a default wins, then `required`, then simply no value.
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) return schema.default;
    if (forceRequired || schema.required === true) {
      errors.push({ path, code: "required" });
    }
    return ABSENT;
  }

  // 3. Convert, 4. check — a value reports at most one error of its own.
  switch (schema.type) {
    case "string":
      return checkString(schema, value, path, errors);
    case "number":
    case "integer":
      return checkNumber(schema, value, path, errors);
    case "boolean":
      return checkBoolean(schema, value, path, errors);
    case "enum":
      return checkEnum(schema, value, path, errors);
    case "array":
      return walkArray(schema, value, path, errors);
    case "object":
      return walkObject(schema, value, path, errors);
  }
}

function checkString(
  schema: StringSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "string") return reject(errors, path);
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    return reject(errors, path, "too_short");
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    return reject(errors, path, "too_long");
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    return reject(errors, path, "pattern");
  }
  return value;
}

function checkNumber(
  schema: NumberSchema | IntegerSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  const whole = schema.type === "integer";
  let num: number;

  if (typeof value === "number") {
    if (whole ? !Number.isInteger(value) : !Number.isFinite(value)) {
      return reject(errors, path);
    }
    num = value;
  } else if (typeof value === "string" && (whole ? WHOLE : DECIMAL).test(value)) {
    num = Number(value);
  } else {
    return reject(errors, path);
  }

  if (schema.min !== undefined && num < schema.min) {
    return reject(errors, path, "too_small");
  }
  if (schema.max !== undefined && num > schema.max) {
    return reject(errors, path, "too_large");
  }
  return num;
}

function checkBoolean(
  _schema: BooleanSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const word = value.toLowerCase();
    if (TRUTHY_WORDS.has(word)) return true;
    if (FALSY_WORDS.has(word)) return false;
  }
  return reject(errors, path);
}

function checkEnum(
  schema: EnumSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "string") return reject(errors, path);
  if (!schema.values.includes(value)) return reject(errors, path, "enum");
  return value;
}

function walkArray(
  schema: ArraySchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (!Array.isArray(value)) return reject(errors, path);

  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  } else if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }

  // Items are validated whatever happened to the length checks.
  const out: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    // Items are always required, no matter what the item schema says.
    const item = walk(schema.items, value[i], `${path}[${i}]`, true, errors);
    out.push(item === ABSENT ? undefined : item);
  }
  return out;
}

function walkObject(
  schema: ObjectSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return reject(errors, path);
  }

  const input = value as Record<string, unknown>;
  const fields = schema.fields;
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(fields)) {
    const field = walk(fields[key], own(input, key), childPath(path, key), false, errors);
    // `defineProperty`, so that keys like `__proto__` stay ordinary names.
    if (field !== ABSENT) {
      Object.defineProperty(out, key, {
        value: field,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }

  if (schema.unknownKeys === "error") {
    for (const key of Object.keys(input)) {
      if (!Object.prototype.hasOwnProperty.call(fields, key)) {
        errors.push({ path: childPath(path, key), code: "unknown_key" });
      }
    }
  }

  return out;
}

/** The input's own property value, or `undefined` — never an inherited one. */
function own(input: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(input, key) ? input[key] : undefined;
}

/** Record a single error for `path` and stop looking at that value. */
function reject(errors: FieldError[], path: string, code = "type"): ABSENT {
  errors.push({ path, code });
  return ABSENT;
}

/** `name`, `a.b` — the `.` is dropped at the root. */
function childPath(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`;
}
