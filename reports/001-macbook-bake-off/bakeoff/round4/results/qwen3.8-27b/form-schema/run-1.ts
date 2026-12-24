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

export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const value = processValue(schema, input, "", errors, false);
  if (errors.length === 0) {
    return { ok: true, value };
  }
  return { ok: false, errors };
}

// ---------------------------------------------------------------------------
// Core recursive walker
// ---------------------------------------------------------------------------

function processValue(
  schema: Schema,
  input: unknown,
  path: string,
  errors: FieldError[],
  forceRequired: boolean,
): unknown {
  // ── Step 1: Trim ──────────────────────────────────────────────────────────
  let value: unknown = input;
  if (typeof value === "string") {
    if (!(schema.type === "string" && (schema as StringSchema).trim === false)) {
      value = (value as string).trim();
    }
  }

  // ── Step 2: Missing ───────────────────────────────────────────────────────
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      return schema.default;
    }
    if (forceRequired || schema.required) {
      errors.push({ path, code: "required" });
    }
    return undefined;
  }

  // ── Steps 3 & 4: Convert + Check ──────────────────────────────────────────
  switch (schema.type) {
    case "string":
      return checkString(schema as StringSchema, value, path, errors);
    case "number":
      return checkNumber(schema as NumberSchema, value, path, errors);
    case "integer":
      return checkInteger(schema as IntegerSchema, value, path, errors);
    case "boolean":
      return checkBoolean(value, path, errors);
    case "enum":
      return checkEnum(schema as EnumSchema, value, path, errors);
    case "array":
      return checkArray(schema as ArraySchema, value, path, errors);
    case "object":
      return checkObject(schema as ObjectSchema, value, path, errors);
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Scalar validators
// ---------------------------------------------------------------------------

function checkString(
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

const NUM_RE = /^-?\d+(\.\d+)?$/;
const INT_RE = /^-?\d+$/;

function checkNumber(
  schema: NumberSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  let num: number | undefined;

  if (typeof value === "number") {
    if (Number.isFinite(value)) num = value;
  } else if (typeof value === "string") {
    if (NUM_RE.test(value)) num = Number(value);
  }

  if (num === undefined) {
    errors.push({ path, code: "type" });
    return undefined;
  }

  if (schema.min !== undefined && num < schema.min) {
    errors.push({ path, code: "too_small" });
    return undefined;
  }
  if (schema.max !== undefined && num > schema.max) {
    errors.push({ path, code: "too_large" });
    return undefined;
  }
  return num;
}

function checkInteger(
  schema: IntegerSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  let num: number | undefined;

  if (typeof value === "number") {
    if (Number.isFinite(value) && Number.isInteger(value)) num = value;
  } else if (typeof value === "string") {
    if (INT_RE.test(value)) num = Number(value);
  }

  if (num === undefined) {
    errors.push({ path, code: "type" });
    return undefined;
  }

  if (schema.min !== undefined && num < schema.min) {
    errors.push({ path, code: "too_small" });
    return undefined;
  }
  if (schema.max !== undefined && num > schema.max) {
    errors.push({ path, code: "too_large" });
    return undefined;
  }
  return num;
}

function checkBoolean(
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") {
      return true;
    }
    if (lower === "false" || lower === "0" || lower === "no" || lower === "off") {
      return false;
    }
  }
  errors.push({ path, code: "type" });
  return undefined;
}

function checkEnum(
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

// ---------------------------------------------------------------------------
// Composite validators
// ---------------------------------------------------------------------------

function checkArray(
  schema: ArraySchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (!Array.isArray(value)) {
    errors.push({ path, code: "type" });
    return undefined;
  }

  // Length checks – at most one own error for this value
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  } else if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }

  // Validate every item regardless of length-check outcome
  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const itemPath = path + "[" + i + "]";
    result.push(processValue(schema.items, value[i], itemPath, errors, true));
  }
  return result;
}

function checkObject(
  schema: ObjectSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    errors.push({ path, code: "type" });
    return undefined;
  }

  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};

  // Field validation in Object.keys(schema.fields) order
  for (const key of Object.keys(schema.fields)) {
    const fieldSchema = schema.fields[key];
    const desc = Object.getOwnPropertyDescriptor(input, key);
    const fieldValue: unknown = desc !== undefined ? desc.value : undefined;
    const fieldPath = path === "" ? key : path + "." + key;
    const result = processValue(fieldSchema, fieldValue, fieldPath, errors, false);
    if (result !== undefined) {
      Object.defineProperty(output, key, {
        value: result,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  // Unknown-key errors (after all field errors)
  if (schema.unknownKeys === "error") {
    for (const key of Object.keys(input)) {
      if (!Object.prototype.hasOwnProperty.call(schema.fields, key)) {
        const ukPath = path === "" ? key : path + "." + key;
        errors.push({ path: ukPath, code: "unknown_key" });
      }
    }
  }

  return output;
}
