export type Schema =
  | StringSchema
  | NumberSchema
  | IntegerSchema
  | BooleanSchema
  | EnumSchema
  | ArraySchema
  | ObjectSchema;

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

export interface FieldError {
  path: string;
  code: string;
}

export type Result =
  | { ok: true; value: unknown }
  | { ok: false; errors: FieldError[] };

const NUMBER_PATTERN = /^-?\d+(?:\.\d+)?$/;
const INTEGER_PATTERN = /^-?\d+$/;

type InternalResult = {
  value: unknown;
  hasError: boolean;
};

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function validateValue(
  schema: Schema,
  input: unknown,
  path: string,
  errors: FieldError[],
  forceRequired: boolean,
): InternalResult {
  let value: unknown = input;

  // 1. Trim.
  if (
    typeof value === "string" &&
    !(schema.type === "string" && schema.trim === false)
  ) {
    value = value.trim();
  }

  // 2. Missing.
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      return { value: schema.default, hasError: false };
    }
    if (forceRequired || schema.required === true) {
      errors.push({ path, code: "required" });
      return { value: undefined, hasError: true };
    }
    return { value: undefined, hasError: false };
  }

  // 3. Convert, and 4. Check.
  switch (schema.type) {
    case "string": {
      if (typeof value !== "string") {
        errors.push({ path, code: "type" });
        return { value: undefined, hasError: true };
      }
      if (schema.minLength !== undefined && value.length < schema.minLength) {
        errors.push({ path, code: "too_short" });
        return { value: undefined, hasError: true };
      }
      if (schema.maxLength !== undefined && value.length > schema.maxLength) {
        errors.push({ path, code: "too_long" });
        return { value: undefined, hasError: true };
      }
      if (
        schema.pattern !== undefined &&
        !new RegExp(schema.pattern).test(value)
      ) {
        errors.push({ path, code: "pattern" });
        return { value: undefined, hasError: true };
      }
      return { value, hasError: false };
    }

    case "number": {
      let num: number;
      if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          errors.push({ path, code: "type" });
          return { value: undefined, hasError: true };
        }
        num = value;
      } else if (typeof value === "string") {
        if (!NUMBER_PATTERN.test(value)) {
          errors.push({ path, code: "type" });
          return { value: undefined, hasError: true };
        }
        num = Number(value);
      } else {
        errors.push({ path, code: "type" });
        return { value: undefined, hasError: true };
      }
      if (schema.min !== undefined && num < schema.min) {
        errors.push({ path, code: "too_small" });
        return { value: undefined, hasError: true };
      }
      if (schema.max !== undefined && num > schema.max) {
        errors.push({ path, code: "too_large" });
        return { value: undefined, hasError: true };
      }
      return { value: num, hasError: false };
    }

    case "integer": {
      let num: number;
      if (typeof value === "number") {
        if (!Number.isInteger(value)) {
          errors.push({ path, code: "type" });
          return { value: undefined, hasError: true };
        }
        num = value;
      } else if (typeof value === "string") {
        if (!INTEGER_PATTERN.test(value)) {
          errors.push({ path, code: "type" });
          return { value: undefined, hasError: true };
        }
        num = Number(value);
      } else {
        errors.push({ path, code: "type" });
        return { value: undefined, hasError: true };
      }
      if (schema.min !== undefined && num < schema.min) {
        errors.push({ path, code: "too_small" });
        return { value: undefined, hasError: true };
      }
      if (schema.max !== undefined && num > schema.max) {
        errors.push({ path, code: "too_large" });
        return { value: undefined, hasError: true };
      }
      return { value: num, hasError: false };
    }

    case "boolean": {
      if (typeof value === "boolean") {
        return { value, hasError: false };
      }
      if (typeof value === "string") {
        const lowered = value.toLowerCase();
        if (
          lowered === "true" ||
          lowered === "1" ||
          lowered === "yes" ||
          lowered === "on"
        ) {
          return { value: true, hasError: false };
        }
        if (
          lowered === "false" ||
          lowered === "0" ||
          lowered === "no" ||
          lowered === "off"
        ) {
          return { value: false, hasError: false };
        }
      }
      errors.push({ path, code: "type" });
      return { value: undefined, hasError: true };
    }

    case "enum": {
      if (typeof value !== "string") {
        errors.push({ path, code: "type" });
        return { value: undefined, hasError: true };
      }
      if (!schema.values.includes(value)) {
        errors.push({ path, code: "enum" });
        return { value: undefined, hasError: true };
      }
      return { value, hasError: false };
    }

    case "array": {
      if (!Array.isArray(value)) {
        errors.push({ path, code: "type" });
        return { value: undefined, hasError: true };
      }

      let hasError = false;
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        errors.push({ path, code: "too_few" });
        hasError = true;
      } else if (
        schema.maxItems !== undefined &&
        value.length > schema.maxItems
      ) {
        errors.push({ path, code: "too_many" });
        hasError = true;
      }

      const output: unknown[] = [];
      for (let i = 0; i < value.length; i++) {
        const itemResult = validateValue(
          schema.items,
          value[i],
          `${path}[${i}]`,
          errors,
          true,
        );
        if (itemResult.hasError) {
          hasError = true;
        }
        output.push(itemResult.value);
      }
      return { value: output, hasError };
    }

    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        errors.push({ path, code: "type" });
        return { value: undefined, hasError: true };
      }

      const output: Record<string, unknown> = {};
      let hasError = false;

      for (const key of Object.keys(schema.fields)) {
        const fieldSchema = schema.fields[key];
        const fieldValue = hasOwn(value, key)
          ? (value as Record<string, unknown>)[key]
          : undefined;
        const fieldPath = path === "" ? key : `${path}.${key}`;
        const fieldResult = validateValue(
          fieldSchema,
          fieldValue,
          fieldPath,
          errors,
          false,
        );
        if (fieldResult.hasError) {
          hasError = true;
        }
        if (fieldResult.value !== undefined) {
          Object.defineProperty(output, key, {
            value: fieldResult.value,
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
      }

      if (schema.unknownKeys === "error") {
        for (const key of Object.keys(value)) {
          if (!hasOwn(schema.fields, key)) {
            errors.push({
              path: path === "" ? key : `${path}.${key}`,
              code: "unknown_key",
            });
            hasError = true;
          }
        }
      }

      return { value: output, hasError };
    }

    default: {
      errors.push({ path, code: "type" });
      return { value: undefined, hasError: true };
    }
  }
}

export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  try {
    const result = validateValue(schema, input, "", errors, false);
    if (errors.length > 0) {
      return { ok: false, errors };
    }
    return { ok: true, value: result.value };
  } catch {
    return { ok: false, errors: [{ path: "", code: "type" }] };
  }
}
