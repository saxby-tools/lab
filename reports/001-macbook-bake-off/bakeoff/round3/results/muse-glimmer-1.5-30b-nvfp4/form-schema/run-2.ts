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

const NUMBER_PATTERN = /^-?\d+(?:\.\d+)?$/;
const INTEGER_PATTERN = /^-?\d+$/;

function validateValue(
  schema: Schema,
  input: unknown,
  path: string,
  errors: FieldError[],
  forceRequired: boolean,
): unknown {
  // 1. Trim.
  let value: unknown = input;
  if (
    typeof value === "string" &&
    !(schema.type === "string" && schema.trim === false)
  ) {
    value = value.trim();
  }

  // 2. Missing.
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      return schema.default;
    }
    if (forceRequired || schema.required === true) {
      errors.push({ path, code: "required" });
    }
    return undefined;
  }

  // 3. Convert and 4. Check.
  switch (schema.type) {
    case "string": {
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
      if (
        schema.pattern !== undefined &&
        !new RegExp(schema.pattern).test(value)
      ) {
        errors.push({ path, code: "pattern" });
        return undefined;
      }
      return value;
    }

    case "number": {
      let num: number;
      if (typeof value === "number") {
        if (!Number.isFinite(value)) {
          errors.push({ path, code: "type" });
          return undefined;
        }
        num = value;
      } else if (typeof value === "string") {
        if (!NUMBER_PATTERN.test(value)) {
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
        return undefined;
      }
      if (schema.max !== undefined && num > schema.max) {
        errors.push({ path, code: "too_large" });
        return undefined;
      }
      return num;
    }

    case "integer": {
      let num: number;
      if (typeof value === "number") {
        if (!Number.isInteger(value)) {
          errors.push({ path, code: "type" });
          return undefined;
        }
        num = value;
      } else if (typeof value === "string") {
        if (!INTEGER_PATTERN.test(value)) {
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
        return undefined;
      }
      if (schema.max !== undefined && num > schema.max) {
        errors.push({ path, code: "too_large" });
        return undefined;
      }
      return num;
    }

    case "boolean": {
      if (typeof value === "boolean") {
        return value;
      }
      if (typeof value === "string") {
        const normalized = value.toLowerCase();
        if (
          normalized === "true" ||
          normalized === "1" ||
          normalized === "yes" ||
          normalized === "on"
        ) {
          return true;
        }
        if (
          normalized === "false" ||
          normalized === "0" ||
          normalized === "no" ||
          normalized === "off"
        ) {
          return false;
        }
      }
      errors.push({ path, code: "type" });
      return undefined;
    }

    case "enum": {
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

    case "array": {
      if (!Array.isArray(value)) {
        errors.push({ path, code: "type" });
        return undefined;
      }
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        errors.push({ path, code: "too_few" });
      } else if (
        schema.maxItems !== undefined && value.length > schema.maxItems
      ) {
        errors.push({ path, code: "too_many" });
      }
      const output: unknown[] = [];
      for (let index = 0; index < value.length; index++) {
        output.push(
          validateValue(
            schema.items,
            value[index],
            `${path}[${index}]`,
            errors,
            true,
          ),
        );
      }
      return output;
    }

    case "object": {
      if (
        typeof value !== "object" ||
        value === null ||
        Array.isArray(value)
      ) {
        errors.push({ path, code: "type" });
        return undefined;
      }
      const output: Record<string, unknown> = {};
      for (const key of Object.keys(schema.fields)) {
        const fieldSchema: Schema = schema.fields[key];
        const fieldValue: unknown = Object.prototype.hasOwnProperty.call(
          value,
          key,
        )
          ? (value as Record<string, unknown>)[key]
          : undefined;
        const fieldPath = path === "" ? key : `${path}.${key}`;
        const fieldOutput = validateValue(
          fieldSchema,
          fieldValue,
          fieldPath,
          errors,
          false,
        );
        if (fieldOutput !== undefined) {
          Object.defineProperty(output, key, {
            value: fieldOutput,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      if (schema.unknownKeys === "error") {
        for (const key of Object.keys(value)) {
          if (!Object.prototype.hasOwnProperty.call(schema.fields, key)) {
            errors.push({
              path: path === "" ? key : `${path}.${key}`,
              code: "unknown_key",
            });
          }
        }
      }
      return output;
    }
  }

  return undefined;
}

export function validate(schema: Schema, input: unknown): Result {
  const errors: FieldError[] = [];
  const value = validateValue(schema, input, "", errors, false);
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value };
}
