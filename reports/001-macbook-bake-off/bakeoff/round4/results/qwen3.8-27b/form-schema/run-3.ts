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
  const value = processNode(schema, input, "", false, errors);
  if (errors.length === 0) {
    return { ok: true, value };
  }
  return { ok: false, errors };
}

function processNode(
  schema: Schema,
  rawInput: unknown,
  path: string,
  forceRequired: boolean,
  errors: FieldError[],
): unknown {
  // Step 1: Trim
  let value: unknown = rawInput;
  if (typeof value === "string") {
    if (schema.type === "string" && (schema as StringSchema).trim === false) {
      // keep string as-is
    } else {
      value = value.trim();
    }
  }

  // Step 2: Missing
  if (value === undefined || value === null || value === "") {
    const def = (schema as Common).default;
    if (def !== undefined) {
      return def;
    }
    if (forceRequired || (schema as Common).required === true) {
      errors.push({ path, code: "required" });
    }
    return undefined;
  }

  // Step 3 & 4: Convert and check
  switch (schema.type) {
    case "string":
      return checkString(schema, value, path, errors);
    case "number":
      return checkNumber(schema, value, path, errors);
    case "integer":
      return checkInteger(schema, value, path, errors);
    case "boolean":
      return checkBoolean(value, path, errors);
    case "enum":
      return checkEnum(schema, value, path, errors);
    case "array":
      return checkArray(schema, value, path, errors);
    case "object":
      return checkObject(schema, value, path, errors);
  }
}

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
    return value;
  }
  if (schema.maxLength !== undefined && value.length > schema.maxLength) {
    errors.push({ path, code: "too_long" });
    return value;
  }
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
    errors.push({ path, code: "pattern" });
    return value;
  }
  return value;
}

function checkNumber(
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
  } else if (typeof value === "string" && NUMBER_RE.test(value)) {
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

function checkInteger(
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
  } else if (typeof value === "string" && INTEGER_RE.test(value)) {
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

function checkBoolean(
  value: unknown,
  path: string,
  errors: FieldError[],
): unknown {
  if (value === true || value === false) {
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
    return value;
  }
  return value;
}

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
  if (schema.minItems !== undefined && value.length < schema.minItems) {
    errors.push({ path, code: "too_few" });
  }
  if (schema.maxItems !== undefined && value.length > schema.maxItems) {
    errors.push({ path, code: "too_many" });
  }
  const output: unknown[] = [];
  for (let i = 0; i < value.length; i++) {
    const itemPath = path === "" ? `[${i}]` : `${path}[${i}]`;
    output.push(processNode(schema.items, value[i], itemPath, true, errors));
  }
  return output;
}

function checkObject(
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
  const output: Record<string, unknown> = {};

  const fieldKeys = Object.keys(schema.fields);
  for (const key of fieldKeys) {
    const desc = Object.getOwnPropertyDescriptor(input, key);
    const fieldInput = desc !== undefined ? desc.value : undefined;
    const fieldPath = path === "" ? key : `${path}.${key}`;
    const fieldValue = processNode(
      schema.fields[key],
      fieldInput,
      fieldPath,
      false,
      errors,
    );
    if (fieldValue !== undefined) {
      Object.defineProperty(output, key, {
        value: fieldValue,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }

  if (schema.unknownKeys === "error") {
    const fieldKeySet = new Set(fieldKeys);
    for (const key of Object.keys(input)) {
      if (!fieldKeySet.has(key)) {
        const keyPath = path === "" ? key : `${path}.${key}`;
        errors.push({ path: keyPath, code: "unknown_key" });
      }
    }
  }

  return output;
}
