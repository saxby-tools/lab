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

export function applyPatch(doc: Json, ops: Operation[]): Json {
  let result: Json = deepCopy(doc);
  for (let i = 0; i < ops.length; i++) {
    result = applyOp(result, ops[i], i);
  }
  return result;
}

// ─── Deep copy / equality ────────────────────────────────────────────

function deepCopy(val: Json): Json {
  if (val === null || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map((v) => deepCopy(v));
  const obj: { [key: string]: Json } = {};
  for (const key of Object.keys(val)) {
    obj[key] = deepCopy(val[key]);
  }
  return obj;
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || typeof a !== "object") return false;
  if (b === null || typeof b !== "object") return false;
  const aIsArr = Array.isArray(a);
  const bIsArr = Array.isArray(b);
  if (aIsArr !== bIsArr) return false;
  if (aIsArr && bIsArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aObj = a as { [key: string]: Json };
  const bObj = b as { [key: string]: Json };
  const keysA = Object.keys(aObj);
  const keysB = Object.keys(bObj);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(bObj, key)) return false;
    if (!deepEqual(aObj[key], bObj[key])) return false;
  }
  return true;
}

// ─── Pointer parsing & navigation ────────────────────────────────────

function decodeToken(raw: string, opIndex: number): string {
  let result = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "~") {
      if (i + 1 >= raw.length) {
        throw new PatchError("Invalid escape: trailing ~", opIndex);
      }
      const next = raw[i + 1];
      if (next === "1") {
        result += "/";
        i++;
      } else if (next === "0") {
        result += "~";
        i++;
      } else {
        throw new PatchError(`Invalid escape: ~${next}`, opIndex);
      }
    } else {
      result += raw[i];
    }
  }
  return result;
}

function parsePointer(pointer: string, opIndex: number): string[] {
  if (pointer === "") return [];
  if (pointer[0] !== "/") {
    throw new PatchError("Pointer must start with /", opIndex);
  }
  const parts = pointer.slice(1).split("/");
  const tokens: string[] = [];
  for (const part of parts) {
    const decoded = decodeToken(part, opIndex);
    if (
      decoded === "__proto__" ||
      decoded === "constructor" ||
      decoded === "prototype"
    ) {
      throw new PatchError(`Forbidden pointer token: ${decoded}`, opIndex);
    }
    tokens.push(decoded);
  }
  return tokens;
}

function parseIndex(token: string): number | null {
  if (token === "0") return 0;
  if (/^[1-9]\d*$/.test(token)) return parseInt(token, 10);
  return null;
}

/** Navigate every token; all must exist. "-" is rejected. */
function resolvePath(doc: Json, tokens: string[], opIndex: number): Json {
  let cur: Json = doc;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === "-") {
      throw new PatchError("'-' not valid here", opIndex);
    }
    cur = descend(cur, token, opIndex);
  }
  return cur;
}

function descend(cur: Json, token: string, opIndex: number): Json {
  if (Array.isArray(cur)) {
    const idx = parseIndex(token);
    if (idx === null) {
      throw new PatchError(`'${token}' is not a valid array index`, opIndex);
    }
    if (idx >= cur.length) {
      throw new PatchError(`Index ${token} out of bounds`, opIndex);
    }
    return cur[idx];
  }
  if (cur !== null && typeof cur === "object") {
    if (!Object.prototype.hasOwnProperty.call(cur, token)) {
      throw new PatchError(`Key '${token}' not found`, opIndex);
    }
    return (cur as Record<string, Json>)[token];
  }
  throw new PatchError(
    `Cannot descend into ${cur === null ? "null" : typeof cur}`,
    opIndex,
  );
}

/** Navigate all tokens except the last; returns [parent, lastToken]. */
function resolveParent(
  doc: Json,
  tokens: string[],
  opIndex: number,
): [Json, string] {
  if (tokens.length === 0) {
    throw new PatchError("Cannot get parent of root", opIndex);
  }
  let cur: Json = doc;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    if (token === "-") {
      throw new PatchError("'-' not valid as intermediate token", opIndex);
    }
    cur = descend(cur, token, opIndex);
  }
  return [cur, tokens[tokens.length - 1]];
}

// ─── Mutating helpers (operate on the working copy) ─────────────────

function performAdd(
  doc: Json,
  tokens: string[],
  value: Json,
  opIndex: number,
): Json {
  if (tokens.length === 0) return value;
  const [parent, last] = resolveParent(doc, tokens, opIndex);
  if (Array.isArray(parent)) {
    if (last === "-") {
      parent.push(value);
      return doc;
    }
    const idx = parseIndex(last);
    if (idx === null) {
      throw new PatchError(`'${last}' is not a valid array index for add`, opIndex);
    }
    if (idx > parent.length) {
      throw new PatchError(`Index ${last} exceeds array length`, opIndex);
    }
    parent.splice(idx, 0, value);
    return doc;
  }
  if (parent !== null && typeof parent === "object") {
    (parent as Record<string, Json>)[last] = value;
    return doc;
  }
  throw new PatchError(
    `Cannot add into ${parent === null ? "null" : typeof parent}`,
    opIndex,
  );
}

function performRemove(doc: Json, tokens: string[], opIndex: number): void {
  const [parent, last] = resolveParent(doc, tokens, opIndex);
  if (Array.isArray(parent)) {
    const idx = parseIndex(last);
    if (idx === null) {
      throw new PatchError(`'${last}' is not a valid array index for remove`, opIndex);
    }
    if (idx >= parent.length) {
      throw new PatchError(`Index ${last} out of bounds for remove`, opIndex);
    }
    parent.splice(idx, 1);
    return;
  }
  if (parent !== null && typeof parent === "object") {
    if (!Object.prototype.hasOwnProperty.call(parent, last)) {
      throw new PatchError(`Key '${last}' not found for remove`, opIndex);
    }
    delete (parent as Record<string, Json>)[last];
    return;
  }
  throw new PatchError(
    `Cannot remove from ${parent === null ? "null" : typeof parent}`,
    opIndex,
  );
}

// ─── Token comparison ────────────────────────────────────────────────

function tokensEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isProperPrefix(prefix: string[], full: string[]): boolean {
  if (prefix.length >= full.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (prefix[i] !== full[i]) return false;
  }
  return true;
}

// ─── Operation dispatch ──────────────────────────────────────────────

function applyOp(doc: Json, op: Operation, index: number): Json {
  switch (op.op) {
    case "add": {
      const tokens = parsePointer(op.path, index);
      const val = deepCopy(op.value);
      return performAdd(doc, tokens, val, index);
    }

    case "remove": {
      const tokens = parsePointer(op.path, index);
      if (tokens.length === 0) {
        throw new PatchError("Cannot remove root", index);
      }
      // verify existence
      resolvePath(doc, tokens, index);
      performRemove(doc, tokens, index);
      return doc;
    }

    case "replace": {
      const tokens = parsePointer(op.path, index);
      const val = deepCopy(op.value);
      if (tokens.length === 0) return val;
      // verify existence
      resolvePath(doc, tokens, index);
      const [parent, last] = resolveParent(doc, tokens, index);
      if (Array.isArray(parent)) {
        const idx = parseIndex(last);
        if (idx === null || idx >= parent.length) {
          throw new PatchError(
            `Index '${last}' not valid for replace`,
            index,
          );
        }
        parent[idx] = val;
      } else if (parent !== null && typeof parent === "object") {
        (parent as Record<string, Json>)[last] = val;
      } else {
        throw new PatchError(
          `Cannot replace in ${parent === null ? "null" : typeof parent}`,
          index,
        );
      }
      return doc;
    }

    case "move": {
      const fromTokens = parsePointer(op.from, index);
      const pathTokens = parsePointer(op.path, index);
      // from must exist
      const fromValue = resolvePath(doc, fromTokens, index);
      // same tokens → no-op
      if (tokensEqual(fromTokens, pathTokens)) return doc;
      // path inside from → fail
      if (isProperPrefix(fromTokens, pathTokens)) {
        throw new PatchError("Cannot move a value into its own child", index);
      }
      // deep-copy the value, remove it, then add at path
      const value = deepCopy(fromValue);
      performRemove(doc, fromTokens, index);
      return performAdd(doc, pathTokens, value, index);
    }

    case "copy": {
      const fromTokens = parsePointer(op.from, index);
      const pathTokens = parsePointer(op.path, index);
      const fromValue = resolvePath(doc, fromTokens, index);
      const value = deepCopy(fromValue);
      return performAdd(doc, pathTokens, value, index);
    }

    case "test": {
      const tokens = parsePointer(op.path, index);
      const actual = resolvePath(doc, tokens, index);
      if (!deepEqual(actual, op.value)) {
        throw new PatchError("Test assertion failed", index);
      }
      return doc;
    }

    default:
      throw new PatchError(
        `Unknown operation: ${(op as { op: unknown }).op}`,
        index,
      );
  }
}
