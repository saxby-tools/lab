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

function isRecord(value: Json): value is { [key: string]: Json } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function setOwn(
  obj: { [key: string]: Json },
  key: string,
  value: Json,
): void {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function deepCopy(value: Json): Json {
  if (Array.isArray(value)) {
    const copy: Json[] = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      copy[i] = deepCopy(value[i]!);
    }
    return copy;
  }
  if (isRecord(value)) {
    const copy: { [key: string]: Json } = {};
    for (const key of Object.keys(value)) {
      setOwn(copy, key, deepCopy(value[key]!));
    }
    return copy;
  }
  return value;
}

function isValidArrayIndex(token: string): boolean {
  if (token === "0") return true;
  return /^[1-9][0-9]*$/.test(token);
}

function parsePointer(pointer: unknown, index: number): string[] {
  if (typeof pointer !== "string") {
    throw new PatchError("Pointer must be a string", index);
  }
  if (pointer === "") return [];
  if (!pointer.startsWith("/")) {
    throw new PatchError(`Invalid JSON pointer: ${pointer}`, index);
  }

  const rawTokens = pointer.slice(1).split("/");
  const tokens: string[] = [];

  for (const raw of rawTokens) {
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === "~") {
        const next = raw[i + 1];
        if (next !== "0" && next !== "1") {
          throw new PatchError(
            `Invalid escape in JSON pointer: ${pointer}`,
            index,
          );
        }
        i++;
      }
    }

    // Decode ~1 first, then ~0, so that ~01 becomes ~1.
    const decoded = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (
      decoded === "__proto__" ||
      decoded === "constructor" ||
      decoded === "prototype"
    ) {
      throw new PatchError(
        `Forbidden key in JSON pointer: ${decoded}`,
        index,
      );
    }
    tokens.push(decoded);
  }

  return tokens;
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;

  if (typeof a === "number" && typeof b === "number") {
    return Number.isNaN(a) && Number.isNaN(b);
  }

  if (a === null || b === null) return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i]!, b[i]!)) return false;
    }
    return true;
  }

  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!hasOwn(b, key)) return false;
      if (!deepEqual(a[key]!, b[key]!)) return false;
    }
    return true;
  }

  return false;
}

function getChild(node: Json, token: string, index: number): Json {
  if (Array.isArray(node)) {
    if (token === "-") {
      throw new PatchError(
        `"-" is only allowed as the last token of an add operation`,
        index,
      );
    }
    if (!isValidArrayIndex(token)) {
      throw new PatchError(`Invalid array index: ${token}`, index);
    }
    const idx = Number(token);
    if (idx >= node.length) {
      throw new PatchError(`Array index out of bounds: ${token}`, index);
    }
    return node[idx]!;
  }

  if (isRecord(node)) {
    if (!hasOwn(node, token)) {
      throw new PatchError(`Object key does not exist: ${token}`, index);
    }
    return node[token]!;
  }

  throw new PatchError("Cannot traverse into a primitive value", index);
}

function resolve(root: Json, tokens: string[], index: number): Json {
  let node: Json = root;
  for (const token of tokens) {
    node = getChild(node, token, index);
  }
  return node;
}

function addAt(
  root: Json,
  tokens: string[],
  value: Json,
  index: number,
): Json {
  if (tokens.length === 0) return value;

  const parent = resolve(root, tokens.slice(0, -1), index);
  const last = tokens[tokens.length - 1]!;

  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(value);
      return root;
    }
    if (!isValidArrayIndex(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const idx = Number(last);
    if (idx > parent.length) {
      throw new PatchError(`Array index out of bounds: ${last}`, index);
    }
    parent.splice(idx, 0, value);
    return root;
  }

  if (isRecord(parent)) {
    setOwn(parent, last, value);
    return root;
  }

  throw new PatchError(
    "Parent of add target is not an object or array",
    index,
  );
}

function removeAt(root: Json, tokens: string[], index: number): Json {
  if (tokens.length === 0) {
    throw new PatchError("Cannot remove the document root", index);
  }

  const parent = resolve(root, tokens.slice(0, -1), index);
  const last = tokens[tokens.length - 1]!;

  if (Array.isArray(parent)) {
    if (last === "-") {
      throw new PatchError(`"-" is not a valid index for remove`, index);
    }
    if (!isValidArrayIndex(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const idx = Number(last);
    if (idx >= parent.length) {
      throw new PatchError(`Array index out of bounds: ${last}`, index);
    }
    const removed = parent.splice(idx, 1);
    return removed[0]!;
  }

  if (isRecord(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError(`Object key does not exist: ${last}`, index);
    }
    const removed = parent[last]!;
    delete parent[last];
    return removed;
  }

  throw new PatchError(
    "Parent of remove target is not an object or array",
    index,
  );
}

function replaceAt(
  root: Json,
  tokens: string[],
  value: Json,
  index: number,
): Json {
  if (tokens.length === 0) return value;

  const parent = resolve(root, tokens.slice(0, -1), index);
  const last = tokens[tokens.length - 1]!;

  if (Array.isArray(parent)) {
    if (last === "-") {
      throw new PatchError(`"-" is not a valid index for replace`, index);
    }
    if (!isValidArrayIndex(last)) {
      throw new PatchError(`Invalid array index: ${last}`, index);
    }
    const idx = Number(last);
    if (idx >= parent.length) {
      throw new PatchError(`Array index out of bounds: ${last}`, index);
    }
    parent[idx] = value;
    return root;
  }

  if (isRecord(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError(`Object key does not exist: ${last}`, index);
    }
    setOwn(parent, last, value);
    return root;
  }

  throw new PatchError(
    "Parent of replace target is not an object or array",
    index,
  );
}

function tokensEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function moveAt(
  root: Json,
  fromTokens: string[],
  pathTokens: string[],
  index: number,
): Json {
  // The source must exist even for a no-op move.
  resolve(root, fromTokens, index);

  if (tokensEqual(fromTokens, pathTokens)) return root;

  if (
    fromTokens.length < pathTokens.length &&
    fromTokens.every((token, i) => token === pathTokens[i])
  ) {
    throw new PatchError("Cannot move a value into its own child", index);
  }

  const removed = removeAt(root, fromTokens, index);
  return addAt(root, pathTokens, removed, index);
}

export function applyPatch(doc: Json, ops: Operation[]): Json {
  if (!Array.isArray(ops)) {
    throw new PatchError("ops must be an array", 0);
  }

  let current: Json = deepCopy(doc);

  for (let i = 0; i < ops.length; i++) {
    const op: unknown = ops[i];
    try {
      if (op === null || typeof op !== "object" || Array.isArray(op)) {
        throw new PatchError("Operation must be an object", i);
      }

      const kind = (op as { op?: unknown }).op;

      switch (kind) {
        case "add": {
          const o = op as { path?: unknown; value?: unknown };
          if (!("value" in op) || o.value === undefined) {
            throw new PatchError("add operation requires a value", i);
          }
          const tokens = parsePointer(o.path, i);
          current = addAt(current, tokens, deepCopy(o.value as Json), i);
          break;
        }

        case "remove": {
          const o = op as { path?: unknown };
          const tokens = parsePointer(o.path, i);
          removeAt(current, tokens, i);
          break;
        }

        case "replace": {
          const o = op as { path?: unknown; value?: unknown };
          if (!("value" in op) || o.value === undefined) {
            throw new PatchError("replace operation requires a value", i);
          }
          const tokens = parsePointer(o.path, i);
          current = replaceAt(current, tokens, deepCopy(o.value as Json), i);
          break;
        }

        case "move": {
          const o = op as { from?: unknown; path?: unknown };
          const fromTokens = parsePointer(o.from, i);
          const pathTokens = parsePointer(o.path, i);
          current = moveAt(current, fromTokens, pathTokens, i);
          break;
        }

        case "copy": {
          const o = op as { from?: unknown; path?: unknown };
          const fromTokens = parsePointer(o.from, i);
          const pathTokens = parsePointer(o.path, i);
          const source = resolve(current, fromTokens, i);
          const cloned = deepCopy(source);
          current = addAt(current, pathTokens, cloned, i);
          break;
        }

        case "test": {
          const o = op as { path?: unknown; value?: unknown };
          if (!("value" in op) || o.value === undefined) {
            throw new PatchError("test operation requires a value", i);
          }
          const tokens = parsePointer(o.path, i);
          const target = resolve(current, tokens, i);
          if (!deepEqual(target, o.value as Json)) {
            throw new PatchError("test operation failed", i);
          }
          break;
        }

        default:
          throw new PatchError(`Unknown operation: ${String(kind)}`, i);
      }
    } catch (error) {
      if (error instanceof PatchError) {
        if (error.index !== i) {
          throw new PatchError(error.message, i);
        }
        throw error;
      }
      throw new PatchError(
        error instanceof Error ? error.message : "Invalid operation",
        i,
      );
    }
  }

  return current;
}
