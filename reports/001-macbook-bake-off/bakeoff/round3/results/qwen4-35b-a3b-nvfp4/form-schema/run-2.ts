// solution.ts
//
// A dependency-free validator for values arriving from HTML form posts and
// JSON bodies. It coerces form strings into real types and reports every
// problem it finds, in a stable order, instead of stopping at the first one.
//
// Every value (the root, each object field, each array item) goes through
// four steps against its schema, in this order:
//   1. trim  -> 2. missing  -> 3. convert  -> 4. check
//
// `validate` is total: it never throws and never mutates the input.

/** Options shared by every schema node. */
export interface Common {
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

export type Schema =
  | StringSchema
  | NumberSchema
  | IntegerSchema
  | BooleanSchema
  | EnumSchema
  | ArraySchema
  | ObjectSchema;

export interface FieldError {
  path: string;
  code: string;
}

export type Result =
  | { ok: true; value: unknown }
  | { ok: false; errors: FieldError[] };

/* -------------------------------------------------------------------------- */
/* Internals                                                                   */
/* -------------------------------------------------------------------------- */

/** An optional `-`, digits, then optionally `.` plus one or more digits. */
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;
/** An optional `-` and one or more digits. */
const INTEGER_TEXT = /^-?\d+$/;

const TRUE_WORDS = new Set(["true", "1", "yes", "on"]);
const FALSE_WORDS = new Set(["false", "0", "no", "off"]);

/** Sentinel for "this value is not the requested scalar type". */
const NOT_A_NUMBER = Symbol("not-a-number");

const hasOwn = (target: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(target, key);

/** `a` + `b`, dropping the separator when `a` is the root path. */
const join = (path: string, key: string): string =>
  path === "" ? key : path + "." + key;

/**
 * Define `key` as an own property of `target`, bypassing any inherited
 * accessor of the same name. This makes `__proto__` an ordinary field name
 * and guarantees the prototype of the output is never touched.
 */
function setField(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** Validate `schema` against `input`; collect errors instead of throwing. */
export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const value = run(schema, input, "", errors, false);
  return errors.length === 0
    ? { ok: true, value }
    : { ok: false, errors };
}

/**
 * Run the four steps for one value.
 *
 * @param arrayItem true when this value is an array element, where a missing
 *                  value without a default is always a `required` error.
 * @returns the converted output, or `undefined` when the value is absent.
 */
function run(
  schema: Schema,
  raw: unknown,
  path: string,
  errors: FieldError[],
  arrayItem: boolean,
): unknown {
  // 1. Trim. Strings are always trimmed, except for a string schema that
  // explicitly opts out with `trim: false`.
  let value: unknown = raw;
  if (typeof value === "string") {
    const keepAsIs = schema.type === "string" && schema.trim === false;
    if (!keepAsIs) value = value.trim();
  }

  // 2. Missing: default first, then `required`, then simply absent.
  if (value === undefined || value === null || value === "") {
    const fallback = schema.default;
    if (fallback !== undefined) return fallback;
    if (schema.required === true || arrayItem) {
      errors.push({ path, code: "required" });
    }
    return undefined;
  }

  // 3. Convert, then 4. check the type's limits.
  switch (schema.type) {
    case "string":
      return convertString(schema, value, path, errors);
    case "number":
      return convertNumber(schema, value, false, path, errors);
    case "integer":
      return convertNumber(schema, value, true, path, errors);
    case "boolean":
      return convertBoolean(schema, value, path, errors);
    case "enum":
      return convertEnum(schema, value, path, errors);
    case "array":
      return convertArray(schema, value, path, errors);
    case "object":
      return convertObject(schema, value, path, errors);
  }
  return undefined;
}

/* ------------------------------- scalars ---------------------------------- */

function convertString(
  schema: StringSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "string") {
    errors.push({ path, code: "type" });
    return undefined;
  }
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    errors.push({ path, code: "too_short" });
    return undefined;
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push({ path, code: "too_long" });
    return undefined;
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    errors.push({ path, code: "pattern" });
    return undefined;
  }
  return value;
}

/** `BAD` when the value is not a valid representation of the requested type. */
function parseNumber(value: unknown, integer: boolean): number | symbol {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return NOT_A_NUMBER;
    if (integer && !Number.isInteger(value)) return NOT_A_NUMBER;
    return value;
  }
  if (typeof value === "string") {
    const text = integer ? INTEGER_TEXT : NUMBER_TEXT;
    if (!text.test(value)) return NOT_A_NUMBER;
    return Number(value);
  }
  return NOT_A_NUMBER;
}

function convertNumber(
  schema: NumberSchema | IntegerSchema,
  value: unknown,
  integer: boolean,
  path: string,
  errors: FieldError[],
): unknown {
  const parsed = parseNumber(value, integer);
  if (parsed === NOT_A_NUMBER) {
    errors.push({ path, code: "type" });
    return undefined;
  }
  const out = parsed as number;
  if (schema.min !== undefined && out < schema.min) {
    errors.push({ path, code: "too_small" });
    return undefined;
  }
  if (schema.max !== undefined && out > schema.max) {
    errors.push({ path, code: "too_large" });
    return undefined;
  }
  return out;
}

function convertBoolean(
  schema: BooleanSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const word = value.toLowerCase();
    if (TRUE_WORDS.has(word)) return true;
    if (FALSE_WORDS.has(word)) return false;
  }
  errors.push({ path, code: "type" });
  return undefined;
}

function convertEnum(
  schema: EnumSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "string") {
    errors.push({ path, code: "type" });
    return undefined;
  }
  if (!schema.values.includes(value)) {
    errors.push({ path, code: "enum" });
    return undefined;
  }
  return value;
}

/* -------------------------------- composites ------------------------------ */

function convertArray(
  schema: ArraySchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (!Array.isArray(value)) {
    errors.push({ path, code: "type" });
    return undefined;
  }
  const source = value as unknown[];

  if (schema.minItems !== undefined && source.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  } else if (schema.maxItems !== undefined && source.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }

  // Items are validated whether or not a length check failed.
  const output: unknown[] = [];
  for (let i = 0; i < source.length; i++) {
    output.push(run(schema.items, source[i], path + "[" + i + "]", errors, true));
  }
  return output;
}

function convertObject(
  schema: ObjectSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    errors.push({ path, code: "type" });
    return undefined;
  }

  const source = value as Record<string, unknown>;
  const fields = schema.fields;
  const output: Record<string, unknown> = {};

  // Own properties only: inherited names such as `toString` never count.
  for (const key of Object.keys(fields)) {
    const child = hasOwn(source, key) ? source[key] : undefined;
    const out = run(fields[key], child, join(path, key), errors, false);
    if (out !== undefined) setField(output, key, out);
  }

  // Unknown keys are reported after every field error, in input order.
  if (schema.unknownKeys === "error") {
    for (const key of Object.keys(source)) {
      if (!hasOwn(fields, key)) {
        errors.push({ path: join(path, key), code: "unknown_key" });
      }
    }
  }

  return output;
}
