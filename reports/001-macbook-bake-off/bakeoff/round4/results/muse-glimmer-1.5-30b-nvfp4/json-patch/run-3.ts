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

type JsonObject = { [key: string]: Json };

function isRecord(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function deepClone(value: Json): Json {
  if (Array.isArray(value)) {
    const result: Json[] = [];
    for (const item of value) {
      result.push(deepClone(item));
    }
    return result;
  }
  if (isRecord(value)) {
    const result: JsonObject = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(result, key, {
        value: deepClone(value[key]!),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return result;
  }
  return value;
}

function deepEqual(a: Json, b: Json): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i]!, b[i]!)) return false;
    }
    return true;
  }
  if (isRecord(a) || isRecord(b)) {
    if (!isRecord(a) || !isRecord(b)) return false;
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!hasOwn(b, key)) return false;
      if (!deepEqual(a[key]!, b[key]!)) return false;
    }
    return true;
  }
  return a === b;
}

function parsePointer(pointer: unknown, index: number): string[] {
  if (typeof pointer !== "string") {
    throw new PatchError("Pointer must be a string", index);
  }
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    throw new PatchError("Pointer must start with '/'", index);
  }
  const rawTokens = pointer.slice(1).split("/");
  const tokens: string[] = [];
  for (const raw of rawTokens) {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "~") {
        const next = raw[i + 1];
        if (next !== "0" && next !== "1") {
          throw new PatchError("Invalid '~' escape in pointer", index);
        }
      }
    }
    const decoded = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (
      decoded === "__proto__" ||
      decoded === "constructor" ||
      decoded === "prototype"
    ) {
      throw new PatchError("Forbidden pointer token", index);
    }
    tokens.push(decoded);
  }
  return tokens;
}

function parseArrayIndex(token: string): number | null {
  if (token === "0") return 0;
  if (!/^[1-9][0-9]*$/.test(token)) return null;
  if (token.length > 15) return Number.MAX_SAFE_INTEGER;
  return Number(token);
}

function step(current: Json, token: string, index: number): Json {
  if (Array.isArray(current)) {
    if (token === "-") {
      throw new PatchError("'-' is only allowed when adding to an array", index);
    }
    const idx = parseArrayIndex(token);
    if (idx === null || idx >= current.length) {
      throw new PatchError("Array index out of bounds", index);
    }
    return current[idx]!;
  }
  if (isRecord(current)) {
    if (!hasOwn(current, token)) {
      throw new PatchError("Key does not exist", index);
    }
    return current[token]!;
  }
  throw new PatchError("Cannot traverse a non-container value", index);
}

function getNodeAt(root: Json, tokens: string[], index: number): Json {
  let current: Json = root;
  for (const token of tokens) {
    current = step(current, token, index);
  }
  return current;
}

function doAdd(root: Json, tokens: string[], value: Json, index: number): Json {
  if (tokens.length === 0) {
    return deepClone(value);
  }
  const parent = getNodeAt(root, tokens.slice(0, -1), index);
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(deepClone(value));
      return root;
    }
    const idx = parseArrayIndex(last);
    if (idx === null || idx > parent.length) {
      throw new PatchError("Array index out of bounds", index);
    }
    parent.splice(idx, 0, deepClone(value));
    return root;
  }
  if (isRecord(parent)) {
    parent[last] = deepClone(value);
    return root;
  }
  throw new PatchError("Parent is not a container", index);
}

function removeValue(root: Json, tokens: string[], index: number): Json {
  if (tokens.length === 0) {
    throw new PatchError("Cannot remove the document root", index);
  }
  const parent = getNodeAt(root, tokens.slice(0, -1), index);
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    if (last === "-") {
      throw new PatchError("'-' is not a valid array index for removal", index);
    }
    const idx = parseArrayIndex(last);
    if (idx === null || idx >= parent.length) {
      throw new PatchError("Array index out of bounds", index);
    }
    const removed = parent.splice(idx, 1);
    return removed[0]!;
  }
  if (isRecord(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError("Key does not exist", index);
    }
    const removed = parent[last]!;
    delete parent[last];
    return removed;
  }
  throw new PatchError("Parent is not a container", index);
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
  const parent = getNodeAt(root, tokens.slice(0, -1), index);
  const last = tokens[tokens.length - 1]!;
  if (Array.isArray(parent)) {
    if (last === "-") {
      throw new PatchError("'-' is not a valid array index for replacement", index);
    }
    const idx = parseArrayIndex(last);
    if (idx === null || idx >= parent.length) {
      throw new PatchError("Array index out of bounds", index);
    }
    parent[idx] = deepClone(value);
    return root;
  }
  if (isRecord(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError("Key does not exist", index);
    }
    parent[last] = deepClone(value);
    return root;
  }
  throw new PatchError("Parent is not a container", index);
}

function doMove(
  root: Json,
  fromTokens: string[],
  pathTokens: string[],
  index: number,
): Json {
  const same = fromTokens.length === pathTokens.length &&
    fromTokens.every((token, i) => token === pathTokens[i]);
  if (same) {
    getNodeAt(root, fromTokens, index);
    return root;
  }
  const isInside = fromTokens.length < pathTokens.length &&
    fromTokens.every((token, i) => token === pathTokens[i]);
  if (isInside) {
    throw new PatchError("Cannot move a value into its own child", index);
  }
  const removed = removeValue(root, fromTokens, index);
  return doAdd(root, pathTokens, removed, index);
}

function doCopy(
  root: Json,
  fromTokens: string[],
  pathTokens: string[],
  index: number,
): Json {
  const value = getNodeAt(root, fromTokens, index);
  const snapshot = deepClone(value);
  return doAdd(root, pathTokens, snapshot, index);
}

function applyOperation(root: Json, op: Operation, index: number): Json {
  if (op === null || typeof op !== "object" || Array.isArray(op)) {
    throw new PatchError("Operation must be an object", index);
  }
  switch (op.op) {
    case "add": {
      if (!("path" in op) || !("value" in op)) {
        throw new PatchError("Invalid add operation", index);
      }
      if (op.value === undefined) {
        throw new PatchError("Invalid add operation", index);
      }
      const tokens = parsePointer(op.path, index);
      return doAdd(root, tokens, op.value, index);
    }
    case "remove": {
      if (!("path" in op)) {
        throw new PatchError("Invalid remove operation", index);
      }
      const tokens = parsePointer(op.path, index);
      removeValue(root, tokens, index);
      return root;
    }
    case "replace": {
      if (!("path" in op) || !("value" in op)) {
        throw new PatchError("Invalid replace operation", index);
      }
      if (op.value === undefined) {
        throw new PatchError("Invalid replace operation", index);
      }
      const tokens = parsePointer(op.path, index);
      return doReplace(root, tokens, op.value, index);
    }
    case "move": {
      if (!("from" in op) || !("path" in op)) {
        throw new PatchError("Invalid move operation", index);
      }
      const fromTokens = parsePointer(op.from, index);
      const pathTokens = parsePointer(op.path, index);
      return doMove(root, fromTokens, pathTokens, index);
    }
    case "copy": {
      if (!("from" in op) || !("path" in op)) {
        throw new PatchError("Invalid copy operation", index);
      }
      const fromTokens = parsePointer(op.from, index);
      const pathTokens = parsePointer(op.path, index);
      return doCopy(root, fromTokens, pathTokens, index);
    }
    case "test": {
      if (!("path" in op) || !("value" in op)) {
        throw new PatchError("Invalid test operation", index);
      }
      if (op.value === undefined) {
        throw new PatchError("Invalid test operation", index);
      }
      const tokens = parsePointer(op.path, index);
      const actual = getNodeAt(root, tokens, index);
      if (!deepEqual(actual, op.value)) {
        throw new PatchError("Test operation failed", index);
      }
      return root;
    }
    default: {
      throw new PatchError("Unknown operation", index);
    }
  }
}

export function applyPatch(doc: Json, ops: Operation[]): Json {
  if (!Array.isArray(ops)) {
    throw new PatchError("Operations must be an array", 0);
  }
  let result: Json = deepClone(doc);
  for (let i = 0; i < ops.length; i++) {
    try {
      result = applyOperation(result, ops[i]!, i);
    } catch (err) {
      if (err instanceof PatchError) {
        throw err;
      }
      throw new PatchError(
        err instanceof Error ? err.message : "Invalid operation",
        i,
      );
    }
  }
  return result;
}
