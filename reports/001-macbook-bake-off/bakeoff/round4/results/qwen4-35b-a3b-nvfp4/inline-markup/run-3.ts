/**
 * Renders the markup used for comments on a public site into HTML that is
 * safe to place in a page, whatever the input is.
 *
 * A line is read twice:
 *
 *  1. from left to right into a row of pieces — escaped characters, code
 *     spans, links, bold markers and emphasis markers;
 *  2. that row is paired up, so a marker whose nearest matching marker lies
 *     later in the same row wraps everything in between in `strong` or `em`.
 *
 * No other character can become markup, and every character that is emitted
 * as text or as part of an attribute is escaped. The only tags in the result
 * are `p`, `br`, `code`, `a`, `strong` and `em`.
 */

/** The characters a backslash may quote. */
const ESCAPABLE = "\\`*_[]()";

/** What one pass over a single line produces. */
type Piece =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; href: string }
  | { type: "bold" }
  | { type: "em" };

/** One level of the marker pairing machine. */
interface Frame {
  /** The whole row the line was read into. */
  pieces: readonly Piece[];
  /** For every piece, the nearest later marker of the same kind, or -1. */
  next: Int32Array;
  /** One past the last piece of the row this frame pairs. */
  end: number;
  /** Index of the next piece to read. */
  cursor: number;
  /** Output built so far for this row. */
  parts: string[];
  /** Tags put around this row by the row containing it. */
  open: string;
  close: string;
}

/** Renders the markup of `text` as HTML. */
export function render(text: string): string {
  const paragraphs: string[][] = [];
  let current: string[] | null = null;

  for (const line of text.split("\n")) {
    if (isBlank(line)) {
      current = null;
      continue;
    }
    if (current === null) {
      current = [];
      paragraphs.push(current);
    }
    current.push(pairMarkers(readPieces(line)));
  }

  return paragraphs.map((lines) => "<p>" + lines.join("<br>") + "</p>").join("\n");
}

/** A line holds nothing but spaces and tabs when it has no other character. */
function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const code = line.charCodeAt(i);
    if (code !== 0x20 && code !== 0x09) return false;
  }
  return true;
}

/** Escapes the five characters that are unsafe outside a text node. */
function escapeHtml(value: string): string {
  let out = "";
  let copied = 0;
  for (let i = 0; i < value.length; i += 1) {
    let replacement: string;
    switch (value.charCodeAt(i)) {
      case 0x26: // &
        replacement = "&amp;";
        break;
      case 0x3c: // <
        replacement = "&lt;";
        break;
      case 0x3e: // >
        replacement = "&gt;";
        break;
      case 0x22: // "
        replacement = "&quot;";
        break;
      case 0x27: // '
        replacement = "&#39;";
        break;
      default:
        continue;
    }
    if (copied < i) out += value.slice(copied, i);
    out += replacement;
    copied = i + 1;
  }
  if (copied < value.length) out += value.slice(copied);
  return out;
}

/** True when a backslash may quote `ch` (empty string never is quoted). */
function isEscapable(ch: string): boolean {
  return ch.length === 1 && ESCAPABLE.indexOf(ch) !== -1;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isWordChar(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code);
}

/** Letters, digits, `+`, `.` and `-`: the characters a scheme is built from. */
function isSchemeChar(code: number): boolean {
  return isWordChar(code) || code === 0x2b || code === 0x2e || code === 0x2d;
}

/**
 * The scheme of `url` in lower case, or `null` when the url has no scheme and
 * is therefore a relative reference.
 */
function schemeOf(url: string): string | null {
  if (url.length === 0 || !isAsciiLetter(url.charCodeAt(0))) return null;
  for (let i = 1; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code === 0x3a) return url.slice(0, i).toLowerCase();
    if (!isSchemeChar(code)) return null;
  }
  return null;
}

/** True when `url` may be used as the target of a link. */
function isHref(url: string): boolean {
  if (url.length === 0) return false;
  for (let i = 0; i < url.length; i += 1) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  const scheme = schemeOf(url);
  if (scheme === null) return true; // relative, so allowed
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}

/** The link that starts at `line[start]`, which is `[`, or `null`. */
function readLink(
  line: string,
  start: number,
): { label: string; href: string; end: number } | null {
  let label = "";
  let closed = false;
  let i = start + 1;

  for (; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "\\") {
      const next = i + 1 < line.length ? line[i + 1] : "";
      if (isEscapable(next)) {
        label += next;
        i += 1;
        continue;
      }
      label += "\\";
      continue;
    }
    if (ch === "[") return null; // an unescaped `[` may not be in a label
    if (ch === "]") {
      closed = true;
      break;
    }
    label += ch;
  }

  if (!closed) return null;
  if (label === "") return null;
  if (line[i + 1] !== "(") return null;

  const hrefEnd = line.indexOf(")", i + 2);
  if (hrefEnd < 0) return null;
  const href = line.slice(i + 2, hrefEnd);
  if (!isHref(href)) return null;

  return { label, href, end: hrefEnd + 1 };
}

/** Reads a line from left to right into a row of pieces. */
function readPieces(line: string): Piece[] {
  const pieces: Piece[] = [];
  let text = "";
  let i = 0;

  const flush = (): void => {
    if (text !== "") {
      pieces.push({ type: "text", value: text });
      text = "";
    }
  };

  while (i < line.length) {
    const ch = line[i];

    if (ch === "\\") {
      const next = i + 1 < line.length ? line[i + 1] : "";
      if (isEscapable(next)) {
        text += next;
        i += 2;
      } else {
        text += "\\";
        i += 1;
      }
      continue;
    }

    if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      if (end < 0) {
        text += ch;
        i += 1;
        continue;
      }
      flush();
      pieces.push({ type: "code", value: line.slice(i + 1, end) });
      i = end + 1;
      continue;
    }

    if (ch === "[") {
      const link = readLink(line, i);
      if (link === null) {
        text += ch;
        i += 1;
        continue;
      }
      flush();
      pieces.push({ type: "link", label: link.label, href: link.href });
      i = link.end;
      continue;
    }

    if (ch === "*" && line[i + 1] === "*") {
      flush();
      pieces.push({ type: "bold" });
      i += 2;
      continue;
    }

    if (ch === "_") {
      const before = i > 0 ? line.charCodeAt(i - 1) : -1;
      const after = i + 1 < line.length ? line.charCodeAt(i + 1) : -1;
      if (!isWordChar(before) || !isWordChar(after)) {
        flush();
        pieces.push({ type: "em" });
        i += 1;
        continue;
      }
      text += ch; // inside a word: plain text
      i += 1;
      continue;
    }

    text += ch;
    i += 1;
  }

  flush();
  return pieces;
}

/** Renders one piece; markers are rendered as the characters they are. */
function renderPiece(piece: Piece): string {
  if (piece.type === "text") return escapeHtml(piece.value);
  if (piece.type === "code") {
    return "<code>" + escapeHtml(piece.value) + "</code>";
  }
  if (piece.type === "link") {
    return '<a href="' + escapeHtml(piece.href) + '">' +
      escapeHtml(piece.label) + "</a>";
  }
  if (piece.type === "bold") return "**";
  return "_";
}

/** For every piece, the index of the nearest later marker of its own kind. */
function nearestMarker(pieces: readonly Piece[]): Int32Array {
  const next = new Int32Array(pieces.length);
  let bold = -1;
  let em = -1;
  for (let i = pieces.length - 1; i >= 0; i -= 1) {
    const type = pieces[i].type;
    if (type === "bold") {
      next[i] = bold;
      bold = i;
    } else if (type === "em") {
      next[i] = em;
      em = i;
    } else {
      next[i] = -1;
    }
  }
  return next;
}

/**
 * Pairs the markers of a row and renders it. Rows opened by a pair are rows of
 * their own: a marker inside one can only pair with a marker inside it.
 */
function pairMarkers(pieces: readonly Piece[]): string {
  const next = nearestMarker(pieces);
  const stack: Frame[] = [];
  let frame: Frame = {
    pieces,
    next,
    end: pieces.length,
    cursor: 0,
    parts: [],
    open: "",
    close: "",
  };

  for (;;) {
    let opened = false;

    while (frame.cursor < frame.end) {
      const piece = frame.pieces[frame.cursor];

      if (piece.type !== "bold" && piece.type !== "em") {
        frame.parts.push(renderPiece(piece));
        frame.cursor += 1;
        continue;
      }

      const closer = frame.next[frame.cursor];
      if (!(closer > frame.cursor + 1 && closer < frame.end)) {
        // Either no marker of the same kind follows inside this row, or the
        // nearest one is next door with nothing between: plain text.
        frame.parts.push(piece.type === "bold" ? "**" : "_");
        frame.cursor += 1;
        continue;
      }

      const inner = frame.cursor + 1;
      const bold = piece.type === "bold";
      frame.cursor = closer + 1;
      stack.push(frame);
      frame = {
        pieces,
        next,
        end: closer,
        cursor: inner,
        parts: [],
        open: bold ? "<strong>" : "<em>",
        close: bold ? "</strong>" : "</em>",
      };
      opened = true;
      break;
    }

    if (opened) continue;

    const done = frame;
    const parent = stack.pop();
    if (parent === undefined) return done.parts.join("");
    frame = parent;
    frame.parts.push(done.open + done.parts.join("") + done.close);
  }
}
