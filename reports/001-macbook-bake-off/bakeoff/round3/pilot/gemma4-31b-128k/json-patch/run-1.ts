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
    this.index = index;
    this.name = "PatchError";
  }
}

/**
 * Deeply clones a JSON value to ensure no shared references.
 */
function deepClone(val: Json): Json {
  if (val === null || typeof val !== "object") {
    return val;
  }
  if (Array.isArray(val)) {
    return val.map((item) => deepClone(item));
  }
  const obj: { [key: string]: Json } = {};
  for (const key in val) {
    if (Object.prototype.hasOwnProperty.call(val, key)) {
      obj[key] = deepClone(val[key]);
    }
  }
  return obj;
}

/**
 * Performs a deep equality check between two JSON values.
 */
function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key) || !deepEqual(a[key], b[key])) {
      return false;
    }
  }
  return true;
}

/**
 * Parses a JSON pointer into tokens and validates it.
 */
function parsePath(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new Error("Path must start with /");

  const segments = path.slice(1).split("/");
  const tokens: string[] = [];

  for (const segment of segments) {
    // Validate that all ~ are followed by 0 or 1
    for (let i = 0; i < segment.length; i++) {
      if (segment[i] === "~") {
        if (i + 1 >= segment.length || (segment[i + 1] !== "0" && segment[i + 1] !== "1")) {
          throw new Error("Invalid pointer encoding");
        }
      }
    }
    // Decode ~1 first, then ~0
    const decoded = segment.split("~1").join("/").split("~0").join("~");

    if (
      decoded === "__proto__" ||
      decoded === "constructor" ||
      decoded === "prototype"
    ) {
      throw new Error("Forbidden pointer token");
    }
    tokens.push(decoded);
  }
  return tokens;
}

/**
 * Validates if a token is a valid array index.
 */
function isValidArrayIndex(token: string): boolean {
  if (token === "0") return true;
  if (/^[1-9][0-9]*$/.test(token)) return true;
  return false;
}

/**
 * Navigates the document to the parent of the target path.
 */
function navigateToParent(doc: Json, tokens: string[], index: number) {
  let current: any = doc;
  for (let i = 0; i < tokens.length - 1; i++) {
    const token = tokens[i];
    if (current === null || typeof current !== "object") {
      throw new PatchError(`Path does not exist at token ${token}`, index);
    }
    if (Array.isArray(current)) {
      if (!isValidArrayIndex(token)) {
        throw new PatchError(`Invalid array index ${token}`, index);
      }
      const idx = parseInt(token, 10);
      if (idx < 0 || idx >= current.length) {
        throw new PatchError(`Index ${token} out of bounds`, index);
      }
      current = current[idx];
    } else {
      if (!Object.prototype.hasOwnProperty.call(current, token)) {
        throw new PatchError(`Property ${token} does not exist`, index);
      }
      current = current[token];
    }
  }
  return { parent: current, lastToken: tokens[tokens.length - 1] };
}

export function applyPatch(doc: Json, ops: Operation[]): Json {
  let root = deepClone(doc);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    try {
      if (op.op === "add") {
        const tokens = parsePath(op.path);
        if (tokens.length === 0) {
          root = deepClone(op.value);
        } else {
          const { parent, lastToken } = navigateToParent(root, tokens, i);
          const val = deepClone(op.value);
          if (Array.isArray(parent)) {
            if (lastToken === "-") {
              parent.push(val);
            } else if (isValidArrayIndex(lastToken)) {
              const idx = parseInt(lastToken, 10);
              if (idx > parent.length) throw new Error("Index out of bounds");
              parent.splice(idx, 0, val);
            } else {
              throw new Error("Invalid array index");
            }
          } else if (parent !== null && typeof parent === "object") {
            parent[lastToken] = val;
          } else {
            throw new Error("Parent is not an object or array");
          }
        }
      } else if (op.op === "remove") {
        const tokens = parsePath(op.path);
        if (tokens.length === 0) throw new Error("Cannot remove root");
        const { parent, lastToken } = navigateToParent(root, tokens, i);
        if (Array.isArray(parent)) {
          if (!isValidArrayIndex(lastToken)) throw new Error("Invalid array index");
          const idx = parseInt(lastToken, 10);
          if (idx < 0 || idx >= parent.length) throw new Error("Index out of bounds");
          parent.splice(idx, 1);
        } else if (parent !== null && typeof parent === "object") {
          if (!Object.prototype.hasOwnProperty.call(parent, lastToken)) {
            throw new Error("Property does not exist");
          }
          delete parent[lastToken];
        } else {
          throw new Error("Parent is not an object or array");
        }
      } else if (op.op === "replace") {
        const tokens = parsePath(op.path);
        if (tokens.length === 0) {
          root = deepClone(op.value);
        } else {
          const { parent, lastToken } = navigateToParent(root, tokens, i);
          const val = deepClone(op.value);
          if (Array.isArray(parent)) {
            if (!isValidArrayIndex(lastToken)) throw new Error("Invalid array index");
            const idx = parseInt(lastToken, 10);
            if (idx < 0 || idx >= parent.length) throw new Error("Index out of bounds");
            parent[idx] = val;
          } else if (parent !== null && typeof parent === "object") {
            if (!Object.prototype.hasOwnProperty.call(parent, lastToken)) {
              throw new Error("Property does not exist");
            }
            parent[lastToken] = val;
          } else {
            throw new Error("Parent is not an object or array");
          }
        }
      } else if (op.op === "move" || op.op === "copy") {
        const fromTokens = parsePath(op.from);
        const pathTokens = parsePath(op.path);

        // Resolve from value
        let fromVal: Json;
        if (fromTokens.length === 0) {
          fromVal = deepClone(root);
        } else {
          const { parent, lastToken } = navigateToParent(root, fromTokens, i);
          if (Array.isArray(parent)) {
            if (!isValidArrayIndex(lastToken)) throw new Error("Invalid array index");
            const idx = parseInt(lastToken, 10);
            if (idx < 0 || idx >= parent.length) throw new Error("Index out of bounds");
            fromVal = deepClone(parent[idx]);
          } else if (parent !== null && typeof parent === "object") {
            if (!Object.prototype.hasOwnProperty.call(parent, lastToken)) {
              throw new Error("Property does not exist");
            }
            fromVal = deepClone(parent[lastToken]);
          } else {
            throw new Error("Path does not exist");
          }
        }

        if (op.op === "move") {
          if (fromTokens.length === pathTokens.length &&
              fromTokens.every((t, idx) => t === pathTokens[idx])) {
            // Nothing changes, but from must exist (already checked)
            continue;
          }
          if (pathTokens.length > fromTokens.length &&
              fromTokens.every((t, idx) => t === pathTokens[idx])) {
            throw new Error("Cannot move a value into its own child");
          }

          // Remove from
          if (fromTokens.length === 0) {
            // In standard JSON Patch, moving the root is generally not allowed or handled specifically
            // But following the "remove then add" logic:
            root = null; // This is a simplification; moving root is rare.
          } else {
            const { parent, lastToken } = navigateToParent(root, fromTokens, i);
            if (Array.isArray(parent)) {
              const idx = parseInt(lastToken, 10);
              parent.splice(idx, 1);
            } else {
              delete parent[lastToken];
            }
          }
        }

        // Add to path
        if (pathTokens.length === 0) {
          root = fromVal;
        } else {
          const { parent, lastToken } = navigateToParent(root, pathTokens, i);
          if (Array.isArray(parent)) {
            if (lastToken === "-") {
              parent.push(fromVal);
            } else if (isValidArrayIndex(lastToken)) {
              const idx = parseInt(lastToken, 10);
              if (idx > parent.length) throw new Error("Index out of bounds");
              parent.splice(idx, 0, fromVal);
            } else {
              throw new Error("Invalid array index");
            }
          } else if (parent !== null && typeof parent === "object") {
            parent[lastToken] = fromVal;
          } else {
            throw new Error("Parent not found");
          }
        }
      } else if (op.op === "test") {
        const tokens = parsePath(op.path);
        let currentVal: Json;
        if (tokens.length === 0) {
          currentVal = root;
        } else {
          const { parent, lastToken } = navigateToParent(root, tokens, i);
          if (Array.isArray(parent)) {
            if (!isValidArrayIndex(lastToken)) throw new Error("Invalid index");
            const idx = parseInt(lastToken, 10);
            if (idx < 0 || idx >= parent.length) throw new Error("Index out of bounds");
            currentVal = parent[idx];
          } else if (parent !== null && typeof parent === "object") {
            if (!Object.prototype.hasOwnProperty.call(parent, lastToken)) {
              throw new Error("Property does not exist");
            }
            currentVal = parent[lastToken];
          } else {
            throw new Error("Path does not exist");
          }
        }
        if (!deepEqual(currentVal, op.value)) {
          throw new Error("Test failed");
        }
      } else {
        throw new Error(`Unknown operation: ${op.op}`);
      }
    } catch (e) {
      if (e instanceof PatchError) throw e;
      throw new PatchError(e instanceof Error ? e.message : String(e), i);
    }
  }

  return root;
}
