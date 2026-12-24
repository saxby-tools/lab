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

/* ---------- helpers ---------- */

const MISSING = Symbol("MISSING");

function deepClone(v: Json): Json {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map((item) => deepClone(item));
  const r: Record<string, Json> = {};
  for (const k of Object.keys(v as Record<string, Json>)) {
    r[k] = deepClone((v as Record<string, Json>)[k]);
  }
  return r;
}

function deepEquals(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (typeof a !== "object") return a === b;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr && bArr) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEquals(a[i], b[i])) return false;
    }
    return true;
  }
  const ao = a as Record<string, Json>;
  const bo = b as Record<string, Json>;
  const ak = Object.keys(ao);
  const bk = Object.keys(bo);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false;
    if (!deepEquals(ao[k], bo[k])) return false;
  }
  return true;
}

/* ---------- pointer parsing ---------- */

function decodeToken(raw: string): string | null {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "~") {
      if (i + 1 >= raw.length) return null;
      const c = raw[i + 1];
      if (c === "1") { out += "/"; i++; }
      else if (c === "0") { out += "~"; i++; }
      else return null;
    } else {
      out += raw[i];
    }
  }
  return out;
}

function parsePointer(p: string): string[] | null {
  if (p === "") return [];
  if (p[0] !== "/") return null;
  const parts = p.slice(1).split("/");
  const tokens: string[] = [];
  for (const part of parts) {
    const decoded = decodeToken(part);
    if (decoded === null) return null;
    if (decoded === "__proto__" || decoded === "constructor" || decoded === "prototype")
      return null;
    tokens.push(decoded);
  }
  return tokens;
}

/* ---------- index helpers ---------- */

function isValidIndex(t: string): boolean {
  if (t === "") return false;
  if (t === "0") return true;
  if (t[0] === "0") return false;
  for (let i = 0; i < t.length; i++) {
    if (t[i] < "0" || t[i] > "9") return false;
  }
  return true;
}

/* ---------- navigation ---------- */

function getValueAt(doc: Json, tokens: string[]): Json | typeof MISSING {
  let cur: Json = doc;
  for (const tok of tokens) {
    if (cur === null || typeof cur !== "object") return MISSING;
    if (Array.isArray(cur)) {
      if (!isValidIndex(tok)) return MISSING;
      const idx = parseInt(tok, 10);
      if (idx >= cur.length) return MISSING;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, tok)) return MISSING;
      cur = (cur as Record<string, Json>)[tok];
    }
  }
  return cur;
}

function getNav(
  doc: Json,
  tokens: string[],
): { parent: Json; token: string } | typeof MISSING {
  if (tokens.length === 0) return MISSING;
  let cur: Json = doc;
  for (let i = 0; i < tokens.length - 1; i++) {
    const tok = tokens[i];
    if (cur === null || typeof cur !== "object") return MISSING;
    if (Array.isArray(cur)) {
      if (!isValidIndex(tok)) return MISSING;
      const idx = parseInt(tok, 10);
      if (idx >= cur.length) return MISSING;
      cur = cur[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(cur, tok)) return MISSING;
      cur = (cur as Record<string, Json>)[tok];
    }
  }
  return { parent: cur, token: tokens[tokens.length - 1] };
}

/* ---------- token comparison ---------- */

function sameTokens(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isPrefix(prefix: string[], full: string[]): boolean {
  if (prefix.length > full.length) return false;
  for (let i = 0; i < prefix.length; i++) if (prefix[i] !== full[i]) return false;
  return true;
}

/* ---------- add to parent ---------- */

function addToParent(
  parent: Json,
  token: string,
  value: Json,
  idx: number,
): void {
  if (Array.isArray(parent)) {
    if (token === "-") {
      parent.push(value);
    } else if (isValidIndex(token)) {
      const i = parseInt(token, 10);
      if (i > parent.length) throw new PatchError("Index out of bounds", idx);
      parent.splice(i, 0, value);
    } else {
      throw new PatchError("Invalid array index for add", idx);
    }
  } else if (parent !== null && typeof parent === "object") {
    (parent as Record<string, Json>)[token] = value;
  } else {
    throw new PatchError("Cannot add to non-container", idx);
  }
}

/* ---------- main ---------- */

export function applyPatch(doc: Json, ops: Operation[]): Json {
  let cur: Json = deepClone(doc);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];

    switch (op.op) {
      case "add": {
        const tokens = parsePointer(op.path);
        if (tokens === null) throw new PatchError("Invalid path pointer", i);
        const val = deepClone(op.value);
        if (tokens.length === 0) {
          cur = val;
        } else {
          const nav = getNav(cur, tokens);
          if (nav === MISSING) throw new PatchError("Parent not found", i);
          addToParent(nav.parent, nav.token, val, i);
        }
        break;
      }

      case "remove": {
        const tokens = parsePointer(op.path);
        if (tokens === null) throw new PatchError("Invalid path pointer", i);
        if (tokens.length === 0) throw new PatchError("Cannot remove root", i);
        const nav = getNav(cur, tokens);
        if (nav === MISSING) throw new PatchError("Parent not found", i);
        const { parent, token } = nav;
        if (Array.isArray(parent)) {
          if (!isValidIndex(token)) throw new PatchError("Invalid index for remove", i);
          const idx = parseInt(token, 10);
          if (idx >= parent.length) throw new PatchError("Index out of bounds", i);
          parent.splice(idx, 1);
        } else if (parent !== null && typeof parent === "object") {
          if (!Object.prototype.hasOwnProperty.call(parent, token))
            throw new PatchError("Key not found", i);
          delete (parent as Record<string, Json>)[token];
        } else {
          throw new PatchError("Cannot remove from non-container", i);
        }
        break;
      }

      case "replace": {
        const tokens = parsePointer(op.path);
        if (tokens === null) throw new PatchError("Invalid path pointer", i);
        const val = deepClone(op.value);
        if (tokens.length === 0) {
          cur = val;
        } else {
          if (getValueAt(cur, tokens) === MISSING)
            throw new PatchError("Target not found", i);
          const nav = getNav(cur, tokens);
          if (nav === MISSING) throw new PatchError("Parent not found", i);
          const { parent, token } = nav;
          if (Array.isArray(parent)) {
            parent[parseInt(token, 10)] = val;
          } else {
            (parent as Record<string, Json>)[token] = val;
          }
        }
        break;
      }

      case "move": {
        const fromToks = parsePointer(op.from);
        if (fromToks === null) throw new PatchError("Invalid from pointer", i);
        const pathToks = parsePointer(op.path);
        if (pathToks === null) throw new PatchError("Invalid path pointer", i);

        const fromVal = getValueAt(cur, fromToks);
        if (fromVal === MISSING) throw new PatchError("From not found", i);

        if (sameTokens(fromToks, pathToks)) break;

        if (fromToks.length < pathToks.length && isPrefix(fromToks, pathToks))
          throw new PatchError("Cannot move into own child", i);

        if (fromToks.length === 0)
          throw new PatchError("Cannot move from root", i);

        const fromNav = getNav(cur, fromToks);
        if (fromNav === MISSING) throw new PatchError("From parent not found", i);

        const val = deepClone(fromVal);

        if (Array.isArray(fromNav.parent)) {
          fromNav.parent.splice(parseInt(fromNav.token, 10), 1);
        } else {
          delete (fromNav.parent as Record<string, Json>)[fromNav.token];
        }

        if (pathToks.length === 0) {
          cur = val;
        } else {
          const pathNav = getNav(cur, pathToks);
          if (pathNav === MISSING) throw new PatchError("Path parent not found", i);
          addToParent(pathNav.parent, pathNav.token, val, i);
        }
        break;
      }

      case "copy": {
        const fromToks = parsePointer(op.from);
        if (fromToks === null) throw new PatchError("Invalid from pointer", i);
        const pathToks = parsePointer(op.path);
        if (pathToks === null) throw new PatchError("Invalid path pointer", i);

        const fromVal = getValueAt(cur, fromToks);
        if (fromVal === MISSING) throw new PatchError("From not found", i);

        const val = deepClone(fromVal);

        if (pathToks.length === 0) {
          cur = val;
        } else {
          const pathNav = getNav(cur, pathToks);
          if (pathNav === MISSING) throw new PatchError("Path parent not found", i);
          addToParent(pathNav.parent, pathNav.token, val, i);
        }
        break;
      }

      case "test": {
        const tokens = parsePointer(op.path);
        if (tokens === null) throw new PatchError("Invalid path pointer", i);
        const val = getValueAt(cur, tokens);
        if (val === MISSING || !deepEquals(val, op.value))
          throw new PatchError("Test failed", i);
        break;
      }

      default:
        throw new PatchError("Unknown operation", i);
    }
  }

  return cur;
}
