/**
 * A JSON document.
 */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

/**
 * A single edit operation.
 */
export type Operation =
  | { op: "add"; path: string; value: Json }
  | { op: "remove"; path: string }
  | { op: "replace"; path: string; value: Json }
  | { op: "move"; from: string; path: string }
  | { op: "copy"; from: string; path: string }
  | { op: "test"; path: string; value: Json };

/** A JSON object. */
type ObjectValue = { [key: string]: Json };

/**
 * Thrown when a patch cannot be applied. `index` is the zero-based position
 * of the offending operation in the list of operations.
 */
export class PatchError extends Error {
  index: number;

  constructor(message: string, index: number) {
    super(message);
    this.name = "PatchError";
    this.index = index;
  }
}

/** Internal signal that one operation refused to run. */
class OperationFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OperationFailed";
  }
}

/** Decoded tokens that may never be addressed. */
const FORBIDDEN_TOKENS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

/** `0`, or digits that do not start with `0`. */
const ARRAY_INDEX = /^(?:0|[1-9][0-9]*)$/;

const OPERATION_NAMES: ReadonlySet<string> = new Set([
  "add",
  "remove",
  "replace",
  "move",
  "copy",
  "test",
]);

const hasOwnProperty = Object.prototype.hasOwnProperty;

/**
 * Applies every operation, in order, to a deep copy of `doc` and returns the
 * edited copy. Neither `doc` nor `ops` is ever modified, and the result shares
 * no object or array with either.
 */
export function applyPatch(doc: Json, ops: Operation[]): Json {
  let current: Json = deepCopy(doc);

  for (let index = 0; index < ops.length; index += 1) {
    try {
      current = applyOne(current, ops[index]);
    } catch (error) {
      if (error instanceof OperationFailed) {
        throw new PatchError(error.message, index);
      }
      throw error;
    }
  }

  return current;
}

/* ------------------------------------------------------------------ *
 * Operations
 * ------------------------------------------------------------------ */

function applyOne(doc: Json, op: Operation): Json {
  if (!isOperation(op)) {
    throw new OperationFailed("unknown operation");
  }

  switch (op.op) {
    case "add": {
      const tokens = tokensOf(op.path, "path");
      const value = deepCopy(op.value);
      if (tokens.length === 0) {
        // The whole document becomes the value.
        return value;
      }
      addValue(parentOf(doc, tokens), lastToken(tokens), value);
      return doc;
    }

    case "remove": {
      const tokens = tokensOf(op.path, "path");
      if (tokens.length === 0) {
        throw new OperationFailed("the whole document cannot be removed");
      }
      removeValue(parentOf(doc, tokens), lastToken(tokens));
      return doc;
    }

    case "replace": {
      const tokens = tokensOf(op.path, "path");
      const value = deepCopy(op.value);
      if (tokens.length === 0) {
        return value;
      }
      replaceValue(parentOf(doc, tokens), lastToken(tokens), value);
      return doc;
    }

    case "move": {
      const from = tokensOf(op.from, "from");
      const path = tokensOf(op.path, "path");
      const value = valueAt(doc, from);
      if (sameTokens(from, path)) {
        return doc;
      }
      if (isPrefixOf(from, path)) {
        throw new OperationFailed("cannot move a value into its own child");
      }
      removePointer(doc, from);
      if (path.length === 0) {
        // The whole document becomes the moved value.
        return value;
      }
      addValue(parentOf(doc, path), lastToken(path), value);
      return doc;
    }

    case "copy": {
      const from = tokensOf(op.from, "from");
      const path = tokensOf(op.path, "path");
      const value = deepCopy(valueAt(doc, from));
      if (path.length === 0) {
        return value;
      }
      addValue(parentOf(doc, path), lastToken(path), value);
      return doc;
    }

    case "test": {
      const tokens = tokensOf(op.path, "path");
      if (!deepEquals(valueAt(doc, tokens), op.value)) {
        throw new OperationFailed("the tested value does not match");
      }
      return doc;
    }

    default:
      throw new OperationFailed("unknown operation");
  }
}

function isOperation(value: unknown): value is Operation {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const name = (value as { op?: unknown }).op;
  return typeof name === "string" && OPERATION_NAMES.has(name);
}

/** Removes the value addressed by a full pointer. */
function removePointer(doc: Json, tokens: string[]): void {
  if (tokens.length === 0) {
    throw new OperationFailed("the whole document cannot be removed");
  }
  removeValue(parentOf(doc, tokens), lastToken(tokens));
}

/* ------------------------------------------------------------------ *
 * Pointers
 * ------------------------------------------------------------------ */

/** Returns the decoded tokens, or `null` when the pointer is invalid. */
function parsePointer(pointer: string): string[] | null {
  if (typeof pointer !== "string") {
    return null;
  }
  if (pointer === "") {
    return [];
  }
  if (!pointer.startsWith("/")) {
    return null;
  }

  const tokens: string[] = [];
  for (const raw of pointer.slice(1).split("/")) {
    const token = decodeToken(raw);
    if (token === null || FORBIDDEN_TOKENS.has(token)) {
      return null;
    }
    tokens.push(token);
  }
  return tokens;
}

function tokensOf(pointer: string, label: string): string[] {
  const tokens = parsePointer(pointer);
  if (tokens === null) {
    throw new OperationFailed(`invalid ${label} pointer`);
  }
  return tokens;
}

/** `~1` is decoded to `/` and `~0` to `~`; any other `~` is invalid. */
function decodeToken(token: string): string | null {
  if (!token.includes("~")) {
    return token;
  }
  let decoded = "";
  for (let i = 0; i < token.length; i += 1) {
    const char = token[i];
    if (char !== "~") {
      decoded += char;
      continue;
    }
    const escape = token[i + 1];
    if (escape === "0") {
      decoded += "~";
      i += 1;
    } else if (escape === "1") {
      decoded += "/";
      i += 1;
    } else {
      return null;
    }
  }
  return decoded;
}

/* ------------------------------------------------------------------ *
 * Navigation
 * ------------------------------------------------------------------ */

function isObject(value: Json): value is ObjectValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasKey(target: ObjectValue, key: string): boolean {
  return hasOwnProperty.call(target, key);
}

/** Follows a single token, throwing when the child does not exist. */
function childOf(container: Json, token: string): Json {
  if (Array.isArray(container)) {
    if (!ARRAY_INDEX.test(token)) {
      throw new OperationFailed(`"${token}" is not an array index`);
    }
    const index = Number(token);
    if (index >= container.length) {
      throw new OperationFailed(`array index ${index} does not exist`);
    }
    return container[index];
  }
  if (isObject(container) && hasKey(container, token)) {
    return container[token];
  }
  throw new OperationFailed(`"${token}" is not a child of this value`);
}

/** The container holding the last token; every earlier token must exist. */
function parentOf(doc: Json, tokens: string[]): Json {
  let current = doc;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    current = childOf(current, tokens[i]);
  }
  return current;
}

/** The value a full pointer addresses. */
function valueAt(doc: Json, tokens: string[]): Json {
  let current = doc;
  for (const token of tokens) {
    current = childOf(current, token);
  }
  return current;
}

/* ------------------------------------------------------------------ *
 * Mutators
 * ------------------------------------------------------------------ */

function addValue(parent: Json, token: string, value: Json): void {
  if (Array.isArray(parent)) {
    if (token === "-") {
      parent.push(value);
      return;
    }
    if (!ARRAY_INDEX.test(token)) {
      throw new OperationFailed(`"${token}" is not an array index or "-"`);
    }
    const index = Number(token);
    if (index > parent.length) {
      throw new OperationFailed(`array index ${index} is out of bounds`);
    }
    parent.splice(index, 0, value);
    return;
  }
  if (isObject(parent)) {
    parent[token] = value;
    return;
  }
  throw new OperationFailed("cannot add to a value that has no children");
}

function replaceValue(
  parent: Json,
  token: string,
  value: Json,
): void {
  if (Array.isArray(parent)) {
    if (!ARRAY_INDEX.test(token)) {
      throw new OperationFailed(`"${token}" is not an array index`);
    }
    const index = Number(token);
    if (index >= parent.length) {
      throw new OperationFailed(`array index ${index} does not exist`);
    }
    parent[index] = value;
    return;
  }
  if (isObject(parent)) {
    if (!hasKey(parent, token)) {
      throw new OperationFailed(`object has no key "${token}"`);
    }
    parent[token] = value;
    return;
  }
  throw new OperationFailed("cannot replace inside a value with no children");
}

function removeValue(parent: Json, token: string): void {
  if (Array.isArray(parent)) {
    if (!ARRAY_INDEX.test(token)) {
      throw new OperationFailed(`"${token}" is not an array index`);
    }
    const index = Number(token);
    if (index >= parent.length) {
      throw new OperationFailed(`array index ${index} does not exist`);
    }
    parent.splice(index, 1);
    return;
  }
  if (isObject(parent)) {
    if (!hasKey(parent, token)) {
      throw new OperationFailed(`object has no key "${token}"`);
    }
    // The cast lets `delete` be used on an index signature.
    delete (parent as Record<string, Json | undefined>)[token];
    return;
  }
  throw new OperationFailed("cannot remove from a value with no children");
}

/* ------------------------------------------------------------------ *
 * Helpers
 * ------------------------------------------------------------------ */

function deepCopy(value: Json): Json {
  if (Array.isArray(value)) {
    return value.map((item) => deepCopy(item));
  }
  if (isObject(value)) {
    const copy: ObjectValue = {};
    for (const key of Object.keys(value)) {
      // `define` rather than assignment, so an own "__proto__" key survives.
      Object.defineProperty(copy, key, {
        value: deepCopy(value[key]),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  }
  return value;
}

function deepEquals(a: Json, b: Json): boolean {
  if (a === b) {
    return true;
  }
  const aIsArray = Array.isArray(a);
  const bIsArray = Array.isArray(b);
  if (aIsArray !== bIsArray) {
    return false;
  }
  if (aIsArray) {
    if (a.length !== (b as Json[]).length) {
      return false;
    }
    return a.every((item, i) => deepEquals(item, (b as Json[])[i]));
  }
  if (!isObject(a) || !isObject(b)) {
    return false;
  }
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(b).length) {
    return false;
  }
  return aKeys.every(
    (key) => hasKey(b, key) && deepEquals(a[key], b[key]),
  );
}

function lastToken(tokens: string[]): string {
  return tokens[tokens.length - 1];
}

function sameTokens(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((token, i) => token === b[i]);
}

/** True when `prefix` are the first tokens of `tokens` and there are more. */
function isPrefixOf(prefix: string[], tokens: string[]): boolean {
  if (prefix.length >= tokens.length) {
    return false;
  }
  return prefix.every((token, i) => token === tokens[i]);
}
