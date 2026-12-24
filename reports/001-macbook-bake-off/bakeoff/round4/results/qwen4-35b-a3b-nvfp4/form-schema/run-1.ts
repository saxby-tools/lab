/**
 * A schema validator for untrusted data arriving as HTML form posts
 * (`application/x-www-form-urlencoded`, `multipart/form-data`) or JSON
 * request bodies.
 *
 * `validate` never throws, never mutates its input, and collects every
 * problem it finds instead of stopping at the first one.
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

/** Whole-string shapes accepted when parsing a number out of a string. */
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;
const INTEGER_TEXT = /^-?\d+$/;

/** Strings a boolean schema accepts, compared case-insensitively. */
const TRUE_TEXT = new Set(["true", "1", "yes", "on"]);
const FALSE_TEXT = new Set(["false", "0", "no", "off"]);

const HAS_OWN = Object.prototype.hasOwnProperty;

export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const value = parse(schema, input, "", false, errors);
  return errors.length === 0 ? { ok: true, value } : { ok: false, errors };
}

/**
 * Runs one value — the root, an object field or an array item — through the
 * four steps (trim, missing, convert, check) and returns its converted output,
 * or `undefined` when the value is missing and optional.
 *
 * `itemRequired` marks an array item, which is always required unless the
 * item schema provides a default.
 */
function parse(
  schema: Schema,
  raw: unknown,
  path: string,
  itemRequired: boolean,
  errors: FieldError[],
): unknown {
  const value = trim(schema, raw);

  // Step 2: missing values fall back to the default, or are reported.
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) return schema.default;
    if (itemRequired || schema.required === true) fail(errors, path, "required");
    return undefined;
  }

  // Steps 3 and 4: convert, then check the limits of that type.
  switch (schema.type) {
    case "string":
      return parseString(schema, value, path, errors);
    case "number":
    case "integer":
      return parseNumber(schema, value, path, errors);
    case "boolean":
      return parseBoolean(value, path, errors);
    case "enum":
      return parseEnum(schema, value, path, errors);
    case "array":
      return parseArray(schema, value, path, errors);
    case "object":
      return parseObject(schema, value, path, errors);
    default: {
      // Unreachable: every member of the union is handled above.
      const unreachable: never = schema;
      return unreachable;
    }
  }
}

/** Step 1: trim strings, unless a string schema opts out. */
function trim(schema: Schema, raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  if (schema.type === "string" && schema.trim === false) return raw;
  return raw.trim();
}

/** Records one error and returns `undefined`, the output of a failed value. */
function fail(errors: FieldError[], path: string, code: string): undefined {
  errors.push({ path, code });
  return undefined;
}

function fieldPath(parent: string, key: string): string {
  return parent === "" ? key : `${parent}.${key}`;
}

function parseString(
  schema: StringSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "string") return fail(errors, path, "type");
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    return fail(errors, path, "too_short");
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    return fail(errors, path, "too_long");
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    return fail(errors, path, "pattern");
  }
  return value;
}

/**
 * Converts a number or a string to a finite number, or returns `undefined`
 * when the value is not an acceptable spelling of one.
 */
function toNumber(value: unknown, whole: boolean): number | undefined {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return undefined;
    if (whole && !Number.isInteger(value)) return undefined;
    return value;
  }
  if (typeof value === "string") {
    const text = whole ? INTEGER_TEXT : NUMBER_TEXT;
    return text.test(value) ? Number(value) : undefined;
  }
  return undefined;
}

function parseNumber(
  schema: NumberSchema | IntegerSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  const number = toNumber(value, schema.type === "integer");
  if (number === undefined) return fail(errors, path, "type");
  if (schema.min !== undefined && number < schema.min) {
    return fail(errors, path, "too_small");
  }
  if (schema.max !== undefined && number > schema.max) {
    return fail(errors, path, "too_large");
  }
  return number;
}

function parseBoolean(
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const text = value.toLowerCase();
    if (TRUE_TEXT.has(text)) return true;
    if (FALSE_TEXT.has(text)) return false;
  }
  return fail(errors, path, "type");
}

function parseEnum(
  schema: EnumSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value !== "string") return fail(errors, path, "type");
  if (!schema.values.includes(value)) return fail(errors, path, "enum");
  return value;
}

function parseArray(
  schema: ArraySchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (!Array.isArray(value)) return fail(errors, path, "type");
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    fail(errors, path, "too_few");
  } else if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    fail(errors, path, "too_many");
  }
  // Items are still validated after a failed length check.
  const output: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    output.push(parse(schema.items, value[i], `${path}[${i}]`, true, errors));
  }
  return output;
}

function parseObject(
  schema: ObjectSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return fail(errors, path, "type");
  }
  const fields = schema.fields;
  const output: Record<string, unknown> = {};

  for (const [key, field] of Object.entries(fields)) {
    const child = parse(field, ownValue(value, key), fieldPath(path, key), false, errors);
    if (child !== undefined) defineOwn(output, key, child);
  }

  if (schema.unknownKeys === "error") {
    for (const key of Object.keys(value)) {
      if (!HAS_OWN.call(fields, key)) {
        fail(errors, fieldPath(path, key), "unknown_key");
      }
    }
  }

  return output;
}

/**
 * Reads an own property of `input`, or `undefined` when there is none. The
 * prototype chain is never consulted and accessor code never runs, so keys
 * such as `__proto__`, `constructor` and `toString` behave like any other.
 */
function ownValue(input: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(input, key);
  return descriptor === undefined ? undefined : descriptor.value;
}

/**
 * Defines an own data property; plain assignment would change the prototype
 * of the output for a key named `__proto__`.
 */
function defineOwn(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}
