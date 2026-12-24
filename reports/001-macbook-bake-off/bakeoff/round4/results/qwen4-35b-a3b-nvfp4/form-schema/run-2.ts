/**
 * A small schema validator for data coming from HTML form posts and JSON
 * bodies.
 *
 * It converts form strings into real values, coerces the supported scalar
 * types, walks objects and arrays, and reports *every* problem it finds in a
 * deterministic order instead of stopping at the first one.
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

/** `-42`, `-3.50`, `007` — but not `+1`, `1e3`, `0x10`, `.5`, `5.` or `1,000`. */
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;

/** As above, without the fractional part. */
const INTEGER_TEXT = /^-?\d+$/;

const TRUTHY_WORDS = new Set(["true", "1", "yes", "on"]);
const FALSY_WORDS = new Set(["false", "0", "no", "off"]);

function report(errors: FieldError[], path: string, code: string): void {
  errors.push({ path, code });
}

/** `a` at the root, `a.b` below it. Keys are never escaped. */
function fieldPath(parent: string, key: string): string {
  return parent === "" ? key : parent + "." + key;
}

/** `[0]` at the root, `tags[2]`, `a.b[0].c`. */
function itemPath(parent: string, index: number): string {
  return parent + "[" + index + "]";
}

/**
 * Creates an own data property. A plain assignment would run the
 * `Object.prototype.__proto__` setter and change the prototype, so even for
 * ordinary names we define the property explicitly.
 */
function setOwn(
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

function isMissing(value: unknown): boolean {
  // Strict comparisons only: `0` and `false` are values, not missing data.
  return value === undefined || value === null || value === "";
}

function matchesPattern(pattern: string, value: string): boolean {
  try {
    return new RegExp(pattern).test(value);
  } catch {
    // `validate` never throws; an unusable pattern simply cannot match.
    return false;
  }
}

/**
 * Runs one value through the four steps and returns its converted output, or
 * `undefined` when the value failed. Every problem is appended to `errors`.
 *
 * `arrayItem` marks an array element, which is always required even when its
 * schema does not say so.
 */
function run(
  schema: Schema,
  raw: unknown,
  path: string,
  errors: FieldError[],
  arrayItem: boolean,
): unknown {
  // Step 1 — trim every string, except for a string schema asking not to.
  let value: unknown = raw;
  if (typeof value === "string" && !(schema.type === "string" &&
      schema.trim === false)) {
    value = value.trim();
  }

  // Step 2 — missing values: default, then `required`, then nothing.
  if (isMissing(value)) {
    if (schema.default !== undefined) {
      return schema.default; // Exactly as given: no trim, no convert, no check.
    }
    if (arrayItem || schema.required === true) {
      report(errors, path, "required");
    }
    return undefined;
  }

  // Steps 3 and 4 — convert, then check this type's limits.
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") {
        report(errors, path, "type");
        return undefined;
      }
      const text = value;
      if (schema.minLength !== undefined && text.length < schema.minLength) {
        report(errors, path, "too_short");
        return undefined;
      }
      if (schema.maxLength !== undefined && text.length > schema.maxLength) {
        report(errors, path, "too_long");
        return undefined;
      }
      if (schema.pattern !== undefined && !matchesPattern(schema.pattern, text)) {
        report(errors, path, "pattern");
        return undefined;
      }
      return text;
    }

    case "number":
    case "integer": {
      const whole = schema.type === "integer";
      if (typeof value === "number") {
        const bad = !Number.isFinite(value) ||
          (whole && !Number.isInteger(value));
        if (bad) {
          report(errors, path, "type");
          return undefined;
        }
      } else if (
        typeof value !== "string" ||
        !(whole ? INTEGER_TEXT : NUMBER_TEXT).test(value)
      ) {
        report(errors, path, "type");
        return undefined;
      }
      const num = Number(value);
      if (schema.min !== undefined && num < schema.min) {
        report(errors, path, "too_small");
        return undefined;
      }
      if (schema.max !== undefined && num > schema.max) {
        report(errors, path, "too_large");
        return undefined;
      }
      return num;
    }

    case "boolean": {
      if (typeof value === "boolean") return value;
      if (typeof value === "string") {
        const word = value.toLowerCase();
        if (TRUTHY_WORDS.has(word)) return true;
        if (FALSY_WORDS.has(word)) return false;
      }
      report(errors, path, "type");
      return undefined;
    }

    case "enum": {
      if (typeof value !== "string") {
        report(errors, path, "type");
        return undefined;
      }
      if (!schema.values.includes(value)) {
        report(errors, path, "enum");
        return undefined;
      }
      return value;
    }

    case "array": {
      if (!Array.isArray(value)) {
        report(errors, path, "type");
        return undefined;
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        report(errors, path, "too_few");
      }
      if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        report(errors, path, "too_many");
      }
      // Items are visited whether or not a length check failed.
      const items: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        items.push(run(schema.items, value[i], itemPath(path, i), errors, true));
      }
      return items;
    }

    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        report(errors, path, "type");
        return undefined;
      }
      const source = value as Record<string, unknown>;
      const fields = schema.fields;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(fields)) {
        const field = run(
          fields[key],
          Object.hasOwn(source, key) ? source[key] : undefined,
          fieldPath(path, key),
          errors,
          false,
        );
        if (field !== undefined) setOwn(out, key, field);
      }
      if (schema.unknownKeys === "error") {
        for (const key of Object.keys(source)) {
          if (!Object.hasOwn(fields, key)) {
            report(errors, fieldPath(path, key), "unknown_key");
          }
        }
      }
      return out;
    }

    default: {
      // Unreachable for well-formed schemas.
      report(errors, path, "type");
      return undefined;
    }
  }
}

/**
 * Checks `input` against `schema`, returning the converted value or every
 * error found. `input` is never modified and no error ever escapes as a
 * thrown exception.
 */
export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const value = run(schema, input, "", errors, false);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value };
}
