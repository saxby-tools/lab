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

// ─── path helpers ────────────────────────────────────────────────────

function fieldPath(parent: string, key: string): string {
  return parent === "" ? key : parent + "." + key;
}

function itemPath(parent: string, index: number): string {
  return parent + "[" + index + "]";
}

// ─── core validation ─────────────────────────────────────────────────

interface VResult {
  value: unknown;
  errors: FieldError[];
}

const NUMBER_RE = /^-?\d+(\.\d+)?$/;
const INTEGER_RE = /^-?\d+$/;

function validateValue(
  schema: Schema,
  input: unknown,
  path: string,
  forceRequired: boolean,
): VResult {
  const errors: FieldError[] = [];

  // ── Step 1: Trim ──
  let value: unknown = input;
  if (typeof value === "string") {
    if (!(schema.type === "string" && schema.trim === false)) {
      value = value.trim();
    }
  }

  // ── Step 2: Missing ──
  if (value === undefined || value === null || value === "") {
    if (schema.default !== undefined) {
      return { value: schema.default, errors: [] };
    }
    if (schema.required === true || forceRequired) {
      errors.push({ path, code: "required" });
      return { value: undefined, errors };
    }
    return { value: undefined, errors: [] };
  }

  // ── Step 3 + 4: Convert & Check ──
  switch (schema.type) {
    case "string": {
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

    case "number": {
      let num: number;
      let ok = false;
      if (typeof value === "number") {
        if (Number.isFinite(value)) {
          num = value;
          ok = true;
        }
      } else if (typeof value === "string" && NUMBER_RE.test(value)) {
        num = Number(value);
        ok = true;
      }
      if (!ok) {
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

    case "integer": {
      let int: number;
      let ok = false;
      if (typeof value === "number") {
        if (Number.isInteger(value)) {
          int = value;
          ok = true;
        }
      } else if (typeof value === "string" && INTEGER_RE.test(value)) {
        int = Number(value);
        ok = true;
      }
      if (!ok) {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      if (schema.min !== undefined && int < schema.min) {
        errors.push({ path, code: "too_small" });
        return { value: int, errors };
      }
      if (schema.max !== undefined && int > schema.max) {
        errors.push({ path, code: "too_large" });
        return { value: int, errors };
      }
      return { value: int, errors };
    }

    case "boolean": {
      let bool: boolean;
      let ok = false;
      if (typeof value === "boolean") {
        bool = value;
        ok = true;
      } else if (typeof value === "string") {
        const lower = value.toLowerCase();
        if (lower === "true" || lower === "1" || lower === "yes" || lower === "on") {
          bool = true;
          ok = true;
        } else if (
          lower === "false" || lower === "0" || lower === "no" || lower === "off"
        ) {
          bool = false;
          ok = true;
        }
      }
      if (!ok) {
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
        return { value, errors };
      }
      return { value, errors };
    }

    case "array": {
      if (!Array.isArray(value)) {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      // At most one own length error
      if (schema.minItems !== undefined && value.length < schema.minItems) {
        errors.push({ path, code: "too_few" });
      } else if (schema.maxItems !== undefined && value.length > schema.maxItems) {
        errors.push({ path, code: "too_many" });
      }
      // Validate every item regardless of length checks
      const items = value as unknown[];
      const output: unknown[] = new Array(items.length);
      for (let i = 0; i < items.length; i++) {
        const res = validateValue(schema.items, items[i], itemPath(path, i), true);
        output[i] = res.value;
        for (let j = 0; j < res.errors.length; j++) {
          errors.push(res.errors[j]);
        }
      }
      return { value: output, errors };
    }

    case "object": {
      if (value === null || Array.isArray(value) || typeof value !== "object") {
        errors.push({ path, code: "type" });
        return { value: undefined, errors };
      }
      const inputObj = value as Record<string, unknown>;
      const output: Record<string, unknown> = Object.create(Object.prototype);

      // Validate declared fields in key order
      const fieldNames = Object.keys(schema.fields);
      for (let i = 0; i < fieldNames.length; i++) {
        const key = fieldNames[i];
        const fSchema = schema.fields[key];
        const hasOwn = Object.prototype.hasOwnProperty.call(inputObj, key);
        const fInput = hasOwn ? (inputObj as Record<string, unknown>)[key] : undefined;
        const fPath = fieldPath(path, key);

        const res = validateValue(fSchema, fInput, fPath, false);
        for (let j = 0; j < res.errors.length; j++) {
          errors.push(res.errors[j]);
        }
        if (res.value !== undefined) {
          Object.defineProperty(output, key, {
            value: res.value,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }

      // Unknown-key errors (after all field errors)
      if (schema.unknownKeys === "error") {
        const known = new Set(Object.keys(schema.fields));
        const inputKeys = Object.keys(inputObj);
        for (let i = 0; i < inputKeys.length; i++) {
          const key = inputKeys[i];
          if (!known.has(key)) {
            errors.push({ path: fieldPath(path, key), code: "unknown_key" });
          }
        }
      }

      return { value: output, errors };
    }
  }

  // Unreachable: every Schema type is handled above.
  return { value: undefined, errors };
}

// ─── public entry point ──────────────────────────────────────────────

export function validate(schema: Schema, input: unknown): Result {
  const { value, errors } = validateValue(schema, input, "", false);
  if (errors.length === 0) {
    return { ok: true, value };
  }
  return { ok: false, errors };
}
