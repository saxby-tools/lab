export type FormatErrorCode =
  | "SYNTAX"
  | "MISSING_OTHER"
  | "MISSING_ARG"
  | "BAD_ARG";

export class FormatError extends Error {
  readonly code: FormatErrorCode;
  readonly position: number;
  constructor(code: FormatErrorCode, position: number) {
    super(`FormatError: ${code} at position ${position}`);
    this.name = "FormatError";
    this.code = code;
    this.position = position;
  }
}

export type FormatArgs = Record<string, string | number>;

// ── AST ────────────────────────────────────────────────────────────────────

type Node =
  | { type: "text"; value: string }
  | { type: "simple"; name: string; pos: number }
  | { type: "plural"; name: string; offset: number; branches: Branch[]; pos: number }
  | { type: "select"; name: string; branches: Branch[]; pos: number };

type Branch = { key: string; nodes: Node[] };

// ── Entry point ────────────────────────────────────────────────────────────

export function format(pattern: string, args?: FormatArgs): string {
  const ast = new Parser(pattern).parseTopLevel();
  checkMissingOther(ast);
  return evalNodes(ast, args ?? {}, null);
}

// ── Parser ─────────────────────────────────────────────────────────────────

class Parser {
  private readonly s: string;
  private p: number;

  constructor(s: string) {
    this.s = s;
    this.p = 0;
  }

  private parseTopLevel(): Node[] {
    return this.parsePattern(false);
  }

  private parsePattern(inBranch: boolean): Node[] {
    const nodes: Node[] = [];
    while (this.p < this.s.length) {
      const c = this.s[this.p];
      if (c === "{") {
        nodes.push(this.parseArg());
      } else if (c === "}") {
        if (inBranch) {
          this.p++;
          return nodes;
        }
        throw new FormatError("SYNTAX", this.p);
      } else {
        const t = this.parseText();
        if (t.length > 0) nodes.push({ type: "text", value: t });
      }
    }
    if (inBranch) throw new FormatError("SYNTAX", this.s.length);
    return nodes;
  }

  private parseText(): string {
    let out = "";
    while (this.p < this.s.length) {
      const c = this.s[this.p];
      if (c === "'") {
        const n = this.p + 1;
        if (n < this.s.length && this.s[n] === "'") {
          out += "'";
          this.p += 2;
        } else if (
          n < this.s.length &&
          (this.s[n] === "{" || this.s[n] === "}" || this.s[n] === "#")
        ) {
          this.p++; // skip opening '
          while (this.p < this.s.length) {
            if (this.s[this.p] === "'") {
              const qn = this.p + 1;
              if (qn < this.s.length && this.s[qn] === "'") {
                out += "'";
                this.p += 2;
              } else {
                this.p++;
                break;
              }
            } else {
              out += this.s[this.p];
              this.p++;
            }
          }
        } else {
          out += "'";
          this.p++;
        }
      } else if (c === "{" || c === "}") {
        break;
      } else {
        out += c;
        this.p++;
      }
    }
    return out;
  }

  private parseArg(): Node {
    const start = this.p;
    this.p++; // consume {
    this.skipWs();

    const name = this.readName();
    if (name.length === 0) throw new FormatError("SYNTAX", this.p);

    this.skipWs();
    if (this.p >= this.s.length) throw new FormatError("SYNTAX", this.s.length);

    const c = this.s[this.p];
    if (c === "}") {
      this.p++;
      return { type: "simple", name, pos: start };
    }

    if (c === ",") {
      this.p++;
      this.skipWs();
      const typeStart = this.p;
      const type = this.readName();
      if (type === "plural") return this.parsePlural(start, name);
      if (type === "select") return this.parseSelect(start, name);
      throw new FormatError("SYNTAX", typeStart);
    }

    throw new FormatError("SYNTAX", this.p);
  }

  private parsePlural(start: number, name: string): Node {
    this.skipWs();
    if (this.p >= this.s.length || this.s[this.p] !== ",") {
      throw new FormatError("SYNTAX", this.p >= this.s.length ? this.s.length : this.p);
    }
    this.p++;
    this.skipWs();

    let offset = 0;
    // optional  offset:N
    const oLen = 6;
    if (
      this.p + oLen <= this.s.length &&
      this.s.substring(this.p, this.p + oLen) === "offset"
    ) {
      const colon = this.p + oLen;
      if (colon < this.s.length && this.s[colon] === ":") {
        this.p = colon + 1;
        const d = this.readDigits();
        if (d.length === 0) throw new FormatError("SYNTAX", this.p);
        offset = Number(d);
        this.skipWs();
      }
    }

    const branches = this.parseBranches("plural");
    return { type: "plural", name, offset, branches, pos: start };
  }

  private parseSelect(start: number, name: string): Node {
    this.skipWs();
    if (this.p >= this.s.length || this.s[this.p] !== ",") {
      throw new FormatError("SYNTAX", this.p >= this.s.length ? this.s.length : this.p);
    }
    this.p++;
    this.skipWs();

    const branches = this.parseBranches("select");
    return { type: "select", name, branches, pos: start };
  }

  private parseBranches(kind: "plural" | "select"): Branch[] {
    const branches: Branch[] = [];
    while (true) {
      this.skipWs();
      if (this.p >= this.s.length) throw new FormatError("SYNTAX", this.s.length);

      if (this.s[this.p] === "}") {
        this.p++;
        return branches;
      }

      // key
      let key: string;
      if (this.s[this.p] === "=") {
        if (kind !== "plural") throw new FormatError("SYNTAX", this.p);
        this.p++;
        const d = this.readDigits();
        if (d.length === 0) throw new FormatError("SYNTAX", this.p);
        key = "=" + d;
      } else {
        key = this.readName();
        if (key.length === 0) throw new FormatError("SYNTAX", this.p);
      }

      this.skipWs();
      if (this.p >= this.s.length || this.s[this.p] !== "{") {
        throw new FormatError("SYNTAX", this.p >= this.s.length ? this.s.length : this.p);
      }

      this.p++; // consume {
      const body = this.parsePattern(true); // consumes closing }
      branches.push({ key, nodes: body });
    }
  }

  // ── low-level helpers ────────────────────────────────────────────────────

  private readName(): string {
    const s = this.p;
    while (this.p < this.s.length) {
      const c = this.s[this.p];
      if (
        (c >= "a" && c <= "z") ||
        (c >= "A" && c <= "Z") ||
        (c >= "0" && c <= "9") ||
        c === "_"
      ) {
        this.p++;
      } else break;
    }
    return this.s.substring(s, this.p);
  }

  private readDigits(): string {
    const s = this.p;
    while (this.p < this.s.length && this.s[this.p] >= "0" && this.s[this.p] <= "9") {
      this.p++;
    }
    return this.s.substring(s, this.p);
  }

  private skipWs(): void {
    while (this.p < this.s.length) {
      const c = this.s[this.p];
      if (c === " " || c === "\t" || c === "\n" || c === "\r") this.p++;
      else break;
    }
  }
}

// ── Validation ─────────────────────────────────────────────────────────────

function checkMissingOther(nodes: Node[]): void {
  for (const n of nodes) {
    if (n.type === "plural" || n.type === "select") {
      if (!n.branches.some((b) => b.key === "other")) {
        throw new FormatError("MISSING_OTHER", n.pos);
      }
      for (const b of n.branches) checkMissingOther(b.nodes);
    }
  }
}

// ── Evaluation ─────────────────────────────────────────────────────────────

function evalNodes(nodes: Node[], args: FormatArgs, hash: string | null): string {
  let out = "";
  for (const n of nodes) {
    switch (n.type) {
      case "text":
        out += evalText(n.value, hash);
        break;

      case "simple": {
        if (!Object.hasOwn(args, n.name)) throw new FormatError("MISSING_ARG", n.pos);
        out += String(args[n.name]);
        break;
      }

      case "plural": {
        if (!Object.hasOwn(args, n.name)) throw new FormatError("MISSING_ARG", n.pos);
        const val = args[n.name];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new FormatError("BAD_ARG", n.pos);
        }

        // Step 1: exact =N match (offset irrelevant)
        let chosen: Branch | undefined;
        for (const b of n.branches) {
          if (b.key[0] === "=" && Number(b.key.slice(1)) === val) {
            chosen = b;
            break;
          }
        }

        // Step 2: category on value - offset
        if (!chosen) {
          const nv = val - n.offset;
          const cat: string = nv === 1 ? "one" : "other";
          chosen = n.branches.find((b) => b.key === cat);
          if (!chosen && cat === "one") {
            chosen = n.branches.find((b) => b.key === "other");
          }
        }
        // MISSING_OTHER guarantees "other" exists, so `chosen` is always set here.
        const branch = chosen!;

        out += evalNodes(branch.nodes, args, String(val - n.offset));
        break;
      }

      case "select": {
        if (!Object.hasOwn(args, n.name)) throw new FormatError("MISSING_ARG", n.pos);
        const val = String(args[n.name]);
        let chosen = n.branches.find((b) => b.key === val);
        if (!chosen) chosen = n.branches.find((b) => b.key === "other")!;
        out += evalNodes(chosen.nodes, args, hash);
        break;
      }
    }
  }
  return out;
}

function evalText(text: string, hash: string | null): string {
  if (hash === null) return text;
  return text.split("#").join(hash);
}
