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

// ── deep clone ────────────────────────────────────────────────────────

function deepClone(v: Json): Json {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(deepClone);
  const out: Record<string, Json> = Object.create(null);
  for (const k of Object.keys(v as Record<string, Json>)) {
    const d = Object.getOwnPropertyDescriptor(v, k);
    if (d !== undefined) out[k] = deepClone(d.value as Json);
  }
  return out;
}

// ── deep equality ─────────────────────────────────────────────────────

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object") return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr) {
    const arrA = a as Json[], arrB = b as Json[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i++)
      if (!deepEqual(arrA[i], arrB[i])) return false;
    return true;
  }
  const oA = a as Record<string, Json>;
  const oB = b as Record<string, Json>;
  const kA = Object.keys(oA);
  const kB = Object.keys(oB);
  if (kA.length !== kB.length) return false;
  for (const k of kA) {
    const dA = Object.getOwnPropertyDescriptor(oA, k);
    const dB = Object.getOwnPropertyDescriptor(oB, k);
    if (dA === undefined || dB === undefined) return false;
    if (!deepEqual(dA.value as Json, dB.value as Json)) return false;
  }
  return true;
}

// ── pointer parsing ───────────────────────────────────────────────────

function parsePointer(ptr: string): string[] {
  if (ptr === "") return [];
  if (ptr[0] !== "/") throw new Error("pointer must start with /");
  const raw = ptr.slice(1).split("/");
  const tokens: string[] = [];
  for (const r of raw) {
    // two-pass decode: ~1 → / first, then ~0 → ~, using sentinels
    let d = r.replace(/~1/g, "\x01").replace(/~0/g, "\x02");
    if (d.includes("~")) throw new Error("invalid escape in pointer");
    d = d.replace(/\x01/g, "/").replace(/\x02/g, "~");
    if (
      d === "__proto__" || d === "constructor" || d === "prototype"
    )
      throw new Error("forbidden token: " + d);
    tokens.push(d);
  }
  return tokens;
}

// ── array-index validation ────────────────────────────────────────────

function validIdx(s: string): boolean {
  if (s.length === 0) return false;
  if (s === "0") return true;
  if (s[0] === "0") return false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 48 || c > 57) return false;
  }
  return true;
}

// ── navigation ────────────────────────────────────────────────────────

function step(cur: Json, tok: string): Json {
  if (cur === null || typeof cur !== "object")
    throw new Error("cannot descend into " + typeof cur);
  if (Array.isArray(cur)) {
    if (tok === "-") throw new Error("'-' not a valid index");
    if (!validIdx(tok)) throw new Error("bad index: " + tok);
    const i = Number.parseInt(tok, 10);
    if (i >= cur.length) throw new Error("index out of bounds");
    return cur[i];
  }
  const obj = cur as Record<string, Json>;
  if (!Object.prototype.hasOwnProperty.call(obj, tok))
    throw new Error("no key " + JSON.stringify(tok));
  return (Object.getOwnPropertyDescriptor(obj, tok) as PropertyDescriptor).value as Json;
}

function navigate(root: Json, tokens: string[]): Json {
  let cur: Json = root;
  for (const t of tokens) cur = step(cur, t);
  return cur;
}

function navigateParent(root: Json, tokens: string[]): [Json, string] {
  if (tokens.length === 0) throw new Error("no parent for root");
  let cur: Json = root;
  for (let i = 0; i < tokens.length - 1; i++) cur = step(cur, tokens[i]);
  return [cur, tokens[tokens.length - 1]];
}

// ── token helpers ─────────────────────────────────────────────────────

function sameTokens(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isStrictPrefix(pfx: string[], full: string[]): boolean {
  if (pfx.length >= full.length) return false;
  for (let i = 0; i < pfx.length; i++) if (pfx[i] !== full[i]) return false;
  return true;
}

// ── operation helpers ─────────────────────────────────────────────────

function doAdd(root: Json, tokens: string[], value: Json): Json {
  const val = deepClone(value);
  if (tokens.length === 0) return val;
  const [parent, last] = navigateParent(root, tokens);
  if (Array.isArray(parent)) {
    let idx: number;
    if (last === "-") {
      idx = parent.length;
    } else {
      if (!validIdx(last)) throw new Error("bad index: " + last);
      idx = Number.parseInt(last, 10);
      if (idx > parent.length) throw new Error("index out of bounds for add");
    }
    parent.splice(idx, 0, val);
    return root;
  }
  if (parent !== null && typeof parent === "object") {
    (parent as Record<string, Json>)[last] = val;
    return root;
  }
  throw new Error("parent is not a container");
}

function doRemove(root: Json, tokens: string[]): void {
  if (tokens.length === 0) throw new Error("cannot remove root");
  const [parent, last] = navigateParent(root, tokens);
  if (Array.isArray(parent)) {
    if (last === "-") throw new Error("'-' not valid for remove");
    if (!validIdx(last)) throw new Error("bad index: " + last);
    const idx = Number.parseInt(last, 10);
    if (idx >= parent.length) throw new Error("index out of bounds");
    parent.splice(idx, 1);
    return;
  }
  if (parent !== null && typeof parent === "object") {
    const obj = parent as Record<string, Json>;
    if (!Object.prototype.hasOwnProperty.call(obj, last))
      throw new Error("no key " + JSON.stringify(last));
    delete obj[last];
    return;
  }
  throw new Error("parent is not a container");
}

function doReplace(root: Json, tokens: string[], value: Json): Json {
  const val = deepClone(value);
  if (tokens.length === 0) return val;
  const [parent, last] = navigateParent(root, tokens);
  if (Array.isArray(parent)) {
    if (last === "-") throw new Error("'-' not valid for replace");
    if (!validIdx(last)) throw new Error("bad index: " + last);
    const idx = Number.parseInt(last, 10);
    if (idx >= parent.length) throw new Error("index out of bounds");
    parent[idx] = val;
    return root;
  }
  if (parent !== null && typeof parent === "object") {
    const obj = parent as Record<string, Json>;
    if (!Object.prototype.hasOwnProperty.call(obj, last))
      throw new Error("no key " + JSON.stringify(last));
    obj[last] = val;
    return root;
  }
  throw new Error("parent is not a container");
}

// ── main entry ────────────────────────────────────────────────────────

export function applyPatch(doc: Json, ops: Operation[]): Json {
  let result: Json = deepClone(doc);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    try {
      switch (op.op) {
        case "add":
          result = doAdd(result, parsePointer(op.path), op.value);
          break;

        case "remove":
          doRemove(result, parsePointer(op.path));
          break;

        case "replace":
          result = doReplace(result, parsePointer(op.path), op.value);
          break;

        case "move": {
          const fromToks = parsePointer(op.from);
          const pathToks = parsePointer(op.path);

          // from must exist
          const fromVal = navigate(result, fromToks);

          // identical tokens → no-op (from already verified to exist)
          if (sameTokens(fromToks, pathToks)) break;

          // path must not be inside from
          if (isStrictPrefix(fromToks, pathToks))
            throw new Error("cannot move into a descendant");

          // remove then add in the post-removal document
          doRemove(result, fromToks);
          result = doAdd(result, pathToks, fromVal);
          break;
        }

        case "copy": {
          const fromVal = navigate(result, parsePointer(op.from));
          result = doAdd(result, parsePointer(op.path), fromVal);
          break;
        }

        case "test": {
          const actual = navigate(result, parsePointer(op.path));
          if (!deepEqual(actual, op.value))
            throw new Error("test failed");
          break;
        }

        default:
          throw new Error("unknown op: " + String((op as { op: unknown }).op));
      }
    } catch (e: unknown) {
      throw new PatchError(
        e instanceof Error ? e.message : String(e),
        i,
      );
    }
  }

  return result;
}
