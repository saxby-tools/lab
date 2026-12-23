```ts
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

function fail(message: string, index: number): never {
  throw new PatchError(message, index);
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isRecord(value: Json): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepClone(value: Json): Json {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    const result: Json[] = [];
    for (const item of value) {
      result.push(deepClone(item));
    }
    return result;
  }
  const result: { [key: string]: Json } = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(result, key, {
      value: deepClone(value[key]),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const aRecord = a as { [key: string]: Json };
    const bRecord = b as { [key: string]: Json };
    const aKeys = Object.keys(aRecord);
    const bKeys = Object.keys(bRecord);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!hasOwn(bRecord, key)) return false;
      if (!deepEqual(aRecord[key], bRecord[key])) return false;
    }
    return true;
  }
  return false;
}

function parseIndex(token: string): number | null {
  if (token === "0") return 0;
  if (/^[1-9][0-9]*$/.test(token)) return Number(token);
  return null;
}

function parsePointer(pointer: unknown, index: number): string[] {
  if (typeof pointer !== "string") {
    fail("Pointer must be a string", index);
  }
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    fail("Pointer must start with /", index);
  }
  const rawTokens = pointer.slice(1).split("/");
  const tokens: string[] = [];
  for (const raw of rawTokens) {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "~") {
        const next = raw[i + 1];
        if (next !== "0" && next !== "1") {
          fail("Invalid ~ escape in pointer", index);
        }
      }
    }
    const decoded = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (
      decoded === "__proto__" ||
      decoded === "constructor" ||
      decoded === "prototype"
    ) {
      fail("Forbidden token in pointer", index);
    }
    tokens.push(decoded);
  }
  return tokens;
}

function resolveExisting(
  root: Json,
  tokens: readonly string[],
  index: number,
): Json {
  let current: Json = root;
  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (token === "-") {
        fail("'-' does not refer to an existing array element", index);
      }
      const idx = parseIndex(token);
      if (idx === null) {
        fail(`Invalid array index: ${token}`, index);
      }
      if (idx >= current.length) {
        fail("Array index out of bounds", index);
      }
      current = current[idx];
    } else if (isRecord(current)) {
      if (!hasOwn(current, token)) {
        fail(`Object key does not exist: ${token}`, index);
      }
      current = current[token];
    } else {
      fail("Cannot traverse into a non-container value", index);
    }
  }
  return current;
}

function getParent(root: Json, tokens: string[], index: number): Json {
  return resolveExisting(root, tokens.slice(0, -1), index);
}

function setOwn(
  record: { [key: string]: Json },
  key: string,
  value: Json,
): void {
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function applyAdd(
  root: Json,
  tokens: string[],
  value: Json,
  index: number,
): Json {
  if (tokens.length === 0) return value;
  const parent = getParent(root, tokens, index);
  const last = tokens[tokens.length - 1] as string;
  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(value);
      return root;
    }
    const idx = parseIndex(last);
    if (idx === null) {
      fail(`Invalid array index: ${last}`, index);
    }
    if (idx > parent.length) {
      fail("Array index out of bounds", index);
    }
    parent.splice(idx, 0, value);
    return root;
  }
  if (isRecord(parent)) {
    setOwn(parent, last, value);
    return root;
  }
  fail("Parent is not an object or array", index);
}

function applyRemove(
  root: Json,
  tokens: string[],
  index: number,
): { root: Json; removed: Json } {
  if (tokens.length === 0) {
    fail("Cannot remove the document root", index);
  }
  const parent = getParent(root, tokens, index);
  const last = tokens[tokens.length - 1] as string;
  if (Array.isArray(parent)) {
    if (last === "-") {
      fail("'-' does not refer to an existing array element", index);
    }
    const idx = parseIndex(last);
    if (idx === null) {
      fail(`Invalid array index: ${last}`, index);
    }
    if (idx >= parent.length) {
      fail("Array index out of bounds", index);
    }
    const removed = parent.splice(idx, 1)[0] as Json;
    return { root, removed };
  }
  if (isRecord(parent)) {
    if (!hasOwn(parent, last)) {
      fail(`Object key does not exist: ${last}`, index);
    }
    const removed = parent[last];
    delete parent[last];
    return { root, removed };
  }
  fail("Parent is not an object or array", index);
}

function applyReplace(
  root: Json,
  tokens: string[],
  value: Json,
  index: number,
): Json {
  if (tokens.length === 0) return value;
  const parent = getParent(root, tokens, index);
  const last = tokens[tokens.length - 1] as string;
  if (Array.isArray(parent)) {
    if (last === "-") {
      fail("'-' does not refer to an existing array element", index);
    }
    const idx = parseIndex(last);
    if (idx === null) {
      fail(`Invalid array index: ${last}`, index);
    }
    if (idx >= parent.length) {
      fail("Array index out of bounds", index);
    }
    parent[idx] = value;
    return root;
  }
  if (isRecord(parent)) {
    if (!hasOwn(parent, last)) {
      fail(`Object key does not exist: ${last}`, index);
    }
    setOwn(parent, last, value);
    return root;
  }
  fail("Parent is not an object or array", index);
}

function tokensEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isStrictPrefix(
  prefix: readonly string[],
  tokens: readonly string[],
): boolean {
  if (prefix.length >= tokens.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== tokens[i]) return false;
  }
  return true;
}

function requireValue(record: Record<string, unknown>, index: number): Json {
  if (!hasOwn(record, "value")) {
    fail("Operation requires a value", index);
  }
  const value = record["value"];
  if (value === undefined) {
    fail("Operation requires a value", index);
  }
  return value as Json;
}

function applyOperation(
  root: Json,
  operation: Operation,
  index: number,
): Json {
  const raw = operation as unknown;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    fail("Operation must be an object", index);
  }
  const record = raw as Record<string, unknown>;

  switch (record["op"]) {
    case "add": {
      const tokens = parsePointer(record["path"], index);
      const value = requireValue(record, index);
      return applyAdd(root, tokens, deepClone(value), index);
    }
    case "remove": {
      const tokens = parsePointer(record["path"], index);
      return applyRemove(root, tokens, index).root;
    }
    case "replace": {
      const tokens = parsePointer(record["path"], index);
      const value = requireValue(record, index);
      return applyReplace(root, tokens, deepClone(value), index);
    }
    case "move": {
      const fromTokens = parsePointer(record["from"], index);
      const pathTokens = parsePointer(record["path"], index);
      if (tokensEqual(fromTokens, pathTokens