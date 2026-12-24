/**
 * JSON patch: apply an ordered list of edit operations to a JSON document.
 *
 * `applyPatch` returns the edited document. The document it is given and the
 * list of operations are never modified, and nothing in the result is shared
 * with either of them.
 *
 * @module
 */

/** Any JSON value. */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

/** A single edit operation. */
export type Operation =
  | { op: "add"; path: string; value: Json }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: Json }
  | { op: "move"; from: string; path: string }
  | { op: "copy"; from: string; path: string }
  | { op: "test"; path: string; value: Json };

/**
 * Raised when a patch cannot be applied.
 */
export class PatchError extends Error {
  /** The zero-based position in the operation list of the failed operation. */
  index: number;

  constructor(message: string, index: number) {
    super(message);
    this.name = "PatchError";
    this.index = index;
  }
}

/**
 * Applies `ops` to `doc`, each one to the result of the one before it, and
 * returns the edited document.
 *
 * `doc` and `ops` are left untouched; every value that ends up in the result
 * is a copy, so the result shares no object or array with them.
 *
 * @param doc - the document to edit.
 * @param ops - the operations to apply, in order.
 * @returns the edited document.
 * @throws {PatchError} when an operation fails.
 */
export function applyPatch(doc: Json, ops: Operation[]): Json {
  let root: Json = deepCopy(doc);
  for (const [index, op] of ops.entries()) {
    root = applyOperation(root, op, index);
  }
  return root;
}

// ---------------------------------------------------------------------------
// Values
// ---------------------------------------------------------------------------

type JsonObject = { [key: string]: Json };

/** Returned by {@linkcode lookup} when a pointer leads nowhere. */
const MISSING: unique symbol = Symbol("missing");

/** Decoded pointer tokens that may never be addressed. */
const FORBIDDEN: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** `0`, or digits that do not start with a `0`. */
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

function hasOwn(object: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function isObject(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Copies `value`, so that the copy shares no object or array with it.
 * Primitives are returned as they are; they cannot be mutated.
 */
function deepCopy(value: Json): Json {
  if (Array.isArray(value)) {
    return value.map((item) => deepCopy(item));
  }
  if (isObject(value)) {
    const copy: JsonObject = {};
    for (const [key, item] of Object.entries(value)) {
      // Defined rather than assigned, so that an own property literally named
      // "__proto__" stays a property instead of becoming a prototype.
      Object.defineProperty(copy, key, {
        value: deepCopy(item),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  }
  return value;
}

/**
 * Structural equality: two values are equal when they are both `null`, the
 * same primitive, arrays with deeply equal items in the same positions, or
 * objects with the same keys holding deeply equal values.
 */
function deepEqual(a: Json, b: Json): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((item, position) => deepEqual(item, b[position]));
  }
  if (isObject(a) || isObject(b)) {
    if (!isObject(a) || !isObject(b)) {
      return false;
    }
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) {
      return false;
    }
    return keys.every((key) => hasOwn(b, key) && deepEqual(a[key], b[key]));
  }
  if (a === null || b === null) {
    return a === null && b === null;
  }
  if (typeof a !== typeof b) {
    return false;
  }
  // `NaN` counts as equal to `NaN`; every other primitive with `===`.
  return a === b || (typeof a === "number" && Number.isNaN(a) && Number.isNaN(b));
}

// ---------------------------------------------------------------------------
// Pointers
// ---------------------------------------------------------------------------

/**
 * Decodes one pointer segment: `~1` stands for `/`, `~0` for `~`. Returns
 * `null` when a `~` is not followed by `0` or `1`.
 */
function decodeSegment(segment: string): string | null {
  let decoded = "";
  let rest = segment;
  let tilde = rest.indexOf("~");
  while (tilde !== -1) {
    const marker = rest.slice(tilde + 1, tilde + 2);
    if (marker !== "0" && marker !== "1") {
      return null;
    }
    decoded += rest.slice(0, tilde) + (marker === "0" ? "~" : "/");
    rest = rest.slice(tilde + 2);
    tilde = rest.indexOf("~");
  }
  return decoded + rest;
}

/**
 * Parses a pointer into its decoded tokens, or returns `null` when the
 * pointer is malformed or holds a token that may never be addressed.
 */
function parsePointer(pointer: unknown): string[] | null {
  if (typeof pointer !== "string") {
    return null;
  }
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    return null;
  }
  const path: string[] = [];
  for (const segment of pointer.slice(1).split("/")) {
    const token = decodeSegment(segment);
    if (token === null || FORBIDDEN.has(token)) {
      return null;
    }
    path.push(token);
  }
  return path;
}

/** The decoded tokens of `pointer`, or a {@linkcode PatchError}. */
function pointerTokens(pointer: string, index: number): string[] {
  const path = parsePointer(pointer);
  if (path === null) {
    throw new PatchError(`invalid JSON pointer: ${describe(pointer)}`, index);
  }
  return path;
}

/** Splits a non-empty path into the tokens of its parent and its last token. */
function parentAndLast(
  path: readonly string[],
  index: number,
): { parent: readonly string[]; last: string } {
  const last = path.at(-1);
  if (last === undefined) {
    // Unreachable: only non-empty paths are split.
    throw new PatchError("a pointer is required here", index);
  }
  return { parent: path.slice(0, -1), last };
}

/** Whether `short` is a prefix of `long`. */
function startsPath(
  short: readonly string[],
  long: readonly string[],
): boolean {
  if (short.length > long.length) {
    return false;
  }
  return short.every((token, position) => token === long[position]);
}

/** The array index a token stands for, or `null` when it stands for none. */
function arrayIndex(token: string): number | null {
  return ARRAY_INDEX.test(token) ? Number(token) : null;
}

/**
 * Follows `path` from `root`, one token at a time, returning the value it
 * points at or {@linkcode MISSING} when it leads nowhere.
 */
function lookup(root: Json, path: readonly string[]): Json | typeof MISSING {
  let current: Json = root;
  for (const token of path) {
    if (Array.isArray(current)) {
      const position = arrayIndex(token);
      if (position === null || position >= current.length) {
        return MISSING;
      }
      current = current[position];
    } else if (isObject(current)) {
      if (!hasOwn(current, token)) {
        return MISSING;
      }
      current = current[token];
    } else {
      return MISSING;
    }
  }
  return current;
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

/** Applies one operation to `root` and returns the (possibly new) root. */
function applyOperation(root: Json, op: Operation, index: number): Json {
  const name = (op as { op?: unknown } | null | undefined)?.op;
  if (typeof name !== "string") {
    throw new PatchError(`unsupported operation: ${describe(name)}`, index);
  }

  switch (op.op) {
    case "add": {
      const path = pointerTokens(op.path, index);
      return applyAdd(root, path, op.value, index);
    }
    case "remove": {
      const path = pointerTokens(op.path, index);
      return applyRemove(root, path, index);
    }
    case "replace": {
      const path = pointerTokens(op.path, index);
      return applyReplace(root, path, op.value, index);
    }
    case "move": {
      const from = pointerTokens(op.from, index);
      const path = pointerTokens(op.path, index);
      const moved = lookup(root, from);
      if (moved === MISSING) {
        throw new PatchError("move: there is nothing at that location", index);
      }
      if (startsPath(from, path)) {
        if (from.length === path.length) {
          // The very same location: nothing changes.
          return root;
        }
        throw new PatchError(
          "move: a value cannot be moved into its own child",
          index,
        );
      }
      applyRemove(root, from, index);
      return applyAdd(root, path, moved, index);
    }
    case "copy": {
      const from = pointerTokens(op.from, index);
      const path = pointerTokens(op.path, index);
      const source = lookup(root, from);
      if (source === MISSING) {
        throw new PatchError("copy: there is nothing at that location", index);
      }
      return applyAdd(root, path, source, index);
    }
    case "test": {
      const path = pointerTokens(op.path, index);
      const actual = lookup(root, path);
      if (actual === MISSING) {
        throw new PatchError("test: there is nothing at that location", index);
      }
      if (!deepEqual(actual, op.value)) {
        throw new PatchError("test: the value differs", index);
      }
      return root;
    }
    default:
      throw new PatchError(`unsupported operation: ${describe(name)}`, index);
  }
}

/** Puts a copy of `value` at `path`. */
function applyAdd(
  root: Json,
  path: readonly string[],
  value: Json,
  index: number,
): Json {
  if (path.length === 0) {
    // The empty pointer addresses the whole document.
    return deepCopy(value);
  }
  const { parent: parentPath, last } = parentAndLast(path, index);
  const parent = lookup(root, parentPath);
  if (parent === MISSING) {
    throw new PatchError("add: the parent of the location is missing", index);
  }
  if (Array.isArray(parent)) {
    const at = last === "-" ? parent.length : arrayIndex(last);
    if (at === null || at > parent.length) {
      throw new PatchError(
        `add: "${last}" is not a position in that array`,
        index,
      );
    }
    parent.splice(at, 0, deepCopy(value));
    return root;
  }
  if (isObject(parent)) {
    parent[last] = deepCopy(value);
    return root;
  }
  throw new PatchError("add: the parent is not an object or array", index);
}

/** Deletes what `path` points at. */
function applyRemove(root: Json, path: readonly string[], index: number): Json {
  if (path.length === 0) {
    throw new PatchError("remove: the whole document cannot be removed", index);
  }
  const { parent: parentPath, last } = parentAndLast(path, index);
  const parent = lookup(root, parentPath);
  if (parent === MISSING) {
    throw new PatchError("remove: the parent of the location is missing", index);
  }
  if (Array.isArray(parent)) {
    const at = arrayIndex(last);
    if (at === null || at >= parent.length) {
      throw new PatchError(`remove: the array has no item "${last}"`, index);
    }
    parent.splice(at, 1);
    return root;
  }
  if (isObject(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError(`remove: that object has no key "${last}"`, index);
    }
    delete parent[last];
    return root;
  }
  throw new PatchError("remove: the parent is not an object or array", index);
}

/** Swaps what `path` points at for a copy of `value`. */
function applyReplace(
  root: Json,
  path: readonly string[],
  value: Json,
  index: number,
): Json {
  if (path.length === 0) {
    // The empty pointer addresses the whole document.
    return deepCopy(value);
  }
  const { parent: parentPath, last } = parentAndLast(path, index);
  const parent = lookup(root, parentPath);
  if (parent === MISSING) {
    throw new PatchError(
      "replace: the parent of the location is missing",
      index,
    );
  }
  const replacement = deepCopy(value);
  if (Array.isArray(parent)) {
    const at = arrayIndex(last);
    if (at === null || at >= parent.length) {
      throw new PatchError(`replace: the array has no item "${last}"`, index);
    }
    parent[at] = replacement;
    return root;
  }
  if (isObject(parent)) {
    if (!hasOwn(parent, last)) {
      throw new PatchError(`replace: that object has no key "${last}"`, index);
    }
    parent[last] = replacement;
    return root;
  }
  throw new PatchError("replace: the parent is not an object or array", index);
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

/** A short, safe textual form of `value`, for error messages. */
function describe(value: unknown): string {
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  return String(value);
}
