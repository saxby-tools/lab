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

interface ProcessOutput {
  value: unknown;
  errors: FieldError[];
}

const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const INTEGER_RE = /^-?\d+$/;

export function validate(schema: Schema, input: unknown): Result {
  const out = processValue(schema, input, "", false);
  if (out.errors.length > 0) {
    return { ok: false, errors: out.errors };
  }
  return { ok: true, value: out.value };
}

function processValue(
  schema: Schema,
  input: unknown,
  path: string,
  forceRequired: boolean,
): ProcessOutput {
  const errors: FieldError[] = [];

  // Step 1: Trim
  let value: unknown = input;
  if (typeof value === "string") {
    if (schema.type === "string") {
      if (schema.trim !== false) {
        value = value.trim();
      }
    } else {
      value = value.trim();
    }
  }

  // Step 2: Missing
  const isMissing = value === undefined || value === null || value === "";
  if (isMissing) {
    if (schema.default !== undefined) {
      return { value: schema.default, errors };
    }
    if (schema.required === true || forceRequired) {
      errors.push({ path, code: "required" });
    }
    return { value: undefined, errors };
  }

  // Steps 3 & 4: Convert and Check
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
    default: {
      const _exhaustive: never = schema;
      return { value: undefined, errors };
    }
  }
}

function processString(
  schema: StringSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): ProcessOutput {
  if (typeof value !== "string") {
    errors.push({ path, code: "type" });
    return { value: undefined, errors };
  }

  if (schema.minLength !== undefined && value.length < schema.minLength) {
    errors.push({ path, code: "too_short" });
    return { value, errors };
  }

  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push({ path, code: "too_long" });
    return { value, errors };
  }

  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    errors.push({ path, code: "pattern" });
    return { value, errors };
  }

  return { value, errors };
}

function processNumber(
  schema: NumberSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): ProcessOutput {
  let num: number;

  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      errors.push({ path, code: "type" });
      return { value: undefined, errors };
    }
    num = value;
  } else if (typeof value === "string") {
    if (!NUMBER_RE.test(value)) {
      errors.push({ path, code: "type" });
      return { value: undefined, errors };
    }
    num = Number(value);
  } else {
    errors.push({ path, code: "type" });
    return { value: undefined, errors };
  }

  if (schema.min !== undefined && num < schema.min) {
    errors.push({ path, code: "too_small" });
    return { value: num, errors };
  }

  if (schema.max !== undefined && num > schema.max) {
    errors.push({ path, code: "too_large" });
    return { value: num, errors };
  }

  return { value: num, errors };
}

function processInteger(
  schema: IntegerSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): ProcessOutput {
  let num: number;

  if (typeof value === "number") {
    if (!Number.isInteger(value)) {
      errors.push({ path, code: "type" });
      return { value: undefined, errors };
    }
    num = value;
  } else if (typeof value === "string") {
    if (!INTEGER_RE.test(value)) {
      errors.push({ path, code: "type" });
      return { value: undefined, errors };
    }
    num = Number(value);
  } else {
    errors.push({ path, code: "type" });
    return { value: undefined, errors };
  }

  if (schema.min !== undefined && num < schema.min) {
    errors.push({ path, code: "too_small" });
    return { value: num, errors };
  }

  if (schema.max !== undefined && num > schema.max) {
    errors.push({ path, code: "too_large" });
    return { value: num, errors };
  }

  return { value: num, errors };
}

function processBoolean(
  value: unknown,
  path: string,
  errors: FieldError[],
): ProcessOutput {
  if (typeof value === "boolean") {
    return { value, errors };
  }

  if (typeof value === "string") {
    const lower = value.toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") {
      return { value: true, errors };
    }
    if (lower === "false" || lower === "0" || lower === "no" || lower === "off") {
      return { value: false, errors };
    }
  }

  errors.push({ path, code: "type" });
  return { value: undefined, errors };
}

function processEnum(
  schema: EnumSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): ProcessOutput {
  if (typeof value !== "string") {
    errors.push({ path, code: "type" });
    return { value: undefined, errors };
  }

  if (!schema.values.includes(value)) {
    errors.push({ path, code: "enum" });
    return { value: undefined, errors };
  }

  return { value, errors };
}

function processArray(
  schema: ArraySchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): ProcessOutput {
  if (!Array.isArray(value)) {
    errors.push({ path, code: "type" });
    return { value: undefined, errors };
  }

  // Length checks (at most one)
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  } else if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }

  // Validate every item regardless of length check result
  const items: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const itemPath = path + "[" + i + "]";
    const itemResult = processValue(schema.items, value[i], itemPath, true);
    items.push(itemResult.value);
    errors.push(...itemResult.errors);
  }

  return { value: items, errors };
}

function processObject(
  schema: ObjectSchema,
  value: unknown,
  path: string,
  errors: FieldError[],
): ProcessOutput {
  if (value === null || Array.isArray(value) || typeof value !== "object") {
    errors.push({ path, code: "type" });
    return { value: undefined, errors };
  }

  const inputObj = value as object;
  const output: Record<string, unknown> = Object.create(Object.prototype);

  // Process fields in schema.fields key order
  const fieldNames = Object.keys(schema.fields);
  for (const key of fieldNames) {
    const fieldSchema = schema.fields[key];
    const childPath = path === "" ? key : path + "." + key;
    const desc = Object.getOwnPropertyDescriptor(inputObj, key);
    const fieldValue: unknown = desc === undefined ? undefined : desc.value;

    const fieldResult = processValue(fieldSchema, fieldValue, childPath, false);
    errors.push(...fieldResult.errors);

    if (fieldResult.value !== undefined) {
      Object.defineProperty(output, key, {
        value: fieldResult.value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  // Unknown keys
  const unknownKeysMode = schema.unknownKeys === "error" ? "error" : "strip";
  if (unknownKeysMode === "error") {
    const inputKeys = Object.keys(inputObj);
    const fieldSet = new Set(fieldNames);
    for (const key of inputKeys) {
      if (!fieldSet.has(key)) {
        const childPath = path === "" ? key : path + "." + key;
        errors.push({ path: childPath, code: "unknown_key" });
      }
    }
  }

  return { value: output, errors };
}
