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
  const { value, errors } = validateNode(schema, input, "", false);
  if (errors.length === 0) {
    return { ok: true, value };
  }
  return { ok: false, errors };
}

function validateNode(
  schema: Schema,
  input: unknown,
  path: string,
  forceRequired: boolean,
): { value: unknown; errors: FieldError[] } {
  const errors: FieldError[] = [];

  // ── Step 1: Trim ──────────────────────────────────────────────
  let value: unknown = input;
  const shouldTrim = !(schema.type === "string" && schema.trim === false);
  if (typeof value === "string" && shouldTrim) {
    value = value.trim();
  }

  // ── Step 2: Missing ───────────────────────────────────────────
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      return { value: schema.default, errors: [] };
    }
    if (forceRequired || schema.required) {
      errors.push({ path, code: "required" });
    }
    return { value: undefined, errors };
  }

  // ── Steps 3 & 4: Convert and Check ────────────────────────────
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        errors.push({ path, code: "too_short" });
      } else if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        errors.push({ path, code: "too_long" });
      } else if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
        errors.push({ path, code: "pattern" });
      }
      return { value, errors };
    }

    case "number": {
      let num: number;
      if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          errors.push({ path, code: "type" });
          return { value: undefined, errors };
        }
        num = value;
      } else if (typeof value === "string" && NUMBER_RE.test(value)) {
        num = Number(value);
      } else {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      if (schema.min !== undefined && num < schema.min) {
        errors.push({ path, code: "too_small" });
      } else if (schema.max !== undefined && num > schema.max) {
        errors.push({ path, code: "too_large" });
      }
      return { value: num, errors };
    }

    case "integer": {
      let num: number;
      if (typeof value === "number") {
        if (!Number.isInteger(value)) {
          errors.push({ path, code: "type" });
          return { value: undefined, errors };
        }
        num = value;
      } else if (typeof value === "string" && INTEGER_RE.test(value)) {
        num = Number(value);
      } else {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      if (schema.min !== undefined && num < schema.min) {
        errors.push({ path, code: "too_small" });
      } else if (schema.max !== undefined && num > schema.max) {
        errors.push({ path, code: "too_large" });
      }
      return { value: num, errors };
    }

    case "boolean": {
      let bool: boolean;
      if (value === true || value === false) {
        bool = value;
      } else if (typeof value === "string") {
        const lower = value.toLowerCase();
        if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") {
          bool = true;
        } else if (lower === "false" || lower === "0" || lower === "no" || lower === "off") {
          bool = false;
        } else {
          errors.push({ path, code: "type" });
          return { value: undefined, errors };
        }
      } else {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      return { value: bool, errors };
    }

    case "enum": {
      if (typeof value !== "string") {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      if (!schema.values.includes(value)) {
        errors.push({ path, code: "enum" });
      }
      return { value, errors };
    }

    case "array": {
      if (!Array.isArray(value)) {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        errors.push({ path, code: "too_few" });
      } else if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        errors.push({ path, code: "too_many" });
      }
      const result: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const itemPath = path + `[${i}]`;
        const item = validateNode(schema.items, value[i], itemPath, true);
        if (item.errors.length > 0) {
          errors.push(...item.errors);
        }
        result.push(item.value);
      }
      return { value: result, errors };
    }

    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }

      const inputObj = value as Record<string, unknown>;
      const output: Record<string, unknown> = Object.create(Object.prototype) as Record<string, unknown>;

      const schemaKeys = Object.keys(schema.fields);

      for (const key of schemaKeys) {
        const fieldSchema = schema.fields[key];
        const hasOwn = Object.prototype.hasOwnProperty.call(inputObj, key);
        const fieldValue: unknown = hasOwn ? inputObj[key] : undefined;
        const fieldPath = path === "" ? key : path + "." + key;
        const fieldResult = validateNode(fieldSchema, fieldValue, fieldPath, false);
        if (fieldResult.errors.length > 0) {
          errors.push(...fieldResult.errors);
        }
        if (fieldResult.value !== undefined) {
          Object.defineProperty(output, key, {
            value: fieldResult.value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }

      const unknownKeysMode = schema.unknownKeys ?? "strip";
      if (unknownKeysMode === "error") {
        const schemaKeySet = new Set(schemaKeys);
        const inputKeys = Object.keys(inputObj);
        for (const key of inputKeys) {
          if (!schemaKeySet.has(key)) {
            const unkPath = path === "" ? key : path + "." + key;
            errors.push({ path: unkPath, code: "unknown_key" });
          }
        }
      }

      return { value: output, errors };
    }

    default: {
      return { value: undefined, errors };
    }
  }
}
