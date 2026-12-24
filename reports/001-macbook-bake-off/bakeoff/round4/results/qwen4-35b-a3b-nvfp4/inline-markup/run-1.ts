/**
 * Renderer for the small markup used by the comments on a public site.
 *
 * `render` turns that markup into HTML that is safe to put into a page
 * whatever the text holds: the only tags it can produce are `<p>`, `<br>`,
 * `<code>`, `<a>`, `<strong>` and `<em>`, and every character of the input that
 * ends up as text or inside an attribute is escaped.
 *
 * The work happens in three passes:
 *
 *  1. the text is cut into paragraphs at the blank lines, and into lines;
 *  2. every line is read from left to right into a row of pieces — text, code
 *     spans, links, bold markers and emphasis markers;
 *  3. the markers of a row are paired into `<strong>` and `<em>` groups, and
 *     the pieces between such a pair are paired by the same rules again.
 */

/** The characters a backslash escapes. */
const ESCAPABLE: ReadonlySet<string> = new Set(["\\", "`", "*", "_", "[", "]", "(", ")"]);

/** The entity of every character that has to be escaped. */
const ENTITIES: ReadonlyMap<string, string> = new Map([
  ["&", "&amp;"],
  ["<", "&lt;"],
  [">", "&gt;"],
  ['"', "&quot;"],
  ["'", "&#39;"],
]);

/** The schemes a link may use, compared ignoring case. */
const ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["http", "https", "mailto"]);

/** The two kinds of marker step 1 can leave behind. */
type Marker = "bold" | "em";

/** How a marker is written when it stays plain text. */
const MARKER_TEXT: Record<Marker, string> = { bold: "**", em: "_" };

/** The tags a marker pair is wrapped in. */
const MARKER_TAG: Record<Marker, readonly [open: string, close: string]> = {
  bold: ["<strong>", "</strong>"],
  em: ["<em>", "</em>"],
};

/** One item of a row, as step 1 leaves it. */
type Piece =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; label: string; url: string }
  | { kind: "bold" }
  | { kind: "em" };

/** A link step 1 managed to read, together with the index just past it. */
interface Link {
  piece: Piece;
  end: number;
}

/** Renders the markup `text` into HTML. */
export function render(text: string): string {
  const paragraphs: string[] = [];
  let lines: string[] = [];

  for (const line of text.split("\n")) {
    if (isBlank(line)) {
      if (lines.length > 0) {
        paragraphs.push(asParagraph(lines));
        lines = [];
      }
      continue;
    }
    lines.push(renderPieces(parseLine(line)));
  }

  if (lines.length > 0) paragraphs.push(asParagraph(lines));
  return paragraphs.join("\n");
}

/** A run of rendered lines becomes one paragraph. */
function asParagraph(lines: string[]): string {
  return "<p>" + lines.join("<br>") + "</p>";
}

/** A line is blank when it is empty or holds only spaces and tabs. */
function isBlank(line: string): boolean {
  for (let index = 0; index < line.length; index += 1) {
    const character = line.charAt(index);
    if (character !== " " && character !== "\t") return false;
  }
  return true;
}

/** Escapes the five characters that must not reach the page as written. */
function escapeHtml(value: string): string {
  let escaped = "";
  let plainStart = 0;
  for (let index = 0; index < value.length; index += 1) {
    const entity = ENTITIES.get(value.charAt(index));
    if (entity === undefined) continue;
    escaped += value.slice(plainStart, index) + entity;
    plainStart = index + 1;
  }
  return escaped + value.slice(plainStart);
}

function isLetter(character: string): boolean {
  return (character >= "a" && character <= "z") || (character >= "A" && character <= "Z");
}

function isDigit(character: string): boolean {
  return character >= "0" && character <= "9";
}

function isLetterOrDigit(character: string): boolean {
  return isLetter(character) || isDigit(character);
}

function isSchemeCharacter(character: string): boolean {
  return isLetterOrDigit(character) || character === "+" || character === "." || character === "-";
}

/**
 * The index of the `:` that ends the scheme of `url`, or -1 when the url has no
 * scheme at all — such a url is relative.
 */
function schemeEnd(url: string): number {
  if (!isLetter(url.charAt(0))) return -1;
  for (let index = 1; index < url.length; index += 1) {
    const character = url.charAt(index);
    if (character === ":") return index;
    if (!isSchemeCharacter(character)) return -1;
  }
  return -1;
}

/** The rules a link target has to hold. */
function isAllowedUrl(url: string): boolean {
  if (url === "") return false;
  for (let index = 0; index < url.length; index += 1) {
    const code = url.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  const colon = schemeEnd(url);
  if (colon === -1) return true;
  return ALLOWED_SCHEMES.has(url.slice(0, colon).toLowerCase());
}

/**
 * Reads `[label](url)` starting at the `[` at `start`. Returns null when the
 * label, the `](` or the url breaks any of the rules for a link.
 */
function parseLink(line: string, start: number): Link | null {
  let label = "";
  let index = start + 1;
  let bracket = -1;

  while (index < line.length) {
    const character = line.charAt(index);
    if (character === "\\") {
      const escaped = line.charAt(index + 1);
      if (escaped !== "" && ESCAPABLE.has(escaped)) {
        label += escaped;
        index += 2;
        continue;
      }
      label += "\\";
      index += 1;
      continue;
    }
    if (character === "[") return null;
    if (character === "]") {
      bracket = index;
      break;
    }
    label += character;
    index += 1;
  }

  if (bracket === -1 || label === "") return null;
  if (line.charAt(bracket + 1) !== "(") return null;

  const urlStart = bracket + 2;
  const urlEnd = line.indexOf(")", urlStart);
  if (urlEnd === -1) return null;

  const url = line.slice(urlStart, urlEnd);
  if (!isAllowedUrl(url)) return null;

  return { piece: { kind: "link", label, url }, end: urlEnd + 1 };
}

/** Step 1: reads one line into a row of pieces. */
function parseLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  let run = "";

  const flush = (): void => {
    if (run === "") return;
    pieces.push({ kind: "text", text: run });
    run = "";
  };
  const add = (piece: Piece): void => {
    flush();
    pieces.push(piece);
  };

  let index = 0;
  while (index < line.length) {
    const character = line.charAt(index);

    if (character === "\\") {
      const escaped = line.charAt(index + 1);
      if (escaped !== "" && ESCAPABLE.has(escaped)) {
        run += escaped;
        index += 2;
      } else {
        run += "\\";
        index += 1;
      }
      continue;
    }

    if (character === "`") {
      const end = line.indexOf("`", index + 1);
      if (end === -1) {
        run += character;
        index += 1;
        continue;
      }
      add({ kind: "code", text: line.slice(index + 1, end) });
      index = end + 1;
      continue;
    }

    if (character === "[") {
      const link = parseLink(line, index);
      if (link === null) {
        run += character;
        index += 1;
        continue;
      }
      add(link.piece);
      index = link.end;
      continue;
    }

    if (character === "*") {
      if (line.charAt(index + 1) === "*") {
        add({ kind: "bold" });
        index += 2;
      } else {
        run += character;
        index += 1;
      }
      continue;
    }

    if (character === "_") {
      const before = line.charAt(index - 1);
      const after = line.charAt(index + 1);
      if (isLetterOrDigit(before) && isLetterOrDigit(after)) {
        run += character;
        index += 1;
        continue;
      }
      add({ kind: "em" });
      index += 1;
      continue;
    }

    run += character;
    index += 1;
  }

  flush();
  return pieces;
}

/** The index of the nearest marker of `marker` at or after `from`, or -1. */
function nearestMarker(row: readonly Piece[], from: number, marker: Marker): number {
  for (let index = from; index < row.length; index += 1) {
    if ((row[index] as Piece).kind === marker) return index;
  }
  return -1;
}

/** Step 2: pairs the markers of a row and writes the row out. */
function renderPieces(row: readonly Piece[]): string {
  let html = "";
  let index = 0;

  while (index < row.length) {
    const piece = row[index] as Piece;

    switch (piece.kind) {
      case "text":
        html += escapeHtml(piece.text);
        index += 1;
        break;
      case "code":
        html += "<code>" + escapeHtml(piece.text) + "</code>";
        index += 1;
        break;
      case "link":
        html += `<a href="${escapeHtml(piece.url)}">${escapeHtml(piece.label)}</a>`;
        index += 1;
        break;
      case "bold":
      case "em": {
        const closes = nearestMarker(row, index, piece.kind);
        if (closes > index + 1) {
          const [open, close] = MARKER_TAG[piece.kind];
          html += open + renderPieces(row.slice(index + 1, closes)) + close;
          index = closes + 1;
        } else {
          html += MARKER_TEXT[piece.kind];
          index += 1;
        }
        break;
      }
    }
  }

  return html;
}
