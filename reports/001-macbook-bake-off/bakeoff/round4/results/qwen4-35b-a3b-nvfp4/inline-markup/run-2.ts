/**
 * Renderer for the small markup used by comments on the public site.
 *
 * `render` turns that markup into a fragment of HTML that is safe to drop into
 * a page for any input at all: the only tags in the result are the ones this
 * page names (`p`, `br`, `code`, `a`, `strong`, `em`) and every character that
 * came from the input is escaped before it is written out.
 *
 * Three passes do the work:
 *
 *  1. `render` cuts the input into paragraphs at blank lines and into lines at
 *     each `"\n"`;
 *  2. `tokenize` reads a line from left to right into a row of pieces -- plain
 *     text, code spans, links, bold markers and emphasis markers;
 *  3. `pair` pairs the markers of that row up and `emit` writes every piece out
 *     as HTML.
 */

/** The characters a backslash may escape. */
const ESCAPABLE: ReadonlySet<string> =
  new Set(["\\", "`", "*", "_", "[", "]", "(", ")"]);

/** The only URL schemes a link may name. */
const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "mailto"]);

/** The characters HTML gives a meaning of its own, mapped to their entities. */
const HTML_ENTITIES: ReadonlyMap<string, string> = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"],
]);

/** One piece of a line, as left behind by `tokenize`. */
type Piece =
  | { readonly kind: "text"; readonly value: string }
  | { readonly kind: "code"; readonly value: string }
  | { readonly kind: "link"; readonly label: string; readonly url: string }
  | { readonly kind: "bold" }
  | { readonly kind: "em" };

/** The two kinds of marker that step 2 looks partners for. */
type Marker = "bold" | "em";

/** A link read out of a line, with the offset of the character after it. */
interface Link {
  readonly label: string;
  readonly url: string;
  readonly end: number;
}

/** Renders `text` as safe HTML. */
export function render(text: string): string {
  const paragraphs: string[] = [];
  let lines: string[] = [];

  const endParagraph = (): void => {
    if (lines.length > 0) {
      paragraphs.push(`<p>${lines.join("<br>")}</p>`);
      lines = [];
    }
  };

  // Only "\n" cuts a line and nothing is trimmed, so a leftover "\r" is text
  // like any other character.
  for (const line of text.split("\n")) {
    if (isBlank(line)) {
      endParagraph();
    } else {
      lines.push(renderLine(line));
    }
  }
  endParagraph();

  return paragraphs.join("\n");
}

/** A line that is empty or holds nothing but spaces and tabs. */
function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i += 1) {
    const ch = charAt(line, i);
    if (ch !== " " && ch !== "\t") return false;
  }
  return true;
}

/** Renders one line on its own: markup never reaches across a line break. */
function renderLine(line: string): string {
  return pair(tokenize(line));
}

/**
 * Reads one line from left to right into a row of pieces. At every position the
 * first rule below that applies wins, and reading carries on after whatever it
 * consumed.
 */
function tokenize(line: string): Piece[] {
  const pieces: Piece[] = [];
  let text = "";

  /** Ends the run of plain text gathered so far. */
  const flush = (): void => {
    if (text !== "") {
      pieces.push({ kind: "text", value: text });
      text = "";
    }
  };

  let i = 0;
  while (i < line.length) {
    const ch = charAt(line, i);
    const next = charAt(line, i + 1);

    // Escape: the character behind the backslash becomes plain text and never
    // acts as markup. A backslash before anything else is plain text itself.
    if (ch === "\\" && ESCAPABLE.has(next)) {
      text += next;
      i += 2;
      continue;
    }

    // Code: a backtick, up to the nearest later backtick.
    if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      if (end === -1) {
        text += ch; // a backtick with none after it is plain text
        i += 1;
        continue;
      }
      flush();
      pieces.push({ kind: "code", value: line.slice(i + 1, end) });
      i = end + 1;
      continue;
    }

    // Link: "[label](url)", when every rule under "Links" holds.
    if (ch === "[") {
      const link = readLink(line, i);
      if (link === null) {
        text += ch; // the "[" is plain text, reading goes on after it
        i += 1;
        continue;
      }
      flush();
      pieces.push({ kind: "link", label: link.label, url: link.url });
      i = link.end;
      continue;
    }

    // Bold marker: two asterisks in a row are one marker.
    if (ch === "*" && next === "*") {
      flush();
      pieces.push({ kind: "bold" });
      i += 2;
      continue;
    }

    // Emphasis marker, unless it sits inside a word.
    if (ch === "_" && !(isAsciiAlnum(charAt(line, i - 1)) && isAsciiAlnum(next))) {
      flush();
      pieces.push({ kind: "em" });
      i += 1;
      continue;
    }

    // Anything else is plain text.
    text += ch;
    i += 1;
  }

  flush();
  return pieces;
}

/**
 * Reads "[label](url)" at `start`, which holds "[". Returns null when the link
 * does not hold up, in which case the "[" stays plain text.
 */
function readLink(line: string, start: number): Link | null {
  // The label ends before the first "]" that is not part of an escape and may
  // hold no other "[" of its own. Only the escape rule applies inside it.
  let label = "";
  let i = start + 1;
  while (i < line.length) {
    const ch = charAt(line, i);
    const next = charAt(line, i + 1);
    if (ch === "\\" && ESCAPABLE.has(next)) {
      label += next;
      i += 2;
      continue;
    }
    if (ch === "[") return null;
    if (ch === "]") break;
    label += ch;
    i += 1;
  }
  if (charAt(line, i) !== "]") return null; // the label never closed
  if (label === "") return null; // the label needs a character
  if (charAt(line, i + 1) !== "(") return null; // "]" must be right up against it

  // The URL runs to the next ")" in the line and is used exactly as written.
  const urlStart = i + 2;
  const urlEnd = line.indexOf(")", urlStart);
  if (urlEnd === -1) return null; // no ")" to end it
  const url = line.slice(urlStart, urlEnd);
  if (!usableUrl(url)) return null;

  return { label, url, end: urlEnd + 1 };
}

/** Whether `url` may go into an href at all. */
function usableUrl(url: string): boolean {
  if (url === "") return false;
  for (const ch of url) {
    const code = ch.codePointAt(0);
    if (code === undefined || code <= 0x0020 || code === 0x007f) return false;
  }
  return !hasBlockedScheme(url);
}

/**
 * Whether `url` names a scheme this page will not allow. A URL that does not
 * begin with a letter, then letters, digits, `+`, `.` or `-`, then `:` has no
 * scheme; it is relative and is always allowed.
 */
function hasBlockedScheme(url: string): boolean {
  if (!isAsciiAlpha(charAt(url, 0))) return false;
  let i = 1;
  while (i < url.length) {
    const ch = charAt(url, i);
    if (ch === ":") return !ALLOWED_SCHEMES.has(url.slice(0, i).toLowerCase());
    if (!isSchemeChar(ch)) return false;
    i += 1;
  }
  return false;
}

/**
 * Pairs the markers of a row of pieces and writes the row out as HTML.
 *
 * A marker opens when the nearest later marker of its own kind lies at least
 * one piece away from it; that nearest one closes it and the pieces in between
 * become a row of their own, paired by these same rules. A row inside a pair
 * can hold no marker of the kind that was opened, so the recursion bottoms out
 * after three levels however long the line is.
 */
function pair(pieces: readonly Piece[]): string {
  let html = "";
  let i = 0;
  for (;;) {
    const piece = pieceAt(pieces, i);
    if (piece === undefined) return html;

    if (piece.kind === "bold" || piece.kind === "em") {
      const close = nearestMarker(pieces, i + 1, piece.kind);
      if (close !== null && close > i + 1) {
        const inner = pair(pieces.slice(i + 1, close));
        html += piece.kind === "bold"
          ? `<strong>${inner}</strong>`
          : `<em>${inner}</em>`;
        i = close + 1;
        continue;
      }
    }

    // Plain text, a code span, a link, or a marker with nothing to pair with.
    html += emit(piece);
    i += 1;
  }
}

/** The offset of the first marker of `kind` at or after `from`, if there is one. */
function nearestMarker(
  pieces: readonly Piece[],
  from: number,
  kind: Marker,
): number | null {
  for (let i = from; i < pieces.length; i += 1) {
    const piece = pieceAt(pieces, i);
    if (piece !== undefined && piece.kind === kind) return i;
  }
  return null;
}

/** Writes one piece out; a marker that never paired is its own plain text. */
function emit(piece: Piece): string {
  switch (piece.kind) {
    case "text":
      return escapeHtml(piece.value);
    case "code":
      // Nothing inside a code span is markup and backslashes escape nothing.
      return `<code>${escapeHtml(piece.value)}</code>`;
    case "link":
      return `<a href="${escapeHtml(piece.url)}">${escapeHtml(piece.label)}</a>`;
    case "bold":
      return "**";
    case "em":
      return "_";
  }
}

/** Escapes the characters HTML gives a meaning of its own. */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ENTITIES.get(ch) ?? ch);
}

/** The character at `index` of `line`; "" is no character at all. */
function charAt(line: string, index: number): string {
  return index >= 0 && index < line.length ? line[index] : "";
}

/** The piece at `index` of `pieces`; undefined is past the end of the row. */
function pieceAt(pieces: readonly Piece[], index: number): Piece | undefined {
  return index >= 0 && index < pieces.length ? pieces[index] : undefined;
}

/** A character that may appear in the scheme part of a URL. */
function isSchemeChar(ch: string): boolean {
  return isAsciiAlpha(ch) || isAsciiDigit(ch) || ch === "+" || ch === "." ||
    ch === "-";
}

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAsciiAlpha(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

function isAsciiAlnum(ch: string): boolean {
  return isAsciiAlpha(ch) || isAsciiDigit(ch);
}
