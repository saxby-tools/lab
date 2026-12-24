/**
 * solution.ts — apply a list of JSON edit operations to a document.
 *
 * The document handed to `applyPatch` is deep-copied first; every operation
 * runs against that private copy, so neither `doc` nor `ops` is ever touched,
 * and the returned document shares no object or array with either input.
 */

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

/** Raised when an operation cannot be applied; `index` is its position. */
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

/** Tokens that may never be produced by a pointer. */
const FORBIDDEN_TOKENS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/* -------------------------------------------------------------- helpers */

function fail(index: number, message: string): PatchError {
  return new PatchError(message, index);
}

function isObject(value: Json): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(target: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/** Deep copy; the result shares no object or array with the input. */
function clone(value: Json): Json {
  if (Array.isArray(value)) {
    const copy: Json[] = [];
    for (const item of value) copy.push(clone(item));
    return copy;
  }
  if (isObject(value)) {
    const copy: JsonObject = {};
    for (const key of Object.keys(value)) {
      define(copy, key, clone(value[key]));
    }
    return copy;
  }
  return value;
}

/** Create an own data property, bypassing any inherited setter. */
function define(target: JsonObject, key: string, value: Json): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

/** Write `key`, replacing an existing value instead of shadowing it. */
function assign(target: JsonObject, key: string, value: Json): void {
  if (hasOwn(target, key)) {
    target[key] = value;
  } else {
    define(target, key, value);
  }
}

/** `0`, or digits without a leading zero, that fit in an array index. */
function parseIndex(token: string): number | null {
  if (token.length === 0) return null;
  if (token === "0") return 0;
  if (token.charCodeAt(0) === 48 /* "0" */) return null; // leading zero
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i);
    if (code < 48 || code > 57) return null; // plain ASCII digits only
  }
  const position = Number(token);
  return Number.isSafeInteger(position) ? position : null;
}

/* -------------------------------------------------------------- pointers */

/**
 * Unescape one token: every `~` must be followed by `0` or `1`, then `~1`
 * becomes `/` and afterwards `~0` becomes `~` (so `~01` yields `~1`).
 * Returns `null` when the token holds a stray tilde.
 */
function decodeToken(token: string): string | null {
  for (let i = 0; i < token.length; i++) {
    if (token[i] !== "~") continue;
    const next = i + 1 < token.length ? token[i + 1] : "";
    if (next !== "0" && next !== "1") return null;
  }
  return token.replace(/~1/g, "/").replace(/~0/g, "~");
}

/**
 * Split a pointer into decoded tokens. `""` is the whole document, so it
 * yields no tokens at all. Returns `null` when the pointer is malformed or
 * holds a forbidden key.
 */
function parsePointerTokens(path: unknown): string[] | null {
  if (typeof path !== "string") return null;
  if (path === "") return [];
  if (path[0] !== "/") return null;

  const tokens: string[] = [];
  for (const part of path.slice(1).split("/")) {
    const token = decodeToken(part);
    if (token === null || FORBIDDEN_TOKENS.has(token)) return null;
    tokens.push(token);
  }
  return tokens;
}

function parsePointer(path: unknown, index: number): string[] {
  const tokens = parsePointerTokens(path);
  if (tokens === null) {
    throw fail(index, `invalid pointer: ${JSON.stringify(path)}`);
  }
  return tokens;
}

/* ----------------------------------------------------------- traversal */

/** The value reached by a single token inside `node`; `-` is never allowed. */
function child(node: Json, token: string, index: number): Json {
  if (Array.isArray(node)) {
    const position = parseIndex(token);
    if (position === null || position >= node.length) {
      throw fail(index, `the array index "${token}" does not exist`);
    }
    return node[position];
  }
  if (isObject(node)) {
    if (!hasOwn(node, token)) {
      throw fail(index, `the key "${token}" does not exist`);
    }
    return node[token];
  }
  throw fail(index, "a value without children was followed");
}

/** Follow every token, starting at `doc`. */
function walk(doc: Json, tokens: string[], index: number): Json {
  let node: Json = doc;
  for (const token of tokens) {
    node = child(node, token, index);
  }
  return node;
}

/* ---------------------------------------------------------- operations */

/** add: put `value` at the end of `tokens`, whose parent must exist. */
function insertValue(
  doc: Json,
  tokens: string[],
  value: Json,
  index: number,
): void {
  const last = tokens[tokens.length - 1];
  const parent = walk(doc, tokens.slice(0, -1), index);

  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(value);
      return;
    }
    const position = parseIndex(last);
    if (position === null || position > parent.length) {
      throw fail(index, `the array index "${last}" is out of range`);
    }
    parent.splice(position, 0, value);
    return;
  }

  if (isObject(parent)) {
    assign(parent, last, value);
    return;
  }

  throw fail(index, "a value without children cannot receive a child");
}

/** remove: delete what the end of `tokens` points at. */
function deleteValue(doc: Json, tokens: string[], index: number): void {
  const last = tokens[tokens.length - 1];
  const parent = walk(doc, tokens.slice(0, -1), index);

  if (Array.isArray(parent)) {
    const position = parseIndex(last);
    if (position === null || position >= parent.length) {
      throw fail(index, `the array index "${last}" does not exist`);
    }
    parent.splice(position, 1);
    return;
  }

  if (isObject(parent)) {
    if (!hasOwn(parent, last)) {
      throw fail(index, `the key "${last}" does not exist`);
    }
    delete parent[last];
    return;
  }

  throw fail(index, "a value without children cannot be removed from");
}

/** replace: overwrite what the end of `tokens` points at. */
function overwriteValue(
  doc: Json,
  tokens: string[],
  value: Json,
  index: number,
): void {
  const last = tokens[tokens.length - 1];
  const parent = walk(doc, tokens.slice(0, -1), index);

  if (Array.isArray(parent)) {
    const position = parseIndex(last);
    if (position === null || position >= parent.length) {
      throw fail(index, `the array index "${last}" does not exist`);
    }
    parent[position] = value;
    return;
  }

  if (isObject(parent)) {
    if (!hasOwn(parent, last)) {
      throw fail(index, `the key "${last}" does not exist`);
    }
    assign(parent, last, value);
    return;
  }

  throw fail(index, "a value without children cannot be replaced in");
}

function sameTokens(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** True when `path` runs strictly deeper than `from` inside `from`. */
function pointsInside(from: string[], path: string[]): boolean {
  if (path.length <= from.length) return false;
  for (let i = 0; i < from.length; i++) {
    if (from[i] !== path[i]) return false;
  }
  return true;
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;

  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) return false;

  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return false;
  }

  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    if (!hasOwn(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

/* ------------------------------------------------------------- patching */

export function applyPatch(doc: Json, ops: Operation[]): Json {
  let current: Json = clone(doc);

  for (let index = 0; index < ops.length; index++) {
    const entry: unknown = ops[index];
    if (entry === null || typeof entry !== "object") {
      throw fail(index, "an operation must be an object");
    }
    const op = entry as Operation;

    switch (op.op) {
      case "add": {
        const tokens = parsePointer(op.path, index);
        const value = clone(op.value);
        if (tokens.length === 0) {
          current = value;
        } else {
          insertValue(current, tokens, value, index);
        }
        break;
      }

      case "remove": {
        const tokens = parsePointer(op.path, index);
        if (tokens.length === 0) {
          throw fail(index, "the whole document cannot be removed");
        }
        deleteValue(current, tokens, index);
        break;
      }

      case "replace": {
        const tokens = parsePointer(op.path, index);
        const value = clone(op.value);
        if (tokens.length === 0) {
          current = value;
        } else {
          overwriteValue(current, tokens, value, index);
        }
        break;
      }

      case "move": {
        const from = parsePointer(op.from, index);
        const path = parsePointer(op.path, index);
        if (sameTokens(from, path)) {
          walk(current, from, index); // must still exist
          break;
        }
        if (pointsInside(from, path)) {
          throw fail(index, "a value cannot be moved into its own child");
        }
        const value = clone(walk(current, from, index));
        if (from.length > 0) {
          deleteValue(current, from, index);
        }
        if (path.length === 0) {
          current = value;
        } else {
          insertValue(current, path, value, index);
        }
        break;
      }

      case "copy": {
        const from = parsePointer(op.from, index);
        const path = parsePointer(op.path, index);
        const value = clone(walk(current, from, index));
        if (path.length === 0) {
          current = value;
        } else {
          insertValue(current, path, value, index);
        }
        break;
      }

      case "test": {
        const tokens = parsePointer(op.path, index);
        const actual = walk(current, tokens, index);
        if (!deepEqual(actual, op.value)) {
          throw fail(index, "the test does not match the document");
        }
        break;
      }

      default:
        throw fail(index, "unsupported operation");
    }
  }

  return current;
}
