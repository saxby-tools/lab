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

function fail(index: number, message: string): never {
  throw new PatchError(message, index);
}

function deepClone(value: Json): Json {
  if (Array.isArray(value)) {
    const out: Json[] = [];
    for (const item of value) {
      out.push(deepClone(item));
    }
    return out;
  }
  if (value !== null && typeof value === "object") {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(out, key, {
        value: deepClone((value as Record<string, Json>)[key]!),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i]!, b[i]!)) return false;
    }
    return true;
  }

  if (
    a !== null && b !== null &&
    typeof a === "object" && typeof b === "object"
  ) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (
        !deepEqual(
          (a as Record<string, Json>)[key]!,
          (b as Record<string, Json>)[key]!,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  return false;
}

function parsePointer(pointer: unknown, index: number): string[] {
  if (typeof pointer !== "string") {
    fail(index, "Pointer must be a string");
  }
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    fail(index, "Pointer must start with '/'");
  }

  const rawTokens = pointer.slice(1).split("/");
  const tokens: string[] = [];

  for (const raw of rawTokens) {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "~") {
        const next = raw[i + 1];
        if (next !== "0" && next !== "1") {
          fail(index, "Invalid '~' escape in pointer");
        }
      }
    }

    const decoded = raw.replace(/~1/g, "/").replace(/~0/g, "~");
    if (
      decoded === "__proto__" || decoded === "constructor" ||
      decoded === "prototype"
    ) {
      fail(index, "Forbidden token in pointer");
    }
    tokens.push(decoded);
  }

  return tokens;
}

function isArrayIndexToken(token: string): boolean {
  return /^(0|[1-9][0-9]*)$/.test(token);
}

function getChild(container: Json, token: string, index: number): Json {
  if (Array.isArray(container)) {
    if (!isArrayIndexToken(token)) {
      fail(index, `Invalid array index: ${token}`);
    }
    const idx = Number(token);
    if (idx >= container.length) {
      fail(index, `Array index out of bounds: ${token}`);
    }
    return container[idx]!;
  }

  if (container !== null && typeof container === "object") {
    if (!Object.prototype.hasOwnProperty.call(container, token)) {
      fail(index, `Key does not exist: ${token}`);
    }
    return (container as Record<string, Json>)[token]!;
  }

  return fail(index, "Cannot traverse into a primitive value");
}

function getAt(root: Json, tokens: string[], index: number): Json {
  let current: Json = root;
  for (const token of tokens) {
    current = getChild(current, token, index);
  }
  return current;
}

function resolveParent(root: Json, tokens: string[], index: number): Json {
  let current: Json = root;
  for (let i = 0; i < tokens.length - 1; i++) {
    current = getChild(current, tokens[i]!, index);
  }
  return current;
}

function setOwn(
  obj: Record<string, Json>,
  key: string,
  value: Json,
): void {
  Object.defineProperty(obj, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function doAdd(
  root: Json,
  tokens: string[],
  value: Json,
  index: number,
): Json {
  if (tokens.length === 0) {
    return deepClone(value);
  }

  const parent = resolveParent(root, tokens, index);
  const last = tokens[tokens.length - 1]!;

  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(deepClone(value));
      return root;
    }
    if (!isArrayIndexToken(last)) {
      fail(index, `Invalid array index: ${last}`);
    }
    const idx = Number(last);
    if (idx > parent.length) {
      fail(index, `Array index out of bounds: ${last}`);
    }
    parent.splice(idx, 0, deepClone(value));
    return root;
  }

  if (parent !== null && typeof parent === "object") {
    setOwn(parent as Record<string, Json>, last, deepClone(value));
    return root;
  }

  return fail(index, "Parent is not an object or array");
}

function doRemove(
  root: Json,
  tokens: string[],
  index: number,
): { root: Json; removed: Json } {
  if (tokens.length === 0) {
    fail(index, "Cannot remove the whole document");
  }

  const parent = resolveParent(root, tokens, index);
  const last = tokens[tokens.length - 1]!;

  if (Array.isArray(parent)) {
    if (!isArrayIndexToken(last)) {
      fail(index, `Invalid array index: ${last}`);
    }
    const idx = Number(last);
    if (idx >= parent.length) {
      fail(index, `Array index out of bounds: ${last}`);
    }
    const removed = parent.splice(idx, 1)[0] as Json;
    return { root, removed };
  }

  if (parent !== null && typeof parent === "object") {
    if (!Object.prototype.hasOwnProperty.call(parent, last)) {
      fail(index, `Key does not exist: ${last}`);
    }
    const record = parent as Record<string, Json>;
    const removed = record[last]!;
    delete record[last];
    return { root, removed };
  }

  return fail(index, "Parent is not an object or array");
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

  const parent = resolveParent(root, tokens, index);
  const last = tokens[tokens.length - 1]!;

  if (Array.isArray(parent)) {
    if (!isArrayIndexToken(last)) {
      fail(index, `Invalid array index: ${last}`);
    }
    const idx = Number(last);
    if (idx >= parent.length) {
      fail(index, `Array index out of bounds: ${last}`);
    }
    parent[idx] = deepClone(value);
    return root;
  }

  if (parent !== null && typeof parent === "object") {
    if (!Object.prototype.hasOwnProperty.call(parent, last)) {
      fail(index, `Key does not exist: ${last}`);
    }
    setOwn(parent as Record<string, Json>, last, deepClone(value));
    return root;
  }

  return fail(index, "Parent is not an object or array");
}

function tokensEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPrefix(prefix: string[], tokens: string[]): boolean {
  if (prefix.length > tokens.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== tokens[i]) return false;
  }
  return true;
}

function assertJson(value: unknown, index: number): void {
  if (value === null) return;
  if (
    typeof value === "string" || typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertJson(item, index);
    }
    return;
  }
  if (typeof value === "object") {
    for (const key of Object.keys(value)) {
      assertJson((value as Record<string, unknown>)[key], index);
    }
    return;
  }
  fail(index, "Value is not valid JSON");
}

function requireValue(op: Record<string, unknown>, index: number): Json {
  if (!Object.prototype.hasOwnProperty.call(op, "value")) {
    fail(index, "Operation is missing 'value'");
  }
  const value = op["value"];
  assertJson(value, index);
  return value as Json;
}

function applyOne(root: Json, rawOp: unknown, index: number): Json {
  if (rawOp === null || typeof rawOp !== "object" || Array.isArray(rawOp)) {
    fail(index, "Operation must be an object");
  }

  const op = rawOp as Record<string, unknown>;
  const kind = op["op"];

  if (
    kind !== "add" && kind !== "remove" && kind !== "replace" &&
    kind !== "move" && kind !== "copy" && kind !== "test"
  ) {
    fail(index, "Unknown operation");
  }

  switch (kind) {
    case "add": {
      const tokens = parsePointer(op["path"], index);
      const value = requireValue(op, index);
      return doAdd(root, tokens, value, index);
    }

    case "remove": {
      const tokens = parsePointer(op["path"], index);
      return doRemove(root, tokens, index).root;
    }

    case "replace": {
      const tokens = parsePointer(op["path"], index);
      const value = requireValue(op, index);
      return doReplace(root, tokens, value, index);
    }

    case "move": {
      const fromTokens = parsePointer(op["from"], index);
      const pathTokens = parsePointer(op["path"], index);

      // Must exist, even when from and path are identical.
      getAt(root, fromTokens, index);

      if (tokensEqual(fromTokens, pathTokens)) {
        return root;
      }
      if (
        fromTokens.length < pathTokens.length &&
        isPrefix(fromTokens, pathTokens)
      ) {
        fail(index, "Cannot move a value into its own child");
      }

      const { root: afterRemove, removed } = doRemove(
        root,
        fromTokens,
        index,
      );
      return doAdd(afterRemove, pathTokens, removed, index);
    }

    case "copy": {
      const fromTokens = parsePointer(op["from"], index);
      const pathTokens = parsePointer(op["path"], index);
      const source = getAt(root, fromTokens, index);
      return doAdd(root, pathTokens, source, index);
    }

    case "test": {
      const tokens = parsePointer(op["path"], index);
      const value = requireValue(op, index);
      const actual = getAt(root, tokens, index);
      if (!deepEqual(actual, value)) {
        fail(index, "Test operation failed");
      }
      return root;
    }
  }

  return fail(index, "Unknown operation");
}

export function applyPatch(doc: Json, ops: Operation[]): Json {
  let root: Json = deepClone(doc);

  for (let i = 0; i < ops.length; i++) {
    try {
      root = applyOne(root, ops[i], i);
    } catch (error) {
      if (error instanceof PatchError) {
        throw error;
      }
      throw new PatchError(
        error instanceof Error ? error.message : "Invalid operation",
        i,
      );
    }
  }

  return root;
}
