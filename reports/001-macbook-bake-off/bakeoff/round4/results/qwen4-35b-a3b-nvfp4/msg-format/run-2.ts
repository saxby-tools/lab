/**
 * A small message formatter in the style of ICU MessageFormat.
 *
 * Supported arguments:
 *
 *   simple   {name}
 *   plural   {name, plural, offset:N key {msg} key {msg} ...}
 *   select   {name, select, key {msg} key {msg} ...}
 *
 * Every branch body is a pattern of its own, so arguments nest to any depth.
 * Whitespace may sit between any two tokens inside an argument (but outside a
 * branch body), and is never required there.
 */

export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

/** The only kind of value {@link format} throws. */
export class FormatError extends Error {
  readonly code: FormatErrorCode;
  /** Index into the whole pattern, also for nested arguments. */
  readonly position: number;

  constructor(code: FormatErrorCode, position: number) {
    super(`format: ${code} at ${position}`);
    this.name = "FormatError";
    this.code = code;
    this.position = position;
  }
}

export type FormatArgs = Record<string, string | number>;

/**
 * Format `pattern` with `args`.
 *
 * @throws {FormatError} when the pattern is malformed or an argument is
 *   missing or unusable.
 */
export function format(pattern: string, args?: FormatArgs): string {
  const nodes = new PatternParser(pattern).parse();
  requireOther(nodes);
  return render(nodes, args ?? {}, null);
}

/* ------------------------------------------------------------------ nodes */

interface Branch {
  /** The branch key: a name, or a number for `=N`. */
  readonly key: string | number;
  readonly body: Node[];
}

interface Cases {
  /** Branches in source order; a repeated key keeps its first branch. */
  readonly list: readonly Branch[];
  readonly byKey: Map<string | number, Node[]>;
}

type Node =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "hash" }
  | { readonly kind: "simple"; readonly name: string; readonly at: number }
  | {
      readonly kind: "select";
      readonly name: string;
      readonly at: number;
      readonly cases: Cases;
    }
  | {
      readonly kind: "plural";
      readonly name: string;
      readonly at: number;
      readonly offset: number;
      readonly cases: Cases;
    };

/* ---------------------------------------------------------------- helpers */

const OFFSET_PREFIX = "offset:";

function isWhitespace(c: string): boolean {
  return c === " " || c === "\t" || c === "\n" || c === "\r";
}

function isDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isNameChar(c: string): boolean {
  return (
    (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || isDigit(c) || c === "_"
  );
}

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key);
}

/* ----------------------------------------------------------------- parser */

class PatternParser {
  private readonly src: string;
  private pos = 0;

  constructor(src: string) {
    this.src = src;
  }

  parse(): Node[] {
    return this.sequence(false);
  }

  /* -- primitives -- */

  private done(): boolean {
    return this.pos >= this.src.length;
  }

  private peek(): string {
    return this.pos < this.src.length ? this.src[this.pos] : "";
  }

  private skipWhitespace(): void {
    while (this.pos < this.src.length && isWhitespace(this.src[this.pos])) {
      this.pos += 1;
    }
  }

  private readName(): string | null {
    const start = this.pos;
    while (this.pos < this.src.length && isNameChar(this.src[this.pos])) {
      this.pos += 1;
    }
    return this.pos === start ? null : this.src.slice(start, this.pos);
  }

  private fail(code: FormatErrorCode, position: number): FormatError {
    return new FormatError(code, position);
  }

  /* -- text, apostrophes and `#` -- */

  /**
   * A run of literals, hashes and arguments, up to the end of the pattern or,
   * when `inBranch` is set, up to the `}` that closes the branch (left there
   * for the caller).
   */
  private sequence(inBranch: boolean): Node[] {
    const out: Node[] = [];
    while (!this.done()) {
      const c = this.src[this.pos];
      if (c === "}") {
        if (inBranch) return out;
        throw this.fail("SYNTAX", this.pos);
      }
      if (c === "{") {
        out.push(this.argument());
        continue;
      }
      if (c === "#") {
        out.push({ kind: "hash" });
        this.pos += 1;
        continue;
      }
      if (c === "'") {
        const quoted = this.apostrophe();
        if (quoted !== null) out.push(quoted);
        continue;
      }
      const start = this.pos;
      while (this.pos < this.src.length) {
        const d = this.src[this.pos];
        if (d === "{" || d === "}" || d === "'" || d === "#") break;
        this.pos += 1;
      }
      out.push({ kind: "text", text: this.src.slice(start, this.pos) });
    }
    return out;
  }

  /** Handles the apostrophe at `this.pos`, moving past it and its content. */
  private apostrophe(): Node | null {
    const src = this.src;
    const next = this.pos + 1 < src.length ? src[this.pos + 1] : "";
    if (next !== "{" && next !== "}" && next !== "#") {
      // Either a pair, which prints one apostrophe, or ordinary text.
      this.pos += next === "'" ? 2 : 1;
      return { kind: "text", text: "'" };
    }
    // Quoted text: it runs to the next apostrophe that is not half of a pair,
    // or to the end of the pattern. Its braces and hashes mean nothing.
    let text = "";
    let i = this.pos + 1;
    while (i < src.length) {
      if (src[i] === "'") {
        if (src[i + 1] === "'") {
          text += "'";
          i += 2;
          continue;
        }
        i += 1;
        break;
      }
      text += src[i];
      i += 1;
    }
    this.pos = i;
    return text === "" ? null : { kind: "text", text };
  }

  /* -- arguments -- */

  private argument(): Node {
    const at = this.pos;
    this.pos += 1; // "{"
    this.skipWhitespace();
    const name = this.readName();
    if (name === null) throw this.fail("SYNTAX", this.pos);

    this.skipWhitespace();
    const c = this.peek();
    if (c === "}") {
      this.pos += 1;
      return { kind: "simple", name, at };
    }
    if (c !== ",") throw this.fail("SYNTAX", this.pos);
    this.pos += 1; // ","

    this.skipWhitespace();
    const typeStart = this.pos;
    const type = this.readName();
    if (type === null) throw this.fail("SYNTAX", this.pos);
    if (type !== "plural" && type !== "select") {
      throw this.fail("SYNTAX", typeStart);
    }

    this.skipWhitespace();
    if (this.peek() !== ",") throw this.fail("SYNTAX", this.pos);
    this.pos += 1; // ","

    let offset = 0;
    if (type === "plural") {
      this.skipWhitespace();
      const found = this.readOffset();
      if (found !== undefined) {
        offset = found;
        this.skipWhitespace();
        if (this.peek() === ",") {
          this.pos += 1;
          this.skipWhitespace();
        }
      }
    }

    const cases = this.readCases(type === "plural");
    return type === "plural"
      ? { kind: "plural", name, at, offset, cases }
      : { kind: "select", name, at, cases };
  }

  /** Matches `offset:N` at `this.pos`, or nothing. */
  private readOffset(): number | undefined {
    if (!this.src.startsWith(OFFSET_PREFIX, this.pos)) return undefined;
    const digits = this.pos + OFFSET_PREFIX.length;
    let i = digits;
    while (i < this.src.length && isDigit(this.src[i])) i += 1;
    if (i === digits) return undefined;
    this.pos = i;
    return Number(this.src.slice(digits, i));
  }

  /** Reads `key {body} key {body} ...` up to and including the closing `}`. */
  private readCases(isPlural: boolean): Cases {
    const list: Branch[] = [];
    const byKey = new Map<string | number, Node[]>();
    for (;;) {
      this.skipWhitespace();
      if (this.done()) throw this.fail("SYNTAX", this.pos);
      const c = this.src[this.pos];
      if (c === ",") {
        this.pos += 1;
        continue;
      }
      if (c === "}") {
        this.pos += 1;
        break;
      }

      let key: string | number;
      if (c === "=" && isPlural) {
        this.pos += 1;
        const digits = this.pos;
        while (this.pos < this.src.length && isDigit(this.src[this.pos])) {
          this.pos += 1;
        }
        if (this.pos === digits) throw this.fail("SYNTAX", this.pos);
        key = Number(this.src.slice(digits, this.pos));
      } else {
        const name = this.readName();
        if (name === null) throw this.fail("SYNTAX", this.pos);
        key = name;
      }

      this.skipWhitespace();
      if (this.peek() !== "{") throw this.fail("SYNTAX", this.pos);
      this.pos += 1;
      const body = this.sequence(true);
      if (this.peek() !== "}") throw this.fail("SYNTAX", this.pos);
      this.pos += 1;

      if (!byKey.has(key)) {
        byKey.set(key, body);
        list.push({ key, body });
      }
    }
    return { list, byKey };
  }
}

/* ------------------------------------------------------- validation pass */

/**
 * The whole pattern is checked before any argument is looked up, so this pass
 * runs first and reports every missing `other` branch, chosen or not.
 */
function requireOther(nodes: readonly Node[]): void {
  for (const node of nodes) {
    if (node.kind === "plural" || node.kind === "select") {
      if (!node.cases.byKey.has("other")) {
        throw new FormatError("MISSING_OTHER", node.at);
      }
      for (const branch of node.cases.list) requireOther(branch.body);
    }
  }
}

/* ------------------------------------------------------------ evaluation */

function argumentValue(
  args: FormatArgs,
  name: string,
  at: number,
): string | number {
  if (!hasOwn(args, name)) throw new FormatError("MISSING_ARG", at);
  return args[name];
}

function isUsableNumber(value: unknown): value is number {
  return (
    typeof value === "number" && !Number.isNaN(value) && Number.isFinite(value)
  );
}

/**
 * Renders `nodes`. `count` is the value of the nearest enclosing plural minus
 * its offset, or null outside every plural branch.
 */
function render(
  nodes: readonly Node[],
  args: FormatArgs,
  count: number | null,
): string {
  let out = "";
  for (const node of nodes) {
    switch (node.kind) {
      case "text":
        out += node.text;
        break;

      case "hash":
        out += count === null ? "#" : String(count);
        break;

      case "simple":
        out += String(argumentValue(args, node.name, node.at));
        break;

      case "select": {
        const raw = argumentValue(args, node.name, node.at);
        const body =
          node.cases.byKey.get(String(raw)) ?? node.cases.byKey.get("other");
        if (body === undefined) {
          throw new FormatError("MISSING_OTHER", node.at);
        }
        out += render(body, args, count);
        break;
      }

      case "plural": {
        const raw = argumentValue(args, node.name, node.at);
        if (!isUsableNumber(raw)) throw new FormatError("BAD_ARG", node.at);
        const n = raw - node.offset;
        const body =
          // An `=N` key wins outright, the offset plays no part.
          node.cases.byKey.get(raw) ??
          (n === 1 ? node.cases.byKey.get("one") : undefined) ??
          node.cases.byKey.get("other");
        if (body === undefined) {
          throw new FormatError("MISSING_OTHER", node.at);
        }
        out += render(body, args, n);
        break;
      }
    }
  }
  return out;
}
