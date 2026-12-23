```ts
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
  let working: Json = deepClone(doc);

  for (let i = 0; i < ops.length; i++) {
    const op = ops[i];
    switch (op.op) {
      case "add":
        working = doAdd(working, op.path, op.value, i);
        break;
      case "remove":
        working = doRemove(working, op.path, i);
        break;
      case "replace":
        working = doReplace(working, op.path, op.value, i);
        break;
      case "move":
        working = doMove(working, op.from, op.path, i);
        break;
      case "copy":
        working = doCopy(working, op.from, op.path, i);
        break;
      case "test":
        doTest(working, op.path, op.value, i);
        break;
      default:
        throw new PatchError(`Unknown op: ${(op as { op: string }).op}`, i);
    }
  }

  return working;
}

// ---------- helpers ----------

function deepClone(value: Json): Json {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((v) => deepClone(v));
  }
  const result: { [key: string]: Json } = Object.create(null);
  const obj = value as { [key: string]: Json };
  for (const key of Object.keys(obj)) {
    result[key] = deepClone(obj[key]);
  }
  return result;
}

function deepEqual(a: Json, b: Json): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== typeof b) return false;