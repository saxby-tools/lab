type Piece =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "link"; label: string; url: string }
  | { kind: "bold" }
  | { kind: "emphasis" };

const ESCAPABLE_CHARS = new Set([
  "\\",
  "`",
  "*",
  "_",
  "[",
  "]",
  "(",
  ")",
]);

function isAsciiLetter(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAsciiAlphanumeric(ch: string): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}

interface ParsedLink {
  label: string;
  url: string;
  nextIndex: number;
}

function tryParseLink(line: string, start: number): ParsedLink | null {
  const labelChars: string[] = [];
  let k = start + 1;

  while (k < line.length) {
    const ch = line[k];
    if (ch === "\\" && k + 1 < line.length && ESCAPABLE_CHARS.has(line[k + 1])) {
      labelChars.push(line[k + 1]);
      k += 2;
    } else if (ch === "\\") {
      labelChars.push("\\");
      k += 1;
    } else if (ch === "]") {
      break;
    } else if (ch === "[") {
      return null;
    } else {
      labelChars.push(ch);
      k += 1;
    }
  }

  if (k >= line.length) return null;
  if (labelChars.length === 0) return null;
  if (k + 1 >= line.length || line[k + 1] !== "(") return null;

  const urlStart = k + 2;
  const closeParen = line.indexOf(")", urlStart);
  if (closeParen === -1) return null;

  const url = line.slice(urlStart, closeParen);
  if (url.length === 0) return null;

  for (let p = 0; p < url.length; p++) {
    const code = url.charCodeAt(p);
    if (code <= 0x20 || code === 0x7f) return null;
  }

  if (isAsciiLetter(url[0])) {
    let j = 1;
    while (
      j < url.length &&
      (isAsciiLetter(url[j]) ||
        isAsciiDigit(url[j]) ||
        url[j] === "+" ||
        url[j] === "." ||
        url[j] === "-")
    ) {
      j++;
    }
    if (j < url.length && url[j] === ":") {
      const scheme = url.slice(0, j).toLowerCase();
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
        return null;
      }
    }
  }

  return {
    label: labelChars.join(""),
    url,
    nextIndex: closeParen + 1,
  };
}

function parseLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (ch === "\\" && i + 1 < line.length && ESCAPABLE_CHARS.has(line[i + 1])) {
      pieces.push({ kind: "text", value: line[i + 1] });
      i += 2;
      continue;
    }

    if (ch === "`") {
      const next = line.indexOf("`", i + 1);
      if (next !== -1) {
        pieces.push({ kind: "code", value: line.slice(i + 1, next) });
        i = next + 1;
      } else {
        pieces.push({ kind: "text", value: "`" });
        i += 1;
      }
      continue;
    }

    if (ch === "[") {
      const parsed = tryParseLink(line, i);
      if (parsed !== null) {
        pieces.push({ kind: "link", label: parsed.label, url: parsed.url });
        i = parsed.nextIndex;
      } else {
        pieces.push({ kind: "text", value: "[" });
        i += 1;
      }
      continue;
    }

    if (ch === "*" && i + 1 < line.length && line[i + 1] === "*") {
      pieces.push({ kind: "bold" });
      i += 2;
      continue;
    }

    if (ch === "_") {
      const prev = i > 0 ? line[i - 1] : "";
      const next = i + 1 < line.length ? line[i + 1] : "";
      if (prev !== "" && next !== "" && isAsciiAlphanumeric(prev) && isAsciiAlphanumeric(next)) {
        pieces.push({ kind: "text", value: "_" });
      } else {
        pieces.push({ kind: "emphasis" });
      }
      i += 1;
      continue;
    }

    pieces.push({ kind: "text", value: ch });
    i += 1;
  }

  return pieces;
}

function renderPieces(pieces: Piece[], start: number, end: number): string {
  let out = "";
  let i = start;

  while (i < end) {
    const piece = pieces[i];

    if (piece.kind === "bold" || piece.kind === "emphasis") {
      let j = i + 1;
      while (j < end && pieces[j].kind !== piece.kind) {
        j++;
      }

      if (j >= end || j === i + 1) {
        out += piece.kind === "bold" ? "**" : "_";
        i += 1;
      } else {
        out += piece.kind === "bold" ? "<strong>" : "<em>";
        out += renderPieces(pieces, i + 1, j);
        out += piece.kind === "bold" ? "</strong>" : "</em>";
        i = j + 1;
      }
      continue;
    }

    if (piece.kind === "text") {
      out += escapeHtml(piece.value);
    } else if (piece.kind === "code") {
      out += "<code>" + escapeHtml(piece.value) + "</code>";
    } else {
      out += '<a href="' + escapeHtml(piece.url) + '">' + escapeHtml(piece.label) + "</a>";
    }
    i += 1;
  }

  return out;
}

function renderLine(line: string): string {
  const pieces = parseLine(line);
  return renderPieces(pieces, 0, pieces.length);
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== " " && line[i] !== "\t") return false;
  }
  return true;
}

export function render(text: string): string {
  const lines = text.split("\n");
  const renderedParagraphs: string[] = [];
  let current: string[] = [];

  const flush = () => {
    if (current.length > 0) {
      renderedParagraphs.push(
        "<p>" + current.map(renderLine).join("<br>") + "</p>",
      );
      current = [];
    }
  };

  for (const line of lines) {
    if (isBlankLine(line)) {
      flush();
    } else {
      current.push(line);
    }
  }
  flush();

  return renderedParagraphs.join("\n");
}
