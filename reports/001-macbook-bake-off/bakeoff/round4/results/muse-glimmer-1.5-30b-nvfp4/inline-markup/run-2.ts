type Token =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; url: string }
  | { type: "bold" }
  | { type: "em" };

function isAsciiLetter(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z");
}

function isAsciiDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isAsciiAlnum(ch: string): boolean {
  return isAsciiLetter(ch) || isAsciiDigit(ch);
}

function isEscapable(ch: string): boolean {
  return (
    ch === "\\" ||
    ch === "`" ||
    ch === "*" ||
    ch === "_" ||
    ch === "[" ||
    ch === "]" ||
    ch === "(" ||
    ch === ")"
  );
}

function escapeHtml(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "&") {
      out += "&amp;";
    } else if (ch === "<") {
      out += "&lt;";
    } else if (ch === ">") {
      out += "&gt;";
    } else if (ch === '"') {
      out += "&quot;";
    } else if (ch === "'") {
      out += "&#39;";
    } else {
      out += ch;
    }
  }
  return out;
}

function tryParseLink(
  line: string,
  start: number,
): { label: string; url: string; next: number } | null {
  let i = start + 1;
  let label = "";
  let foundClose = -1;

  while (i < line.length) {
    const ch = line[i];
    if (ch === "\\" && i + 1 < line.length && isEscapable(line[i + 1])) {
      label += line[i + 1];
      i += 2;
      continue;
    }
    if (ch === "]") {
      foundClose = i;
      break;
    }
    if (ch === "[") {
      return null;
    }
    label += ch;
    i += 1;
  }

  if (foundClose === -1) {
    return null;
  }
  if (label.length === 0) {
    return null;
  }
  if (foundClose + 1 >= line.length || line[foundClose + 1] !== "(") {
    return null;
  }

  const urlStart = foundClose + 2;
  const closeParen = line.indexOf(")", urlStart);
  if (closeParen === -1) {
    return null;
  }

  const url = line.slice(urlStart, closeParen);
  if (url.length === 0) {
    return null;
  }
  for (let k = 0; k < url.length; k++) {
    const code = url.charCodeAt(k);
    if (code <= 0x20 || code === 0x7f) {
      return null;
    }
  }

  if (url.length > 0 && isAsciiLetter(url[0])) {
    let j = 1;
    while (
      j < url.length &&
      (isAsciiLetter(url[j]) || isAsciiDigit(url[j]) || url[j] === "+" ||
        url[j] === "." || url[j] === "-")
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

  return { label, url, next: closeParen + 1 };
}

function tokenizeLine(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < line.length) {
    const ch = line[i];

    if (ch === "\\" && i + 1 < line.length && isEscapable(line[i + 1])) {
      tokens.push({ type: "text", value: line[i + 1] });
      i += 2;
      continue;
    }

    if (ch === "`") {
      const next = line.indexOf("`", i + 1);
      if (next !== -1) {
        tokens.push({ type: "code", value: line.slice(i + 1, next) });
        i = next + 1;
        continue;
      }
      tokens.push({ type: "text", value: ch });
      i += 1;
      continue;
    }

    if (ch === "[") {
      const parsed = tryParseLink(line, i);
      if (parsed) {
        tokens.push({ type: "link", label: parsed.label, url: parsed.url });
        i = parsed.next;
        continue;
      }
      tokens.push({ type: "text", value: ch });
      i += 1;
      continue;
    }

    if (ch === "*") {
      if (i + 1 < line.length && line[i + 1] === "*") {
        tokens.push({ type: "bold" });
        i += 2;
        continue;
      }
      tokens.push({ type: "text", value: ch });
      i += 1;
      continue;
    }

    if (ch === "_") {
      const beforeAlnum = i > 0 && isAsciiAlnum(line[i - 1]);
      const afterAlnum = i + 1 < line.length && isAsciiAlnum(line[i + 1]);
      if (beforeAlnum && afterAlnum) {
        tokens.push({ type: "text", value: ch });
      } else {
        tokens.push({ type: "em" });
      }
      i += 1;
      continue;
    }

    tokens.push({ type: "text", value: ch });
    i += 1;
  }

  return tokens;
}

function renderTokens(tokens: Token[]): string {
  let out = "";
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];

    if (tok.type === "bold" || tok.type === "em") {
      let j = -1;
      for (let k = i + 1; k < tokens.length; k++) {
        if (tokens[k].type === tok.type) {
          j = k;
          break;
        }
      }
      if (j !== -1 && j > i + 1) {
        const tag = tok.type === "bold" ? "strong" : "em";
        out += `<${tag}>`;
        out += renderTokens(tokens.slice(i + 1, j));
        out += `</${tag}>`;
        i = j + 1;
      } else {
        out += tok.type === "bold" ? "**" : "_";
        i += 1;
      }
      continue;
    }

    if (tok.type === "text") {
      out += escapeHtml(tok.value);
      i += 1;
      continue;
    }

    if (tok.type === "code") {
      out += "<code>" + escapeHtml(tok.value) + "</code>";
      i += 1;
      continue;
    }

    // link
    out += '<a href="' + escapeHtml(tok.url) + '">' +
      escapeHtml(tok.label) + "</a>";
    i += 1;
  }

  return out;
}

function renderLine(line: string): string {
  return renderTokens(tokenizeLine(line));
}

function isBlankLine(line: string): boolean {
  for (let i = 0; i < line.length; i++) {
    if (line[i] !== " " && line[i] !== "\t") {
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

  return paragraphs.join("\n");
}
