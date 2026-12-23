/**
 * A schema validator for HTML form posts and JSON bodies.
 *
 * Every value — the root, each object field, each array item — goes through
 * the same four steps: trim, missing, convert, check. All errors found are
 * reported, in a well defined order; validation never stops at the first one.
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

/** `-12` / `-12.34` / `12`, and nothing else. */
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;
/** `-12` / `12`, and nothing else. */
const INTEGER_TEXT = /^-?\d+$/;

/** Lower-cased forms accepted by a boolean schema. */
const TRUE_TEXTS = ["true", "1", "yes", "on"];
const FALSE_TEXTS = ["false", "0", "no", "off"];

/** One value's outcome: every error in its subtree, plus its converted output. */
interface Outcome {
  errors: FieldError[];
  value: unknown;
}

function hasOwn(object: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function fieldPath(parent: string, key: string): string {
  return parent === "" ? key : parent + "." + key;
}

function itemPath(parent: string, index: number): string {
  return `${parent}[${index}]`;
}

function fail(path: string, code: string): Outcome {
  return { errors: [{ path, code }], value: undefined };
}

function done(value: unknown): Outcome {
  return { errors: [], value };
}

/**
 * Validate `input` against `schema`, returning the converted value or every
 * error found. `input` is only ever read, never modified.
 */
export function validate(schema: Schema, input: unknown): Result {
  const outcome = check(schema, input, "", false);
  if (outcome.errors.length > 0) {
    return { ok: false, errors: outcome.errors };
  }
  return { ok: true, value: outcome.value };
}

/**
 * Run the four steps for a single value.
 *
 * `forceRequired` marks array items, which are required whatever their own
 * schema says (defaults still win).
 */
function check(
  schema: Schema,
  input: unknown,
  path: string,
  forceRequired: boolean,
): Outcome {
  // 1. Trim. Every string is trimmed, whatever the schema type; the only
  //    exception is a string schema that explicitly keeps it as it is.
  let value: unknown = input;
  if (
    typeof value === "string" &&
    !(schema.type === "string" && schema.trim === false)
  ) {
    value = value.trim();
  }

  // 2. Missing: a default wins outright, then `required`, then silence.
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      return done(schema.default);
    }
    if (forceRequired || schema.required === true) {
      return fail(path, "required");
    }
    return done(undefined);
  }

  // 3. Convert and 4. Check, by type.
  if (schema.type === "string") return checkString(schema, value, path);
  if (schema.type === "number") return checkNumber(schema, value, path, false);
  if (schema.type === "integer") return checkNumber(schema, value, path, true);
  if (schema.type === "boolean") return checkBoolean(value, path);
  if (schema.type === "enum") return checkEnum(schema, value, path);
  if (schema.type === "array") return checkArray(schema, value, path);
  return checkObject(schema, value, path);
}

function checkString(schema: StringSchema, value: unknown, path: string): Outcome {
  if (typeof value !== "string") return fail(path, "type");
  const text = value;
  if (schema.minLength !== undefined && text.length < schema.minLength) {
    return fail(path, "too_short");
  }
  if (schema.maxLength !== undefined && text.length > schema.maxLength) {
    return fail(path, "too_long");
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(text)) {
    return fail(path, "pattern");
  }
  return done(text);
}

function checkNumber(
  schema: NumberSchema | IntegerSchema,
  value: unknown,
  path: string,
  integer: boolean,
): Outcome {
  let out: number;
  if (typeof value === "number") {
    if (integer ? !Number.isInteger(value) : !Number.isFinite(value)) {
      return fail(path, "type");
    }
    out = value;
  } else if (typeof value === "string") {
    if (!(integer ? INTEGER_TEXT : NUMBER_TEXT).test(value)) {
      return fail(path, "type");
    }
    out = Number(value);
  } else {
    return fail(path, "type");
  }
  if (schema.min !== undefined && out < schema.min) return fail(path, "too_small");
  if (schema.max !== undefined && out > schema.max) return fail(path, "too_large");
  return done(out);
}

function checkBoolean(value: unknown, path: string): Outcome {
  if (typeof value === "boolean") return done(value);
  if (typeof value === "string") {
    const text = value.toLowerCase();
    if (TRUE_TEXTS.includes(text)) return done(true);
    if (FALSE_TEXTS.includes(text)) return done(false);
  }
  return fail(path, "type");
}

function checkEnum(schema: EnumSchema, value: unknown, path: string): Outcome {
  if (typeof value !== "string") return fail(path, "type");
  if (!schema.values.includes(value)) return fail(path, "enum");
  return done(value);
}

function checkArray(schema: ArraySchema, value: unknown, path: string): Outcome {
  if (!Array.isArray(value)) return fail(path, "type");
  const items = value as unknown[];
  const errors: FieldError[] = [];

  if (schema.minItems !== undefined && items.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  }
  if (schema.maxItems !== undefined && items.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }

  const out: unknown[] = [];
  for (let index = 0; index < items.length; index++) {
    // Items are always required; the loop runs even after a length failure.
    const child = check(schema.items, items[index], itemPath(path, index), true);
    errors.push(...child.errors);
    out.push(child.value);
  }
  return { errors, value: out };
}

function checkObject(schema: ObjectSchema, value: unknown, path: string): Outcome {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(path, "type");
  }
  const input = value as Record<string, unknown>;
  const fields = schema.fields;
  const errors: FieldError[] = [];
  const out: Record<string, unknown> = {};

  for (const key of Object.keys(fields)) {
    // Only own properties count; inherited names such as `toString` do not.
    const child = check(
      fields[key],
      hasOwn(input, key) ? input[key] : undefined,
      fieldPath(path, key),
      false,
    );
    errors.push(...child.errors);
    if (child.value !== undefined) {
      // defineProperty, so a field named `__proto__` becomes an own property
      // instead of replacing the output's prototype.
      Object.defineProperty(out, key, {
        value: child.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  }

  if (schema.unknownKeys === "error") {
    for (const key of Object.keys(input)) {
      if (!hasOwn(fields, key)) {
        errors.push({ path: fieldPath(path, key), code: "unknown_key" });
      }
    }
  }

  return { errors, value: out };
}
