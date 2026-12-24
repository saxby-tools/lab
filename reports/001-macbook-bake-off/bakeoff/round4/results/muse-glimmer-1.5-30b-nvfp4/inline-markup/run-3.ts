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

function isEscapable(ch: string): boolean {
  return ESCAPABLE_CHARS.has(ch);
}

function isAsciiLetter(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAsciiLetterOrDigit(ch: string | undefined): boolean {
  return ch !== undefined && (isAsciiLetter(ch) || isAsciiDigit(ch));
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

function hasAllowedScheme(url: string): boolean {
  if (url.length === 0 || !isAsciiLetter(url.charAt(0))) {
    return true;
  }
  let i = 1;
  while (i < url.length) {
    const ch = url.charAt(i);
    if (
      isAsciiLetter(ch) ||
      isAsciiDigit(ch) ||
      ch === "+" ||
      ch === "." ||
      ch === "-"
    ) {
      i++;
    } else {
      break;
    }
  }
  if (i < url.length && url.charAt(i) === ":") {
    const scheme = url.slice(0, i).toLowerCase();
    return scheme === "http" || scheme === "https" || scheme === "mailto";
  }
  return true;
}

type Token =
  | { kind: "text"; value: string }
  | { kind: "code"; value: string }
  | { kind: "link"; label: string; url: string }
  | { kind: "bold" }
  | { kind: "em" };

interface ParsedLink {
  label: string;
  url: string;
  nextIndex: number;
}

function tryParseLink(line: string, start: number): ParsedLink | null {
  let index = start + 1;
  let label = "";

  while (index < line.length) {
    const ch = line.charAt(index);
    if (
      ch === "\\" &&
      index + 1 < line.length &&
      isEscapable(line.charAt(index + 1))
    ) {
      label += line.charAt(index + 1);
      index += 2;
      continue;
    }
    if (ch === "\\") {
      label += "\\";
      index += 1;
      continue;
    }
    if (ch === "[") {
      return null;
    }
    if (ch === "]") {
      break;
    }
    label += ch;
    index += 1;
  }

  if (index >= line.length) {
    return null;
  }
  if (label.length === 0) {
    return null;
  }
  if (index + 1 >= line.length || line.charAt(index + 1) !== "(") {
    return null;
  }

  const closeParenIndex = line.indexOf(")", index + 2);
  if (closeParenIndex === -1) {
    return null;
  }

  const url = line.slice(index + 2, closeParenIndex);
  if (url.length === 0) {
    return null;
  }
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return null;
    }
  }
  if (!hasAllowedScheme(url)) {
    return null;
  }

  return { label, url, nextIndex: closeParenIndex + 1 };
}

function tokenizeLine(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line.charAt(i);

    if (ch === "\\") {
      if (i + 1 < line.length && isEscapable(line.charAt(i + 1))) {
        tokens.push({ kind: "text", value: line.charAt(i + 1) });
        i += 2;
      } else {
        tokens.push({ kind: "text", value: "\\" });
        i += 1;
      }
    } else if (ch === "`") {
      const nextBacktick = line.indexOf("`", i + 1);
      if (nextBacktick === -1) {
        tokens.push({ kind: "text", value: "`" });
        i += 1;
      } else {
        tokens.push({ kind: "code", value: line.slice(i + 1, nextBacktick) });
        i = nextBacktick + 1;
      }
    } else if (ch === "[") {
      const link = tryParseLink(line, i);
      if (link !== null) {
        tokens.push({ kind: "link", label: link.label, url: link.url });
        i = link.nextIndex;
      } else {
        tokens.push({ kind: "text", value: "[" });
        i += 1;
      }
    } else if (ch === "*") {
      if (i + 1 < line.length && line.charAt(i + 1) === "*") {
        tokens.push({ kind: "bold" });
        i += 2;
      } else {
        tokens.push({ kind: "text", value: "*" });
        i += 1;
      }
    } else if (ch === "_") {
      const prev = i > 0 ? line.charAt(i - 1) : undefined;
      const next = i + 1 < line.length ? line.charAt(i + 1) : undefined;
      if (isAsciiLetterOrDigit(prev) && isAsciiLetterOrDigit(next)) {
        tokens.push({ kind: "text", value: "_" });
        i += 1;
      } else {
        tokens.push({ kind: "em" });
        i += 1;
      }
    } else {
      tokens.push({ kind: "text", value: ch });
      i += 1;
    }
  }

  return tokens;
}

function renderTokens(tokens: Token[], start: number, end: number): string {
  const parts: string[] = [];
  let i = start;

  while (i < end) {
    const token: Token | undefined = tokens[i];
    if (token === undefined) {
      i += 1;
      continue;
    }

    if (token.kind === "text") {
      parts.push(escapeHtml(token.value));
      i += 1;
    } else if (token.kind === "code") {
      parts.push("<code>", escapeHtml(token.value), "</code>");
      i += 1;
    } else if (token.kind === "link") {
      parts.push(
        '<a href="',
        escapeHtml(token.url),
        '">',
        escapeHtml(token.label),
        "</a>",
      );
      i += 1;
    } else {
      let j = i + 1;
      while (j < end) {
        const candidate: Token | undefined = tokens[j];
        if (candidate !== undefined && candidate.kind === token.kind) {
          break;
        }
        j += 1;
      }

      if (j >= end || j === i + 1) {
        parts.push(token.kind === "bold" ? "**" : "_");
        i += 1;
      } else {
        parts.push(token.kind === "bold" ? "<strong>" : "<em>");
        parts.push(renderTokens(tokens, i + 1, j));
        parts.push(token.kind === "bold" ? "</strong>" : "</em>");
        i = j + 1;
      }
    }
  }

  return parts.join("");
}

function renderLine(line: string): string {
  const tokens = tokenizeLine(line);
  return renderTokens(tokens, 0, tokens.length);
}

export function render(text: string): string {
  const paragraphs: string[] = [];
  let currentLines: string[] = [];

  const flush = (): void => {
    if (currentLines.length > 0) {
      paragraphs.push(
        "<p>" + currentLines.map(renderLine).join("<br>") + "</p>",
      );
      currentLines = [];
    }
  };

  for (const line of text.split("\n")) {
    if (/^[ \t]*$/.test(line)) {
      flush();
    } else {
      currentLines.push(line);
    }
  }
  flush();

  return paragraphs.join("\n");
}
