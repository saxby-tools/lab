 *
 * The pattern is parsed in full before any argument is read, so `SYNTAX` and
 * `MISSING_OTHER` are reported even when the offending part sits in a branch
 * that would never be chosen.
 */

export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

/** Every failure thrown by {@link format}. */
export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;

  constructor(code: FormatErrorCode, position: number) {
    super(`${code} at ${position}`);
    this.name = "FormatError";
    this.code = code;
    this.position = position;
  }
}

export type FormatArgs = Record<string, string | number>;

export function format(pattern: string, args: FormatArgs = {}): string {
  const nodes = new Parser(pattern).parse();
  checkOther(nodes);
  return render(nodes, null, args);
}

/* -------------------------------------------------------------------------- */
/* tree                                                                       */
/* -------------------------------------------------------------------------- */

/** The contents of a pattern, or of one branch. */
type Body = Node[];

interface TextNode {
  readonly t: "text";
  readonly s: string;
}

/** A `#` inside a plural branch. */
interface HashNode {
  readonly t: "hash";
}

interface SimpleNode {
  readonly t: "simple";
  readonly name: string;
  readonly pos: number;
}

interface PluralNode {
  readonly t: "plural";
  readonly name: string;
  readonly pos: number;
  readonly offset: number;
  /** All branches in source order. */
  readonly branches: readonly Branch[];
  readonly byKey: Map<string, Body>;
  readonly byValue: Map<number, Body>;
}

interface SelectNode {
  readonly t: "select";
  readonly name: string;
  readonly pos: number;
  /** All branches in source order. */
  readonly branches: readonly Branch[];
  readonly byKey: Map<string, Body>;
}

type Node = TextNode | HashNode | SimpleNode | PluralNode | SelectNode;

interface Branch {
  /** Named key, or `null` when the key was `=N`. */
  readonly key: string | null;
  /** The `N` of an `=N` key, or `null`. */
  readonly value: number | null;
  readonly body: Body;
}

/* -------------------------------------------------------------------------- */
/* structural checks and evaluation                                           */
/* -------------------------------------------------------------------------- */

/**
 * Every plural and select argument must have an `other` branch. Checked over
 * the whole tree, in document order, before anything is looked up.
 */
function checkOther(nodes: readonly Node[]): void {
  for (const node of nodes) {
    if (node.t === "plural" || node.t === "select") {
      if (!node.byKey.has("other")) {
        throw new FormatError("MISSING_OTHER", node.pos);
      }
      for (const branch of node.branches) checkOther(branch.body);
    }
  }
}

/**
 * `hash` is the value `#` stands for: the argument value minus the offset of
 * the nearest enclosing plural branch, or `null` outside any plural branch.
 */
function render(
  nodes: readonly Node[],
  hash: number | null,
  args: FormatArgs,
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.t) {
      case "text":
        out += node.s;
        break;
      case "hash":
        // The parser only emits "hash" inside a plural branch, so a value is
        // always in scope here.
        out += String(hash);
        break;
      case "simple":
        out += String(read(args, node.name, node.pos));
        break;
      case "select": {
        const value = String(read(args, node.name, node.pos));
        out += render(pick(node.byKey, node.pos, value), hash, args);
        break;
      }
      case "plural": {
        const value = read(args, node.name, node.pos);
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw new FormatError("BAD_ARG", node.pos);
        }
        const shifted = value - node.offset;
        // An `=N` key wins outright; otherwise the category comes from the
        // shifted value. `#` prints the shifted value either way.
        const body = node.byValue.get(value) ??
          pick(node.byKey, node.pos, shifted === 1 ? "one" : "other");
        out += render(body, shifted, args);
        break;
      }
    }
  }
  return out;
}

/** The branch for `key`, falling back to `other`. */
function pick(keys: Map<string, Body>, pos: number, key: string): Body {
  const body = keys.get(key) ?? keys.get("other");
  if (body === undefined) {
    // Unreachable: checkOther() rejected every argument without `other`.
    throw new FormatError("MISSING_OTHER", pos);
  }
  return body;
}

/** The own property of `args`, or MISSING_ARG. */
function read(args: FormatArgs, name: string, pos: number): string | number {
  if (!Object.prototype.hasOwnProperty.call(args, name)) {
    throw new FormatError("MISSING_ARG", pos);
  }
  return args[name];
}

/* -------------------------------------------------------------------------- */
/* parser                                                                     */
/* -------------------------------------------------------------------------- */

class Parser {
  private readonly src: string;
  private pos = 0;
  /** True inside a plural branch, where `#` is special. */
  private inPlural = false;

  constructor(src: string) {
    this.src = src;
  }

  parse(): Body {
    return this.items(false);
  }

  /**
   * Items until the end of the pattern or, when `branch` is set, until the `}`
   * that closes the branch. A `}` that is not closing a branch is an error.
   */
  private items(branch: boolean): Body {
    const out: Body = [];
    for (;;) {
      if (this.pos >= this.src.length) {
        if (branch) this.fail(this.src.length);
        return out;
      }
      const c = this.src[this.pos];
      if (c === "}") {
        if (!branch) this.fail(this.pos);
        this.pos++;
        return out;
      }
      if (c === "{") {
        out.push(this.argument());
        continue;
      }
      if (c === "#" && this.inPlural) {
        this.pos++;
        out.push({ t: "hash" });
        continue;
      }
      const s = this.text();
      if (s !== "") out.push({ t: "text", s });
    }
  }

  /**
   * Text up to the next argument, a `#` inside a plural, or the `}` of the
   * branch being parsed. Apostrophes are resolved here.
   */
  private text(): string {
    let out = "";
    while (this.pos < this.src.length) {
      const c = this.src[this.pos];
      if (c === "{" || c === "}" || (c === "#" && this.inPlural)) break;
      if (c !== "'") {
        out += c;
        this.pos++;
        continue;
      }
      // A pair of apostrophes is one apostrophe, quoted text or not.
      if (this.src[this.pos + 1] === "'") {
        out += "'";
        this.pos += 2;
        continue;
      }
      // Otherwise an apostrophe quotes only before {, } or #.
      const next = this.src[this.pos + 1];
      if (next !== "{" && next !== "}" && next !== "#") {
        out += "'";
        this.pos++;
        continue;
      }
      this.pos++;
      while (this.pos < this.src.length) {
        const q = this.src[this.pos];
        if (q !== "'") {
          out += q;
          this.pos++;
          continue;
        }
        if (this.src[this.pos + 1] === "'") {
          out += "'";
          this.pos += 2;
          continue;
        }
        this.pos++;
        break;
      }
    }
    return out;
  }

  /** One argument; `this.pos` starts at its `{`. */
  private argument(): Node {
    const pos = this.pos;
    this.pos++;
    this.space();
    const name = this.name();
    if (name === "") this.fail(this.pos);
    this.space();
    const after = this.src[this.pos];
    if (after === "}") {
      this.pos++;
      return { t: "simple", name, pos };
    }
    if (after !== ",") this.fail(this.pos);
    this.pos++;
    this.space();
    const typeAt = this.pos;
    const type = this.name();
    const plural = type === "plural";
    if (!plural && type !== "select") this.fail(typeAt);
    this.space();
    if (this.src[this.pos] !== ",") this.fail(this.pos);
    this.pos++;
    this.space();

    let offset = 0;
    if (this.src.startsWith("offset:", this.pos)) {
      this.pos += 7;
      const from = this.pos;
      this.digits();
      if (this.pos === from) this.fail(from);
      offset = Number(this.src.slice(from, this.pos));
    }

    const branches: Branch[] = [];
    const byKey = new Map<string, Body>();
    const byValue = new Map<number, Body>();
    for (;;) {
      this.space();
      if (this.pos >= this.src.length) this.fail(this.src.length);
      if (this.src[this.pos] === "}") break;

      let key: string | null = null;
      let value: number | null = null;
      if (this.src[this.pos] === "=") {
        if (!plural) this.fail(this.pos);
        this.pos++;
        const from = this.pos;
        this.digits();
        if (this.pos === from) this.fail(from);
        value = Number(this.src.slice(from, this.pos));
      } else {
        key = this.name();
        if (key === "") this.fail(this.pos);
      }

      this.space();
      if (this.src[this.pos] !== "{") this.fail(this.pos);
      this.pos++;
      const outer = this.inPlural;
      if (plural) this.inPlural = true;
      const body = this.items(true);
      this.inPlural = outer;

      // The first branch of a key wins.
      if (value !== null) {
        if (!byValue.has(value)) byValue.set(value, body);
      } else if (key !== null && !byKey.has(key)) {
        byKey.set(key, body);
      }
      branches.push({ key, value, body });
    }
    this.pos++;

    if (plural) {
      return { t: "plural", name, pos, offset, branches, byKey, byValue };
    }
    return { t: "select", name, pos, branches, byKey };
  }

  /** Whitespace may sit between any two tokens inside an argument. */
  private space(): void {
    while (this.pos < this.src.length) {
      const code = this.src.charCodeAt(this.pos);
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) {
        this.pos++;
      } else {
        return;
      }
    }
  }

  /** One or more ASCII letters, digits or `_`; empty when there are none. */
  private name(): string {
    const from = this.pos;
    while (this.pos < this.src.length && isName(this.src.charCodeAt(this.pos))) {
      this.pos++;
    }
    return this.src.slice(from, this.pos);
  }

  private digits(): void {
    while (this.pos < this.src.length && isDigit(this.src.charCodeAt(this.pos))) {
      this.pos++;
    }
  }

  private fail(at: number): never {
    throw new FormatError("SYNTAX", at);
  }
}

function isName(code: number): boolean {
  return (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    code === 0x5f || // _
    (code >= 0x61 && code <= 0x7a); // a-z
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}
