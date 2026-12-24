/**
 * Schema driven validator for HTML form posts and JSON bodies.
 *
 * Every value (the root, each object field, each array item) travels the same
 * pipeline: trim -> missing -> convert -> check. Validation collects *every*
 * error it can find, in a stable order, and never throws.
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

/* -------------------------------------------------------------------------- */
/* Internals                                                                   */
/* -------------------------------------------------------------------------- */

/** Whole-string shapes accepted from form data. */
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;
const INTEGER_TEXT = /^-?\d+$/;

const TRUE_WORDS = new Set(["true", "1", "yes", "on"]);
const FALSE_WORDS = new Set(["false", "0", "no", "off"]);

const hasOwnProperty = Object.prototype.hasOwnProperty;

/**
 * What one value produced. `false` means "nothing usable came out of this
 * value" (a `required` or `type` problem); it is still allowed to have pushed
 * errors for its own children.
 */
type Handled =
  | { produced: true; value: unknown }
  | { produced: false };

function fail(path: string, code: string, errors: FieldError[]): Handled {
  errors.push({ path, code });
  return { produced: false };
}

function hasOwn(target: object, key: string): boolean {
  return hasOwnProperty.call(target, key);
}

/** Field paths drop the separator at the root; array indices never do. */
function fieldPath(path: string, key: string): string {
  return path === "" ? key : `${path}.${key}`;
}

function itemPath(path: string, index: number): string {
  return `${path}[${index}]`;
}

/**
 * Create an own data property. Plain assignment would be wrong for a field
 * named `__proto__`: it would retarget the output's prototype instead of
 * adding a key.
 */
function define(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/**
 * Run the four-step pipeline for `raw` against `schema`.
 *
 * `forceRequired` marks array items, which are always required regardless of
 * what their own schema says.
 */
function handle(
  schema: Schema,
  raw: unknown,
  path: string,
  forceRequired: boolean,
  errors: FieldError[],
): Handled {
  // 1. Trim. Any string is trimmed, whatever the type, unless the schema is a
  // string schema that explicitly opted out.
  let value = raw;
  if (typeof value === "string" && !(schema.type === "string" && schema.trim === false)) {
    value = value.trim();
  }

  // 2. Missing: default wins, then `required`, then silence.
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      // Handed back exactly as given: no trim, no conversion, no checks.
      return { produced: true, value: schema.default };
    }
    if (forceRequired || schema.required === true) {
      return fail(path, "required", errors);
    }
    return { produced: true, value: undefined };
  }

  // 3. Convert and 4. check the limits of the type.
  switch (schema.type) {
    case "string":
      return handleString(schema, value, path, errors);
    case "number":
    case "integer":
      return handleNumber(schema, value, path, errors);
    case "boolean":
      return handleBoolean(value, path, errors);
    case "enum":
      return handleEnum(schema, value, path, errors);
    case "array":
      return handleArray(schema, value, path, errors);
    case "object":
      return handleObject(schema, value, path, errors);
  }
  // Unreachable: `Schema` is a closed union. Kept so the return type is total.
  return { produced: false };
}

function handleString(
  schema: StringSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): Handled {
  if (typeof value !== "string") {
    return fail(path, "type", errors);
  }
  // At most one error of its own: the first failing check.
  if (schema.minLength !== undefined && value.length < schema.minLength) {
    errors.push({ path, code: "too_short" });
  } else if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push({ path, code: "too_long" });
  } else if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    errors.push({ path, code: "pattern" });
  }
  return { produced: true, value };
}

function handleNumber(
  schema: NumberSchema | IntegerSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): Handled {
  let number: number;
  if (typeof value === "number") {
    number = value;
  } else if (typeof value === "string") {
    if (!(schema.type === "integer" ? INTEGER_TEXT : NUMBER_TEXT).test(value)) {
      return fail(path, "type", errors);
    }
    number = Number(value);
  } else {
    return fail(path, "type", errors);
  }
  // NaN, ±Infinity (a digit string can still overflow) and, for integers,
  // anything fractional are all `type` problems.
  if (!Number.isFinite(number)) {
    return fail(path, "type", errors);
  }
  if (schema.type === "integer" && !Number.isInteger(number)) {
    return fail(path, "type", errors);
  }
  if (schema.min !== undefined && number < schema.min) {
    errors.push({ path, code: "too_small" });
  } else if (schema.max !== undefined && number > schema.max) {
    errors.push({ path, code: "too_large" });
  }
  return { produced: true, value: number };
}

function handleBoolean(value: unknown, path: string, errors: FieldError[]): Handled {
  if (typeof value === "boolean") {
    return { produced: true, value };
  }
  if (typeof value === "string") {
    const word = value.toLowerCase();
    if (TRUE_WORDS.has(word)) return { produced: true, value: true };
    if (FALSE_WORDS.has(word)) return { produced: true, value: false };
  }
  return fail(path, "type", errors);
}

function handleEnum(
  schema: EnumSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): Handled {
  if (typeof value !== "string") {
    return fail(path, "type", errors);
  }
  if (!schema.values.includes(value)) {
    errors.push({ path, code: "enum" });
  }
  return { produced: true, value };
}

function handleArray(
  schema: ArraySchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): Handled {
  if (!Array.isArray(value)) {
    return fail(path, "type", errors);
  }
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  } else if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }
  // Items are visited whether or not a length check already failed.
  const output: unknown[] = [];
  for (let index = 0; index < value.length; index++) {
    const item = handle(schema.items, value[index], itemPath(path, index), true, errors);
    // A rejected item keeps its slot so the output stays index aligned.
    output.push(item.produced ? item.value : undefined);
  }
  return { produced: true, value: output };
}

function handleObject(
  schema: ObjectSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): Handled {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return fail(path, "type", errors);
  }
  const source = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};

  for (const key of Object.keys(schema.fields)) {
    // Own property only: inherited names such as `toString` never count.
    const raw = hasOwn(source, key) ? source[key] : undefined;
    const field = handle(schema.fields[key], raw, fieldPath(path, key), false, errors);
    if (field.produced && field.value !== undefined) {
      define(output, key, field.value);
    }
  }

  if (schema.unknownKeys === "error") {
    for (const key of Object.keys(source)) {
      if (!hasOwn(schema.fields, key)) {
        errors.push({ path: fieldPath(path, key), code: "unknown_key" });
      }
    }
  }

  return { produced: true, value: output };
}

/* -------------------------------------------------------------------------- */
/* Public entry point                                                          */
/* -------------------------------------------------------------------------- */

/**
 * Validate `input` against `schema`.
 *
 * Returns `{ ok: true, value }` with the converted output when there are no
 * problems, otherwise `{ ok: false, errors }` with every problem found. Never
 * throws, and never mutates `input`.
 */
export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const root = handle(schema, input, "", false, errors);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value: root.produced ? root.value : undefined };
}
