const ESCAPABLE_CHARS: ReadonlySet<string> = new Set([
  "\\",
  "`",
  "*",
  "_",
  "[",
  "]",
  "(",
  ")",
]);

function escapeHtml(input: string): string {
  let result = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    switch (ch) {
      case "&":
        result += "&amp;";
        break;
      case "<":
        result += "&lt;";
        break;
      case ">":
        result += "&gt;";
        break;
      case '"':
        result += "&quot;";
        break;
      case "'":
        result += "&#39;";
        break;
      default:
        result += ch;
        break;
    }
  }
  return result;
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAsciiAlnum(ch: string): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
}

type Piece =
  | { type: "text"; value: string }
  | { type: "code"; html: string }
  | { type: "link"; html: string }
  | { type: "bold" }
  | { type: "emph" };

function tryParseLink(
  line: string,
  start: number,
): { html: string; next: number } | null {
  let k = start + 1;
  const labelChars: string[] = [];
  let closeIndex = -1;

  while (k < line.length) {
    const ch = line[k];
    if (ch === "\\" && k + 1 < line.length && ESCAPABLE_CHARS.has(line[k + 1])) {
      labelChars.push(line[k + 1]);
      k += 2;
    } else if (ch === "[") {
      return null;
    } else if (ch === "]") {
      closeIndex = k;
      break;
    } else {
      labelChars.push(ch);
      k += 1;
    }
  }

  if (closeIndex === -1) return null;
  if (labelChars.length === 0) return null;
  if (closeIndex + 1 >= line.length || line[closeIndex + 1] !== "(") {
    return null;
  }

  const urlStart = closeIndex + 2;
  const urlEnd = line.indexOf(")", urlStart);
  if (urlEnd === -1) return null;

  const url = line.slice(urlStart, urlEnd);
  if (url.length === 0) return null;

  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return null;
  }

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
      p++;
    }
    if (p < url.length && url[p] === ":") {
      const scheme = url.slice(0, p).toLowerCase();
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
        return null;
      }
    }
  }

  const labelHtml = escapeHtml(labelChars.join(""));
  const hrefHtml = escapeHtml(url);
  return {
    html: `<a href="${hrefHtml}">${labelHtml}</a>`,
    next: urlEnd + 1,
  };
}

function parseLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (ch === "\\" && i + 1 < line.length && ESCAPABLE_CHARS.has(line[i + 1])) {
      pieces.push({ type: "text", value: line[i + 1] });
      i += 2;
      continue;
    }

    if (ch === "`") {
      const close = line.indexOf("`", i + 1);
      if (close !== -1) {
        pieces.push({
          type: "code",
          html: "<code>" + escapeHtml(line.slice(i + 1, close)) + "</code>",
        });
        i = close + 1;
        continue;
      }
      pieces.push({ type: "text", value: "`" });
      i += 1;
      continue;
    }

    if (ch === "[") {
      const link = tryParseLink(line, i);
      if (link !== null) {
        pieces.push({ type: "link", html: link.html });
        i = link.next;
        continue;
      }
      pieces.push({ type: "text", value: "[" });
      i += 1;
      continue;
    }

    if (ch === "*" && i + 1 < line.length && line[i + 1] === "*") {
      pieces.push({ type: "bold" });
      i += 2;
      continue;
    }

    if (ch === "_") {
      const before = i > 0 ? line[i - 1] : "";
      const after = i + 1 < line.length ? line[i + 1] : "";
      if (
        before !== "" && after !== "" &&
        isAsciiAlnum(before) && isAsciiAlnum(after)
      ) {
        pieces.push({ type: "text", value: "_" });
      } else {
        pieces.push({ type: "emph" });
      }
      i += 1;
      continue;
    }

    pieces.push({ type: "text", value: ch });
    i += 1;
  }

  return pieces;
}

function renderRow(pieces: Piece[]): string {
  let out = "";
  let i = 0;

  while (i < pieces.length) {
    const piece = pieces[i];

    if (piece.type === "text") {
      out += escapeHtml(piece.value);
      i += 1;
    } else if (piece.type === "code" || piece.type === "link") {
      out += piece.html;
      i += 1;
    } else {
      let j = i + 1;
      while (j < pieces.length && pieces[j].type !== piece.type) {
        j++;
      }

      if (j >= pieces.length || j === i + 1) {
        out += piece.type === "bold" ? "**" : "_";
        i += 1;
      } else {
        const inner = renderRow(pieces.slice(i + 1, j));
        if (piece.type === "bold") {
          out += "<strong>" + inner + "</strong>";
        } else {
          out += "<em>" + inner + "</em>";
        }
        i = j + 1;
      }
    }
  }

  return out;
}

function renderLine(line: string): string {
  return renderRow(parseLine(line));
}

export function render(text: string): string {
  const lines = text.split("\n");
  const paragraphs: string[] = [];
  let current: string[] = [];

  const flush = (): void => {
    if (current.length > 0) {
      paragraphs.push(
        "<p>" + current.map((line) => renderLine(line)).join("<br>") + "</p>",
      );
      current = [];
    }
  };

  for (const line of lines) {
    let blank = true;
    for (let i = 0; i < line.length; i++) {
      if (line[i] !== " " && line[i] !== "\t") {
        blank = false;
        break;
      }
    }
    if (blank) {
      flush();
    } else {
      current.push(line);
    }
  }

  flush();
  return paragraphs.join("\n");
}
