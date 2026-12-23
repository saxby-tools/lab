const ESCAPABLE_CHARS = new Set<string>([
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

function isAsciiAlnum(ch: string): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

type Piece =
  | { type: "text"; text: string }
  | { type: "code"; text: string }
  | { type: "link"; label: string; url: string }
  | { type: "bold" }
  | { type: "em" };

interface LinkParseResult {
  label: string;
  url: string;
  end: number;
}

function tryParseLink(line: string, start: number): LinkParseResult | null {
  let j = start + 1;
  let label = "";

  while (j < line.length) {
    const ch = line[j];
    if (
      ch === "\\" &&
      j + 1 < line.length &&
      ESCAPABLE_CHARS.has(line[j + 1])
    ) {
      label += line[j + 1];
      j += 2;
      continue;
    }
    if (ch === "]") {
      break;
    }
    if (ch === "[") {
      return null;
    }
    label += ch;
    j += 1;
  }

  if (j >= line.length || line[j] !== "]") {
    return null;
  }
  if (label.length === 0) {
    return null;
  }
  if (j + 1 >= line.length || line[j + 1] !== "(") {
    return null;
  }

  const urlStart = j + 2;
  const close = line.indexOf(")", urlStart);
  if (close === -1) {
    return null;
  }

  const url = line.slice(urlStart, close);
  if (url.length === 0) {
    return null;
  }

  for (let k = 0; k < url.length; k++) {
    const code = url.charCodeAt(k);
    if (code <= 0x20 || code === 0x7f) {
      return null;
    }
  }

  let scheme: string | null = null;
  if (url.length > 0 && isAsciiLetter(url[0])) {
    let p = 1;
    while (
      p < url.length &&
      (isAsciiLetter(url[p]) ||
        isAsciiDigit(url[p]) ||
        url[p] === "+" ||
        url[p] === "." ||
        url[p] === "-")
    ) {
      p += 1;
    }
    if (p < url.length && url[p] === ":") {
      scheme = url.slice(0, p);
    }
  }

  if (scheme !== null) {
    const lower = scheme.toLowerCase();
    if (lower !== "http" && lower !== "https" && lower !== "mailto") {
      return null;
    }
  }

  return { label, url, end: close + 1 };
}

function parseLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (
      ch === "\\" &&
      i + 1 < line.length &&
      ESCAPABLE_CHARS.has(line[i + 1])
    ) {
      pieces.push({ type: "text", text: line[i + 1] });
      i += 2;
      continue;
    }

    if (ch === "`") {
      const next = line.indexOf("`", i + 1);
      if (next !== -1) {
        pieces.push({ type: "code", text: line.slice(i + 1, next) });
        i = next + 1;
      } else {
        pieces.push({ type: "text", text: "`" });
        i += 1;
      }
      continue;
    }

    if (ch === "[") {
      const link = tryParseLink(line, i);
      if (link !== null) {
        pieces.push({ type: "link", label: link.label, url: link.url });
        i = link.end;
      } else {
        pieces.push({ type: "text", text: "[" });
        i += 1;
      }
      continue;
    }

    if (ch === "*") {
      if (i + 1 < line.length && line[i + 1] === "*") {
        pieces.push({ type: "bold" });
        i += 2;
      } else {
        pieces.push({ type: "text", text: "*" });
        i += 1;
      }
      continue;
    }

    if (ch === "_") {
      if (
        i > 0 &&
        i + 1 < line.length &&
        isAsciiAlnum(line[i - 1]) &&
        isAsciiAlnum(line[i + 1])
      ) {
        pieces.push({ type: "text", text: "_" });
      } else {
        pieces.push({ type: "em" });
      }
      i += 1;
      continue;
    }

    pieces.push({ type: "text", text: ch });
    i += 1;
  }

  return pieces;
}

function renderPieces(pieces: Piece[]): string {
  let out = "";
  let i = 0;

  while (i < pieces.length) {
    const piece = pieces[i];

    switch (piece.type) {
      case "text":
        out += escapeHtml(piece.text);
        i += 1;
        break;
      case "code":
        out += "<code>" + escapeHtml(piece.text) + "</code>";
        i += 1;
        break;
      case "link":
        out +=
          '<a href="' + escapeHtml(piece.url) + '">' +
          escapeHtml(piece.label) +
          "</a>";
        i += 1;
        break;
      case "bold":
      case "em": {
        let close = -1;
        for (let j = i + 1; j < pieces.length; j++) {
          if (pieces[j].type === piece.type) {
            close = j;
            break;
          }
        }
        if (close === -1 || close === i + 1) {
          out += piece.type === "bold" ? "**" : "_";
          i += 1;
        } else {
          const inner = renderPieces(pieces.slice(i + 1, close));
          out += piece.type === "bold"
            ? "<strong>" + inner + "</strong>"
            : "<em>" + inner + "</em>";
          i = close + 1;
        }
        break;
      }
    }
  }

  return out;
}

function renderLine(line: string): string {
  return renderPieces(parseLine(line));
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch !== " " && ch !== "\t") {
      return false;
    }
  }
  return true;
}

export function render(text: string): string {
  const lines = text.split("\n");
  const paragraphs: string[] = [];
  let current: string[] = [];

  const flush = () => {
    if (current.length > 0) {
      paragraphs.push(
        "<p>" + current.map((line) => renderLine(line)).join("<br>") + "</p>",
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

  return paragraphs.join("\n");
}
