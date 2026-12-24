const ESCAPABLE: ReadonlySet<string> = new Set([
  "\\",
  "`",
  "*",
  "_",
  "[",
  "]",
  "(",
  ")",
]);

type Piece =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; url: string }
  | { type: "bold" }
  | { type: "em" };

interface ParsedLink {
  label: string;
  url: string;
  end: number;
}

function escapeHtml(value: string): string {
  let result = "";
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === "&") result += "&amp;";
    else if (c === "<") result += "&lt;";
    else if (c === ">") result += "&gt;";
    else if (c === '"') result += "&quot;";
    else if (c === "'") result += "&#39;";
    else result += c;
  }
  return result;
}

function isAsciiLetter(c: string): boolean {
  return (c >= "A" && c <= "Z") || (c >= "a" && c <= "z");
}

function isAsciiDigit(c: string): boolean {
  return c >= "0" && c <= "9";
}

function isAsciiAlnum(c: string): boolean {
  return isAsciiLetter(c) || isAsciiDigit(c);
}

function isSchemeChar(c: string): boolean {
  return isAsciiAlnum(c) || c === "+" || c === "." || c === "-";
}

function isBlank(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c !== " " && c !== "\t") return false;
  }
  return true;
}

function parseLink(line: string, start: number): ParsedLink | null {
  let i = start + 1;
  let label = "";

  while (i < line.length) {
    const c = line[i];
    if (c === "\\") {
      if (i + 1 < line.length && ESCAPABLE.has(line[i + 1])) {
        label += line[i + 1];
        i += 2;
      } else {
        label += "\\";
        i += 1;
      }
    } else if (c === "[") {
      return null;
    } else if (c === "]") {
      break;
    } else {
      label += c;
      i += 1;
    }
  }

  if (i >= line.length || line[i] !== "]") return null;
  if (label.length === 0) return null;
  if (i + 1 >= line.length || line[i + 1] !== "(") return null;

  const urlStart = i + 2;
  const closeIndex = line.indexOf(")", urlStart);
  if (closeIndex === -1) return null;

  const url = line.slice(urlStart, closeIndex);
  if (url.length === 0) return null;

  for (let k = 0; k < url.length; k++) {
    const code = url.charCodeAt(k);
    if (code <= 0x20 || code === 0x7f) return null;
  }

  if (url.length > 0 && isAsciiLetter(url[0])) {
    let j = 1;
    while (j < url.length && isSchemeChar(url[j])) j++;
    if (j < url.length && url[j] === ":") {
      const scheme = url.slice(0, j).toLowerCase();
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
        return null;
      }
    }
  }

  return { label, url, end: closeIndex + 1 };
}

function parseLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;

  while (i < line.length) {
    const c = line[i];

    if (c === "\\") {
      if (i + 1 < line.length && ESCAPABLE.has(line[i + 1])) {
        pieces.push({ type: "text", value: line[i + 1] });
        i += 2;
      } else {
        pieces.push({ type: "text", value: "\\" });
        i += 1;
      }
    } else if (c === "`") {
      const next = line.indexOf("`", i + 1);
      if (next !== -1) {
        pieces.push({ type: "code", value: line.slice(i + 1, next) });
        i = next + 1;
      } else {
        pieces.push({ type: "text", value: "`" });
        i += 1;
      }
    } else if (c === "[") {
      const link = parseLink(line, i);
      if (link !== null) {
        pieces.push({ type: "link", label: link.label, url: link.url });
        i = link.end;
      } else {
        pieces.push({ type: "text", value: "[" });
        i += 1;
      }
    } else if (c === "*" && i + 1 < line.length && line[i + 1] === "*") {
      pieces.push({ type: "bold" });
      i += 2;
    } else if (c === "_") {
      const prev = i > 0 ? line[i - 1] : undefined;
      const next = i + 1 < line.length ? line[i + 1] : undefined;
      if (
        prev !== undefined && next !== undefined &&
        isAsciiAlnum(prev) && isAsciiAlnum(next)
      ) {
        pieces.push({ type: "text", value: "_" });
      } else {
        pieces.push({ type: "em" });
      }
      i += 1;
    } else {
      pieces.push({ type: "text", value: c });
      i += 1;
    }
  }

  return pieces;
}

function renderPieces(pieces: Piece[]): string {
  let result = "";
  let i = 0;

  while (i < pieces.length) {
    const piece = pieces[i];

    if (piece.type === "bold" || piece.type === "em") {
      let j = -1;
      for (let k = i + 1; k < pieces.length; k++) {
        if (pieces[k].type === piece.type) {
          j = k;
          break;
        }
      }

      if (j !== -1 && j > i + 1) {
        const open = piece.type === "bold" ? "<strong>" : "<em>";
        const close = piece.type === "bold" ? "</strong>" : "</em>";
        result += open;
        result += renderPieces(pieces.slice(i + 1, j));
        result += close;
        i = j + 1;
      } else {
        result += piece.type === "bold" ? "**" : "_";
        i += 1;
      }
    } else if (piece.type === "code") {
      result += "<code>" + escapeHtml(piece.value) + "</code>";
      i += 1;
    } else if (piece.type === "link") {
      result += '<a href="' + escapeHtml(piece.url) + '">' +
        escapeHtml(piece.label) + "</a>";
      i += 1;
    } else {
      result += escapeHtml(piece.value);
      i += 1;
    }
  }

  return result;
}

function renderLine(line: string): string {
  return renderPieces(parseLine(line));
}

export function render(text: string): string {
  const lines = text.split("\n");
  const paragraphs: string[][] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (isBlank(line)) {
      if (current.length > 0) {
        paragraphs.push(current);
        current = [];
      }
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) paragraphs.push(current);

  return paragraphs
    .map((paragraph) => "<p>" + paragraph.map(renderLine).join("<br>") + "</p>")
    .join("\n");
}
