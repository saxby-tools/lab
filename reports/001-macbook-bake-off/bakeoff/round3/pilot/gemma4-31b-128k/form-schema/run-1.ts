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

function walk(schema: Schema, input: unknown, path: string, forceRequired = false): { value: any; errors: FieldError[] } {
  let val = input;

  // 1. Trim
  if (typeof val === "string") {
    const isStringSchemaWithTrimFalse = schema.type === "string" && schema.trim === false;
    if (!isStringSchemaWithTrimFalse) {
      val = val.trim();
    }
  }

  // 2. Missing
  const isMissing = val === undefined || val === null || val === "";
  if (isMissing) {
    if (schema.default !== undefined) {
      return { value: schema.default, errors: [] };
    }
    if (schema.required || forceRequired) {
      return { value: undefined, errors: [{ path, code: "required" }] };
    }
    return { value: undefined, errors: [] };
  }

  // 3. Convert & 4. Check
  switch (schema.type) {
    case "string": {
      if (typeof val !== "string") {
        return { value: undefined, errors: [{ path, code: "type" }] };
      }
      if (schema.minLength !== undefined && val.length < schema.minLength) {
        return { value: val, errors: [{ path, code: "too_short" }] };
      }
      if (schema.maxLength !== undefined && val.length > schema.maxLength) {
        return { value: val, errors: [{ path, code: "too_long" }] };
      }
      if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(val)) {
        return { value: val, errors: [{ path, code: "pattern" }] };
      }
      return { value: val, errors: [] };
    }

    case "number": {
      let converted: number;
      if (typeof val === "number" && Number.isFinite(val)) {
        converted = val;
      } else if (typeof val === "string" && /^-?\d+(\.\d+)?$/.test(val)) {
        converted = Number(val);
      } else {
        return { value: undefined, errors: [{ path, code: "type" }] };
      }

      if (schema.min !== undefined && converted < schema.min) {
        return { value: converted, errors: [{ path, code: "too_small" }] };
      }
      if (schema.max !== undefined && converted > schema.max) {
        return { value: converted, errors: [{ path, code: "too_large" }] };
      }
      return { value: converted, errors: [] };
    }

    case "integer": {
      let converted: number;
      if (typeof val === "number" && Number.isInteger(val)) {
        converted = val;
      } else if (typeof val === "string" && /^-?\d+$/.test(val)) {
        converted = Number(val);
      } else {
        return { value: undefined, errors: [{ path, code: "type" }] };
      }

      if (schema.min !== undefined && converted < schema.min) {
        return { value: converted, errors: [{ path, code: "too_small" }] };
      }
      if (schema.max !== undefined && converted > schema.max) {
        return { value: converted, errors: [{ path, code: "too_large" }] };
      }
      return { value: converted, errors: [] };
    }

    case "boolean": {
      let converted: boolean;
      if (val === true || val === false) {
        converted = val;
      } else if (typeof val === "string") {
        const s = val.toLowerCase();
        if (["true", "1", "yes", "on"].includes(s)) {
          converted = true;
        } else if (["false", "0", "no", "off"].includes(s)) {
          converted = false;
        } else {
          return { value: undefined, errors: [{ path, code: "type" }] };
        }
      } else {
        return { value: undefined, errors: [{ path, code: "type" }] };
      }
      return { value: converted, errors: [] };
    }

    case "enum": {
      if (typeof val !== "string") {
        return { value: undefined, errors: [{ path, code: "type" }] };
      }
      if (!schema.values.includes(val)) {
        return { value: val, errors: [{ path, code: "enum" }] };
      }
      return { value: val, errors: [] };
    }

    case "array": {
      if (!Array.isArray(val)) {
        return { value: undefined, errors: [{ path, code: "type" }] };
      }

      const errors: FieldError[] = [];
      if (schema.minItems !== undefined && val.length < schema.minItems) {
        errors.push({ path, code: "too_few" });
      } else if (schema.maxItems !== undefined && val.length > schema.maxItems) {
        errors.push({ path, code: "too_many" });
      }

      const resultArr: any[] = [];
      for (let i = 0; i < val.length; i++) {
        const { value: itemVal, errors: itemErrors } = walk(schema.items, val[i], `${path}[${i}]`, true);
        resultArr.push(itemVal);
        errors.push(...itemErrors);
      }

      return { value: resultArr, errors };
    }

    case "object": {
      if (typeof val !== "object" || val === null || Array.isArray(val)) {
        return { value: undefined, errors: [{ path, code: "type" }] };
      }

      const resultObj = {};
      const errors: FieldError[] = [];

      // Process defined fields
      const fieldKeys = Object.keys(schema.fields);
      for (const key of fieldKeys) {
        const fieldSchema = schema.fields[key];
        const fieldPath = path ? `${path}.${key}` : key;
        const fieldValue = Object.prototype.hasOwnProperty.call(val, key) ? val[key] : undefined;
        
        const { value: processedVal, errors: fieldErrors } = walk(fieldSchema, fieldValue, fieldPath);
        
        if (processedVal !== undefined) {
          if (key === "__proto__") {
            Object.defineProperty(resultObj, "__proto__", {
              value: processedVal,
              enumerable: true,
              configurable: true,
              writable: true,
            });
          } else {
            resultObj[key] = processedVal;
          }
        }
        errors.push(...fieldErrors);
      }

      // Process unknown keys
      if (schema.unknownKeys === "error") {
        const inputKeys = Object.keys(val);
        for (const key of inputKeys) {
          if (!Object.prototype.hasOwnProperty.call(schema.fields, key)) {
            const unknownPath = path ? `${path}.${key}` : key;
            errors.push({ path: unknownPath, code: "unknown_key" });
          }
        }
      }

      return { value: resultObj, errors };
    }
  }
}

export function validate(schema: Schema, input: unknown): Result {
  const { value, errors } = walk(schema, input, "");
  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, value };
}

