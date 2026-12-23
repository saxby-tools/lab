/**
 * Comment markup renderer.
 *
 * `render` turns the site's small markup language into HTML that can be placed
 * in a page as it is: every character that came from the input is escaped, and
 * the only tags in the output are `<p>`, `<br>`, `<code>`, `<a>`, `<strong>`
 * and `<em>`.
 */

/** The entity for each character that has to be escaped. */
const ENTITIES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** The characters a backslash can turn into literal text. */
const ESCAPABLE: ReadonlySet<string> = new Set(["\\", "`", "*", "_", "[", "]", "(", ")"]);

/** A `scheme:` at the very start of a URL. */
const SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** The only schemes a link is allowed to name. */
const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "mailto"]);

/** Escapes the five characters that are unsafe in text or in an attribute. */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ENTITIES[ch] ?? ch);
}

/** An ASCII letter or digit, i.e. the characters that count as "word" here. */
function isWordChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  const code = ch.charCodeAt(0);
  return (
    (code >= 0x30 && code <= 0x39) || // 0-9
    (code >= 0x41 && code <= 0x5a) || // A-Z
    (code >= 0x61 && code <= 0x7a) //    a-z
  );
}

/** A line holds nothing but spaces and tabs. */
function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

/** One piece of a row produced by step 1. */
type Piece =
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "code"; readonly text: string }
  | { readonly kind: "link"; readonly url: string; readonly label: string }
  | { readonly kind: "bold" }
  | { readonly kind: "em" };

/** A parsed `[label](url)` and where it stops in the line. */
interface Link {
  readonly url: string;
  readonly label: string;
  /** Index just past the closing `)`. */
  readonly end: number;
}

/**
 * Is `url` usable in an `href`? It must not be empty, must hold no control
 * character or space, and if it names a scheme that scheme must be allowed.
 */
function isUsableUrl(url: string): boolean {
  if (url.length === 0) return false;
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  if (!SCHEME.test(url)) return true; // relative URLs are allowed
  const scheme = url.slice(0, url.indexOf(":")).toLowerCase();
  return ALLOWED_SCHEMES.has(scheme);
}

/**
 * Parses `[label](url)` at `start`, which must hold `[`. Returns `null` when
 * any rule fails, leaving the caller to treat the `[` as plain text.
 */
function parseLink(line: string, start: number): Link | null {
  let i = start + 1;
  let label = "";
  let close = -1;
  while (i < line.length) {
    const ch = line[i];
    const after = line[i + 1];
    if (ch === "\\" && after !== undefined && ESCAPABLE.has(after)) {
      label += after; // only the escape rule applies inside a label
      i += 2;
      continue;
    }
    if (ch === "]") {
      close = i;
      break;
    }
    if (ch === "[") return null; // a bare `[` in the label
    label += ch;
    i += 1;
  }
  if (close < 0 || label.length === 0) return null;
  if (line[close + 1] !== "(") return null;

  const urlStart = close + 2;
  const urlEnd = line.indexOf(")", urlStart);
  if (urlEnd < 0) return null;

  const url = line.slice(urlStart, urlEnd); // used exactly as written
  if (!isUsableUrl(url)) return null;

  return { url, label, end: urlEnd + 1 };
}

/** Step 1: read the line left to right into plain text, code, links, markers. */
function tokenize(line: string): Piece[] {
  const pieces: Piece[] = [];
  let text = "";

  const flush = (): void => {
    if (text.length > 0) {
      pieces.push({ kind: "text", text });
      text = "";
    }
  };

  let i = 0;
  while (i < line.length) {
    const ch = line[i];

    if (ch === "\\") {
      const escaped = line[i + 1];
      if (escaped !== undefined && ESCAPABLE.has(escaped)) {
        text += escaped;
        i += 2;
      } else {
        text += "\\";
        i += 1;
      }
      continue;
    }

    if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      if (end >= 0) {
        flush();
        pieces.push({ kind: "code", text: line.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
      text += ch;
      i += 1;
      continue;
    }

    if (ch === "*") {
      if (line[i + 1] === "*") {
        flush();
        pieces.push({ kind: "bold" });
        i += 2;
        continue;
      }
      text += ch;
      i += 1;
      continue;
    }

    if (ch === "_") {
      if (!isWordChar(line[i - 1]) && !isWordChar(line[i + 1])) {
        flush();
        pieces.push({ kind: "em" });
        i += 1;
        continue;
      }
      text += ch;
      i += 1;
      continue;
    }

    if (ch === "[") {
      const link = parseLink(line, i);
      if (link !== null) {
        flush();
        pieces.push({ kind: "link", url: link.url, label: link.label });
        i = link.end;
        continue;
      }
      text += ch;
      i += 1;
      continue;
    }

    text += ch;
    i += 1;
  }

  flush();
  return pieces;
}

/** For each marker, the index of the nearest later marker of the same kind. */
function nextSameKind(pieces: Piece[]): number[] {
  const next = new Array<number>(pieces.length).fill(-1);
  let lastBold = -1;
  let lastEm = -1;
  for (let i = pieces.length - 1; i >= 0; i -= 1) {
    const kind = pieces[i].kind;
    if (kind === "bold") {
      next[i] = lastBold;
      lastBold = i;
    } else if (kind === "em") {
      next[i] = lastEm;
      lastEm = i;
    }
  }
  return next;
}

/** One piece as HTML. A marker left alone renders as the character itself. */
function renderPiece(piece: Piece): string {
  switch (piece.kind) {
    case "text":
      return escapeHtml(piece.text);
    case "code":
      return "<code>" + escapeHtml(piece.text) + "</code>";
    case "link":
      return '<a href="' + escapeHtml(piece.url) + '">' + escapeHtml(piece.label) + "</a>";
    case "bold":
      return "*";
    case "em":
      return "_";
  }
}

/**
 * Step 2: pair the markers of one row from left to right. `next[i]` is the
 * nearest later marker of the same kind as piece `i` (`-1` when there is
 * none). Rows are contiguous slices of `pieces`, so the precomputed index can
 * be bounded by the row's end.
 */
function renderPieces(pieces: Piece[], next: number[]): string {
  interface Frame {
    readonly tag: "bold" | "em";
    parts: string[];
    /** Index of the marker that closes this frame. */
    readonly end: number;
  }

  const out: string[] = [];
  const stack: Frame[] = [];
  let i = 0;

  for (;;) {
    const frame = stack[stack.length - 1];
    const end = frame === undefined ? pieces.length : frame.end;

    if (i >= end) {
      if (frame === undefined) break;
      stack.pop();
      const open = frame.tag === "bold" ? "<strong>" : "<em>";
      const close = frame.tag === "bold" ? "</strong>" : "</em>";
      const html = open + frame.parts.join("") + close;
      const parent = stack[stack.length - 1];
      if (parent === undefined) out.push(html);
      else parent.parts.push(html);
      i = frame.end + 1; // pairing carries on after the closing marker
      continue;
    }

    const piece = pieces[i];
    const isMarker = piece.kind === "bold" || piece.kind === "em";
    const closer = next[i];
    const opens =
      isMarker && closer !== -1 && closer < end && closer !== i + 1;

    if (opens) {
      stack.push({ tag: piece.kind as "bold" | "em", parts: [], end: closer });
      i += 1;
      continue;
    }

    const html = renderPiece(piece);
    const parent = stack[stack.length - 1];
    if (parent === undefined) out.push(html);
    else parent.parts.push(html);
    i += 1;
  }

  return out.join("");
}

/** Renders the markup of a single line, without the surrounding `<p>`. */
function renderInline(line: string): string {
  const pieces = tokenize(line);
  return renderPieces(pieces, nextSameKind(pieces));
}

/** Turns a run of lines into one `<p>` element. */
function paragraph(lines: string[]): string {
  return "<p>" + lines.join("<br>") + "</p>";
}

/**
 * Renders comment markup to safe HTML.
 *
 * Blank lines (empty, or holding only spaces and tabs) separate paragraphs.
 * Lines are rendered on their own, so no markup reaches across a line break.
 * With no non-blank lines the result is the empty string.
 */
export function render(text: string): string {
  const paragraphs: string[] = [];
  let lines: string[] = [];

  for (const line of text.split("\n")) {
    if (isBlank(line)) {
      if (lines.length > 0) {
        paragraphs.push(paragraph(lines));
        lines = [];
      }
      continue;
    }
    lines.push(renderInline(line));
  }

  if (lines.length > 0) paragraphs.push(paragraph(lines));
  return paragraphs.join("\n");
}
