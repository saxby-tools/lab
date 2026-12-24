export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

export type Operation =
  | { op: "add"; path: string; value: Json }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: Json }
  | { op: "move"; from: string; path: string }
  | { op: "copy"; from: string; path: string }
  | { op: "test"; path: string; value: Json };

export class PatchError extends Error {
  index: number;

  constructor(message: string, index: number) {
    super(message);
    this.name = "PatchError";
    this.index = index;
    Object.setPrototypeOf(this, PatchError.prototype);
  }
}

const FORBIDDEN_TOKENS = new Set<string>([
  "__proto__",
  "constructor",
  "prototype",
]);

const ARRAY_INDEX_PATTERN = /^(0|[1-9][0-9]*)$/;

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isObjectValue(value: Json): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isJsonValue(value: unknown): value is Json {
  if (value === null) return true;
  switch (typeof value) {
    case "boolean":
    case "number":
    case "string":
      return true;
    case "object": {
      if (Array.isArray(value)) {
        return value.every((item) => isJsonValue(item));
      }
      return Object.keys(value as object).every((key) =>
        isJsonValue((value as Record<string, unknown>)[key])
      );
    }
    default:
      return false;
  }
}

function deepClone(value: Json): Json {
  if (Array.isArray(value)) {
    const result: Json[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      result[i] = deepClone(value[i]);
    }
    return result;
  }
  if (isObjectValue(value)) {
    const result: { [key: string]: Json } = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(result, key, {
        value: deepClone(value[key]),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return result;
  }
  return value;
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (
    typeof a === "number" && typeof b === "number" &&
    Number.isNaN(a) && Number.isNaN(b)
  ) {
    return true;
  }
  if (a === null || b === null) return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }

  if (isObjectValue(a) && isObjectValue(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!hasOwn(b, key)) return false;
      if (!deepEqual(a[key], b[key])) return false;
    }
    return true;
  }

  return false;
}

function parsePointer(pointer: string, index: number): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    throw new PatchError(`Invalid pointer: ${pointer}`, index);
  }
  const rawTokens = pointer.slice(1).split("/");
  const tokens: string[] = [];
  for (const raw of rawTokens) {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "~") {
        const next = raw[i + 1];
        if (next !== "0" && next !== "1") {
          throw new PatchError(`Invalid pointer escape in: ${pointer}`, index);
        }
      }
    }
    const decoded = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (FORBIDDEN_TOKENS.has(decoded)) {
      throw new PatchError(`Forbidden token in pointer: ${decoded}`, index);
    }
    tokens.push(decoded);
  }
  return tokens;
}

function isArrayIndexToken(token: string): boolean {
  return ARRAY_INDEX_PATTERN.test(token);
}

function getValue(
  root: Json,
  tokens: readonly string[],
  index: number,
): Json {
  let current: Json = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (token === "-") {
        throw new PatchError('"-" is not allowed here', index);
      }
      if (!isArrayIndexToken(token)) {
        throw new PatchError(`Invalid array index: ${token}`, index);
      }
      const idx = Number(token);
      if (idx >= current.length) {
        throw new PatchError(`Array index out of bounds: ${token}`, index);
      }
      current = current[idx];
    } else if (isObjectValue(current)) {
      if (!hasOwn(current, token)) {
        throw new PatchError(`Missing key: ${token}`, index);
      }
      current = current[token];
    } else {
      throw new PatchError("Cannot traverse into a non-container value", index);
    }
  }
  return current;
}

function getParent(
  root: Json,
  tokens: readonly string[],
  index: number,
): Json {
  // Callers guarantee tokens.length > 0.
  return getValue(root, tokens.slice(0, -1), index);
}

function doAdd(root: Json, tokens: string[], value: Json, index: number): Json {
  if (tokens.length === 0) {
    return deepClone(value);
  }
  const parent = getParent(root, tokens, index);
  const last = tokens[tokens.length - 1];

  if (Array.isArray(parent)) {
    if (last === "-") {
      const cloned = deepClone(value);
      parent.push(cloned);
      return root;
    }
    if (!isArrayIndexToken(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const idx = Number(last);
    if (idx > parent.length) {
      throw new PatchError(`Array index out of bounds: ${last}`, index);
    }
    const cloned = deepClone(value);
    parent.splice(idx, 0, cloned);
    return root;
  }

  if (isObjectValue(parent)) {
    const cloned = deepClone(value);
    Object.defineProperty(parent, last, {
      value: cloned,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return root;
  }

  throw new PatchError("Parent of add target is not a container", index);
}

function doRemove(root: Json, tokens: string[], index: number): void {
  if (tokens.length === 0) {
    throw new PatchError("Cannot remove the document root", index);
  }
  const parent = getParent(root, tokens, index);
  const last = tokens[tokens.length - 1];

  if (Array.isArray(parent)) {
    if (last === "-") {
      throw new PatchError('"-" is not allowed here', index);
    }
    if (!isArrayIndexToken(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const idx = Number(last);
    if (idx >= parent.length) {
      throw new PatchError(`Array index out of bounds: ${last}`, index);
    }
    parent.splice(idx, 1);
    return;
  }

  if (isObjectValue(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError(`Missing key: ${last}`, index);
    }
    delete parent[last];
    return;
  }

  throw new PatchError("Parent of remove target is not a container", index);
}

function doReplace(
  root: Json,
  tokens: string[],
  value: Json,
  index: number,
): Json {
  if (tokens.length === 0) {
    return deepClone(value);
  }
  const parent = getParent(root, tokens, index);
  const last = tokens[tokens.length - 1];

  if (Array.isArray(parent)) {
    if (last === "-") {
      throw new PatchError('"-" is not allowed here', index);
    }
    if (!isArrayIndexToken(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const idx = Number(last);
    if (idx >= parent.length) {
      throw new PatchError(`Array index out of bounds: ${last}`, index);
    }
    parent[idx] = deepClone(value);
    return root;
  }

  if (isObjectValue(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError(`Missing key: ${last}`, index);
    }
    Object.defineProperty(parent, last, {
      value: deepClone(value),
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return root;
  }

  throw new PatchError("Parent of replace target is not a container", index);
}

function tokensEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isTokenPrefix(
  prefix: readonly string[],
  tokens: readonly string[],
): boolean {
  if (prefix.length > tokens.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== tokens[i]) return false;
  }
  return true;
}

function requireStringField(
  record: Record<string, unknown>,
  field: string,
  index: number,
): string {
  const value = record[field];
  if (typeof value !== "string") {
    throw new PatchError(`Missing or invalid "${field}"`, index);
  }
  return value;
}

function requireValueField(
  record: Record<string, unknown>,
  index: number,
): Json {
  if (!hasOwn(record, "value")) {
    throw new PatchError('Missing "value"', index);
  }
  const value = record["value"];
  if (!isJsonValue(value)) {
    throw new PatchError('Invalid "value"', index);
  }
  return value;
}

export function applyPatch(doc: Json, ops: Operation[]): Json {
  if (!Array.isArray(ops)) {
    throw new PatchError("ops must be an array", 0);
  }

  let current: Json = deepClone(doc);

  for (let i = 0; i < ops.length; i++) {
    const raw: unknown = ops[i];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new PatchError("Invalid operation", i);
    }
    const record = raw as Record<string, unknown>;
    const opName = record["op"];

    switch (opName) {
      case "add": {
        const path = requireStringField(record, "path", i);
        const value = requireValueField(record, i);
        const tokens = parsePointer(path, i);
        current = doAdd(current, tokens, value, i);
        break;
      }
      case "remove": {
        const path = requireStringField(record, "path", i);
        const tokens = parsePointer(path, i);
        doRemove(current, tokens, i);
        break;
      }
      case "replace": {
        const path = requireStringField(record, "path", i);
        const value = requireValueField(record, i);
        const tokens = parsePointer(path, i);
        current = doReplace(current, tokens, value, i);
        break;
      }
      case "move": {
        const from = requireStringField(record, "from", i);
        const path = requireStringField(record, "path", i);
        const fromTokens = parsePointer(from, i);
        const pathTokens = parsePointer(path, i);

        if (tokensEqual(fromTokens, pathTokens)) {
          getValue(current, fromTokens, i);
          break;
        }
        if (isTokenPrefix(fromTokens, pathTokens)) {
          throw new PatchError("Cannot move a value into its own child", i);
        }
        const movingValue = getValue(current, fromTokens, i);
        doRemove(current, fromTokens, i);
        current = doAdd(current, pathTokens, movingValue, i);
        break;
      }
      case "copy": {
        const from = requireStringField(record, "from", i);
        const path = requireStringField(record, "path", i);
        const fromTokens = parsePointer(from, i);
        const pathTokens = parsePointer(path, i);
        const sourceValue = getValue(current, fromTokens, i);
        current = doAdd(current, pathTokens, sourceValue, i);
        break;
      }
      case "test": {
        const path = requireStringField(record, "path", i);
        const value = requireValueField(record, i);
        const tokens = parsePointer(path, i);
        const actual = getValue(current, tokens, i);
        if (!deepEqual(actual, value)) {
          throw new PatchError("Test operation failed", i);
        }
        break;
      }
      default:
        throw new PatchError(`Unknown operation: ${String(opName)}`, i);
    }
  }

  return current;
}
