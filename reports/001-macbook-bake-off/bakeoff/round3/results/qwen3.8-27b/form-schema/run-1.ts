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

const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const INTEGER_RE = /^-?\d+$/;

export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const value = process(schema, input, "", errors, false);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value };
}

function process(
  schema: Schema,
  input: unknown,
  path: string,
  errors: FieldError[],
  forceRequired: boolean,
): unknown {
  // Step 1: Trim
  let value = input;
  if (typeof value === "string") {
    if (schema.type === "string" && schema.trim === false) {
      // keep untrimmed
    } else {
      value = value.trim();
    }
  }

  // Step 2: Missing
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      return schema.default;
    }
    if (forceRequired || schema.required) {
      errors.push({ path, code: "required" });
      return undefined;
    }
    return undefined;
  }

  // Step 3 & 4: Convert and Check
  switch (schema.type) {
    case "string":
      return processString(schema, value, path, errors);
    case "number":
      return processNumber(schema, value, path, errors);
    case "integer":
      return processInteger(schema, value, path, errors);
    case "boolean":
      return processBoolean(value, path, errors);
    case "enum":
      return processEnum(schema, value, path, errors);
    case "array":
      return processArray(schema, value, path, errors);
    case "object":
      return processObject(schema, value, path, errors);
  }

  return undefined;
}

function processString(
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
    return value;
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push({ path, code: "too_long" });
    return value;
  }
  if (schema.pattern !== undefined) {
    if (!new RegExp(schema.pattern).test(value)) {
      errors.push({ path, code: "pattern" });
      return value;
    }
  }
  return value;
}

function processNumber(
  schema: NumberSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  let num: number;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      errors.push({ path, code: "type" });
      return undefined;
    }
    num = value;
  } else if (typeof value === "string") {
    if (!NUMBER_RE.test(value)) {
      errors.push({ path, code: "type" });
      return undefined;
    }
    num = Number(value);
  } else {
    errors.push({ path, code: "type" });
    return undefined;
  }
  if (schema.min !== undefined && num < schema.min) {
    errors.push({ path, code: "too_small" });
    return num;
  }
  if (schema.max !== undefined && num > schema.max) {
    errors.push({ path, code: "too_large" });
    return num;
  }
  return num;
}

function processInteger(
  schema: IntegerSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  let num: number;
  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      errors.push({ path, code: "type" });
      return undefined;
    }
    num = value;
  } else if (typeof value === "string") {
    if (!INTEGER_RE.test(value)) {
      errors.push({ path, code: "type" });
      return undefined;
    }
    num = Number(value);
  } else {
    errors.push({ path, code: "type" });
    return undefined;
  }
  if (schema.min !== undefined && num < schema.min) {
    errors.push({ path, code: "too_small" });
    return num;
  }
  if (schema.max !== undefined && num > schema.max) {
    errors.push({ path, code: "too_large" });
    return num;
  }
  return num;
}

function processBoolean(
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (typeof value === "boolean") {
    return value;
  }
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

function processEnum(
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
    return value;
  }
  return value;
}

function processArray(
  schema: ArraySchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (!Array.isArray(value)) {
    errors.push({ path, code: "type" });
    return undefined;
  }

  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  }
  if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }

  const result: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const itemPath = path + `[${i}]`;
    result.push(process(schema.items, value[i], itemPath, errors, true));
  }

  return result;
}

function processObject(
  schema: ObjectSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    errors.push({ path, code: "type" });
    return undefined;
  }

  const input = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};

  // Fields in schema.fields key order
  const fieldKeys = Object.keys(schema.fields);
  for (const key of fieldKeys) {
    const fieldSchema = schema.fields[key];
    const desc = Object.getOwnPropertyDescriptor(input, key);
    const fieldValue: unknown = desc !== undefined ? desc.value : undefined;
    const childPath = path === "" ? key : `${path}.${key}`;
    const result = process(fieldSchema, fieldValue, childPath, errors, false);
    if (result !== undefined) {
      Object.defineProperty(out, key, {
        value: result,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  // Unknown-key errors after all field errors
  if (schema.unknownKeys === "error") {
    const inputKeys = Object.keys(input);
    for (const key of inputKeys) {
      if (!Object.prototype.hasOwnProperty.call(schema.fields, key)) {
        const childPath = path === "" ? key : `${path}.${key}`;
        errors.push({ path: childPath, code: "unknown_key" });
      }
    }
  }

  return out;
}
