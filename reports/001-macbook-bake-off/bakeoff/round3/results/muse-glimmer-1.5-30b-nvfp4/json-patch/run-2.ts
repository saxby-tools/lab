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
  }
}

function isRecord(value: Json): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function setOwn(
  value: { [key: string]: Json },
  key: string,
  entry: Json,
): void {
  Object.defineProperty(value, key, {
    value: entry,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function deepClone(value: Json): Json {
  if (typeof value !== "object" || value === null) {
    return value;
  }

  if (Array.isArray(value)) {
    const out: Json[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = deepClone(value[i] as Json);
    }
    return out;
  }

  const out: { [key: string]: Json } = {};
  for (const key of Object.keys(value)) {
    Object.defineProperty(out, key, {
      value: deepClone(value[key] as Json),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function assertJsonValue(value: unknown, index: number): asserts value is Json {
  if (value === null) return;

  const type = typeof value;
  if (type === "string" || type === "boolean" || type === "number") return;

  if (Array.isArray(value)) {
    for (const item of value) {
      assertJsonValue(item, index);
    }
    return;
  }

  if (type === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      assertJsonValue(record[key], index);
    }
    return;
  }

  throw new PatchError("Operation value is not a JSON value", index);
}

function parsePointer(pointer: unknown, index: number): string[] {
  if (typeof pointer !== "string") {
    throw new PatchError("Pointer must be a string", index);
  }
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    throw new PatchError(`Invalid pointer: ${pointer}`, index);
  }

  const tokens: string[] = [];
  for (const rawToken of pointer.slice(1).split("/")) {
    for (let i = 0; i < rawToken.length; i++) {
      if (rawToken[i] === "~") {
        const next = rawToken[i + 1];
        if (next !== "0" && next !== "1") {
          throw new PatchError(`Invalid escape in pointer: ${pointer}`, index);
        }
      }
    }

    const token = rawToken.replaceAll("~1", "/").replaceAll("~0", "~");
    if (
      token === "__proto__" ||
      token === "constructor" ||
      token === "prototype"
    ) {
      throw new PatchError(`Forbidden pointer token: ${token}`, index);
    }
    tokens.push(token);
  }
  return tokens;
}

function isIndexToken(token: string): boolean {
  if (token === "0") return true;
  if (token.length === 0 || token[0] < "1" || token[0] > "9") return false;
  for (let i = 1; i < token.length; i++) {
    if (token[i] < "0" || token[i] > "9") return false;
  }
  return true;
}

function getValue(
  root: Json,
  tokens: readonly string[],
  index: number,
): Json {
  let current: Json = root;

  for (const token of tokens) {
    if (Array.isArray(current)) {
      if (token === "-" || !isIndexToken(token)) {
        throw new PatchError(`Invalid array index: ${token}`, index);
      }
      const arrayIndex = Number(token);
      if (!Number.isSafeInteger(arrayIndex) || arrayIndex >= current.length) {
        throw new PatchError(`Array index out of range: ${token}`, index);
      }
      current = current[arrayIndex] as Json;
    } else if (isRecord(current)) {
      if (!hasOwn(current, token)) {
        throw new PatchError(`Missing key: ${token}`, index);
      }
      current = current[token] as Json;
    } else {
      throw new PatchError("Cannot traverse into a non-container value", index);
    }
  }

  return current;
}

function insertValue(
  root: Json,
  tokens: readonly string[],
  value: Json,
  index: number,
  shouldClone: boolean,
): Json {
  if (tokens.length === 0) {
    return shouldClone ? deepClone(value) : value;
  }

  const last = tokens[tokens.length - 1];
  if (last === undefined) {
    throw new PatchError("Invalid pointer", index);
  }

  const parent = getValue(root, tokens.slice(0, -1), index);

  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(shouldClone ? deepClone(value) : value);
      return root;
    }
    if (!isIndexToken(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const arrayIndex = Number(last);
    if (!Number.isSafeInteger(arrayIndex) || arrayIndex > parent.length) {
      throw new PatchError(`Array index out of range: ${last}`, index);
    }
    parent.splice(arrayIndex, 0, shouldClone ? deepClone(value) : value);
    return root;
  }

  if (isRecord(parent)) {
    setOwn(parent, last, shouldClone ? deepClone(value) : value);
    return root;
  }

  throw new PatchError("Parent of destination is not a container", index);
}

function removeValue(
  root: Json,
  tokens: readonly string[],
  index: number,
): Json {
  if (tokens.length === 0) {
    throw new PatchError("Cannot remove the whole document", index);
  }

  const last = tokens[tokens.length - 1];
  if (last === undefined) {
    throw new PatchError("Invalid pointer", index);
  }

  const parent = getValue(root, tokens.slice(0, -1), index);

  if (Array.isArray(parent)) {
    if (last === "-" || !isIndexToken(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const arrayIndex = Number(last);
    if (!Number.isSafeInteger(arrayIndex) || arrayIndex >= parent.length) {
      throw new PatchError(`Array index out of range: ${last}`, index);
    }
    const removed = parent.splice(arrayIndex, 1);
    if (removed.length !== 1) {
      throw new PatchError(`Array index out of range: ${last}`, index);
    }
    return removed[0] as Json;
  }

  if (isRecord(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError(`Missing key: ${last}`, index);
    }
    const value = parent[last] as Json;
    delete parent[last];
    return value;
  }

  throw new PatchError("Parent of value to remove is not a container", index);
}

function deepEqual(left: Json, right: Json): boolean {
  if (left === right) return true;
  if (left === null || right === null) return false;
  if (typeof left !== "object" || typeof right !== "object") return false;

  const leftIsArray = Array.isArray(left);
  const rightIsArray = Array.isArray(right);
  if (leftIsArray !== rightIsArray) return false;

  if (leftIsArray && rightIsArray) {
    if (left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (!deepEqual(left[i] as Json, right[i] as Json)) return false;
    }
    return true;
  }

  if (!isRecord(left) || !isRecord(right)) return false;

  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;

  for (const key of leftKeys) {
    if (!hasOwn(right, key)) return false;
    if (!deepEqual(left[key] as Json, right[key] as Json)) return false;
  }
  return true;
}

function tokensEqual(
  left: readonly string[],
  right: readonly string[],
): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function isPrefix(
  prefix: readonly string[],
  tokens: readonly string[],
): boolean {
  if (prefix.length > tokens.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== tokens[i]) return false;
  }
  return true;
}

function applyOperation(root: Json, operation: unknown, index: number): Json {
  if (
    operation === null ||
    typeof operation !== "object" ||
    Array.isArray(operation)
  ) {
    throw new PatchError("Operation must be an object", index);
  }

  const record = operation as Record<string, unknown>;

  switch (record["op"]) {
    case "add": {
      if (!("path" in record) || !("value" in record)) {
        throw new PatchError("add operation requires path and value", index);
      }
      assertJsonValue(record["value"], index);
      return insertValue(
        root,
        parsePointer(record["path"], index),
        record["value"] as Json,
        index,
        true,
      );
    }

    case "remove": {
      if (!("path" in record)) {
        throw new PatchError("remove operation requires path", index);
      }
      const tokens = parsePointer(record["path"], index);
      if (tokens.length === 0) {
        throw new PatchError("Cannot remove the whole document", index);
      }
      removeValue(root, tokens, index);
      return root;
    }

    case "replace": {
      if (!("path" in record) || !("value" in record)) {
        throw new PatchError("replace operation requires path and value", index);
      }
      assertJsonValue(record["value"], index);
      const value = record["value"] as Json;
      const tokens = parsePointer(record["path"], index);
      if (tokens.length === 0) {
        return deepClone(value);
      }

      const last = tokens[tokens.length - 1];
      if (last === undefined) {
        throw new PatchError("Invalid pointer", index);
      }
      const parent = getValue(root, tokens.slice(0, -1), index);

      if (Array.isArray(parent)) {
        if (last === "-" || !isIndexToken(last)) {
          throw new PatchError(`Invalid array index: ${last}`, index);
        }
        const arrayIndex = Number(last);
        if (
          !Number.isSafeInteger(arrayIndex) ||
          arrayIndex >= parent.length
        ) {
          throw new PatchError(`Array index out of range: ${last}`, index);
        }
        parent[arrayIndex] = deepClone(value);
        return root;
      }

      if (isRecord(parent)) {
        if (!hasOwn(parent, last)) {
          throw new PatchError(`Missing key: ${last}`, index);
        }
        setOwn(parent, last, deepClone(value));
        return root;
      }

      throw new PatchError("Parent of replacement is not a container", index);
    }

    case "move": {
      if (!("from" in record) || !("path" in record)) {
        throw new PatchError("move operation requires from and path", index);
      }
      const fromTokens = parsePointer(record["from"], index);
      const pathTokens = parsePointer(record["path"], index);

      if (tokensEqual(fromTokens, pathTokens)) {
        getValue(root, fromTokens, index);
        return root;
      }

      if (
        pathTokens.length > fromTokens.length &&
        isPrefix(fromTokens, pathTokens)
      ) {
        throw new PatchError("Cannot move a value into its own child", index);
      }

      const removed = removeValue(root, fromTokens, index);
      return insertValue(root, pathTokens, removed, index, false);
    }

    case "copy": {
      if (!("from" in record) || !("path" in record)) {
        throw new PatchError("copy operation requires from and path", index);
      }
      const fromTokens = parsePointer(record["from"], index);
      const pathTokens = parsePointer(record["path"], index);
      const source = getValue(root, fromTokens, index);
      return insertValue(root, pathTokens, source, index, true);
    }

    case "test": {
      if (!("path" in record) || !("value" in record)) {
        throw new PatchError("test operation requires path and value", index);
      }
      assertJsonValue(record["value"], index);
      const actual = getValue(root, parsePointer(record["path"], index), index);
      if (!deepEqual(actual, record["value"] as Json)) {
        throw new PatchError("test operation failed", index);
      }
      return root;
    }

    default:
      throw new PatchError(
        `Unknown operation: ${String(record["op"])}`,
        index,
      );
  }
}

export function applyPatch(doc: Json, ops: Operation[]): Json {
  let root: Json = deepClone(doc);
  for (let i = 0; i < ops.length; i++) {
    root = applyOperation(root, ops[i] as unknown, i);
  }
  return root;
}
