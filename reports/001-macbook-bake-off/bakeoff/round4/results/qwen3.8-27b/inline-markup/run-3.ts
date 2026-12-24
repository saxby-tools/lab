export function render(text: string): string {
  const lines = text.split("\n");
  const paragraphs: string[][] = [];
  let current: string[] = [];

  for (const line of lines) {
    if (/^[ \t]*$/.test(line)) {
      if (current.length > 0) {
        paragraphs.push(current);
        current = [];
      }
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    paragraphs.push(current);
  }

  if (paragraphs.length === 0) return "";

  return paragraphs
    .map((para) => "<p>" + para.map(renderLine).join("<br>") + "</p>")
    .join("\n");
}

// ── piece model ───────────────────────────────────────────────────

type Piece =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; url: string }
  | { type: "bold" }
  | { type: "em" };

const ESC = "\\`*_[]()";

// ── line rendering ────────────────────────────────────────────────

function renderLine(line: string): string {
  return pairAndRender(parseInline(line));
}

// ── Step 1: scan the line left-to-right ──────────────────────────

function parseInline(line: string): Piece[] {
  const pieces: Piece[] = [];
  let buf = "";
  let i = 0;

  function flush() {
    if (buf) {
      pieces.push({ type: "text", value: buf });
      buf = "";
    }
  }

  while (i < line.length) {
    const ch = line[i];

    // Backslash escape
    if (ch === "\\") {
      if (i + 1 < line.length && ESC.includes(line[i + 1])) {
        buf += line[i + 1];
        i += 2;
      } else {
        buf += "\\";
        i++;
      }
      continue;
    }

    // Code span
    if (ch === "`") {
      const end = line.indexOf("`", i + 1);
      if (end !== -1) {
        flush();
        pieces.push({ type: "code", value: line.slice(i + 1, end) });
        i = end + 1;
      } else {
        buf += "`";
        i++;
      }
      continue;
    }

    // Link
    if (ch === "[") {
      const link = tryParseLink(line, i);
      if (link) {
        flush();
        pieces.push({ type: "link", label: link.label, url: link.url });
        i = link.end;
      } else {
        buf += "[";
        i++;
      }
      continue;
    }

    // Bold marker (**)
    if (ch === "*" && i + 1 < line.length && line[i + 1] === "*") {
      flush();
      pieces.push({ type: "bold" });
      i += 2;
      continue;
    }

    // Emphasis marker (_)
    if (ch === "_") {
      const bc = i > 0 ? line.charCodeAt(i - 1) : -1;
      const ac = i + 1 < line.length ? line.charCodeAt(i + 1) : -1;
      if (isAlnum(bc) && isAlnum(ac)) {
        buf += "_";
        i++;
        continue;
      }
      flush();
      pieces.push({ type: "em" });
      i++;
      continue;
    }

    // Plain character
    buf += ch;
    i++;
  }

  flush();
  return pieces;
}

// ── link parsing ──────────────────────────────────────────────────

function tryParseLink(
  line: string,
  start: number,
): { label: string; url: string; end: number } | null {
  let j = start + 1;
  let label = "";

  // Parse label: escapes apply; bare [ fails; first unescaped ] ends it
  while (j < line.length) {
    if (line[j] === "\\") {
      if (j + 1 < line.length && ESC.includes(line[j + 1])) {
        label += line[j + 1];
        j += 2;
        continue;
      }
      label += "\\";
      j++;
      continue;
    }
    if (line[j] === "[") return null;
    if (line[j] === "]") break;
    label += line[j];
    j++;
  }

  if (label.length === 0 || j >= line.length) return null;
  j++; // consume ]

  if (j >= line.length || line[j] !== "(") return null;
  j++; // consume (

  // URL runs until the next ) in the line
  let k = j;
  while (k < line.length && line[k] !== ")") k++;
  if (k >= line.length) return null;

  const url = line.slice(j, k);
  if (url.length === 0) return null;

  // URL must not contain control chars or DEL
  for (let m = 0; m < url.length; m++) {
    const c = url.charCodeAt(m);
    if (c <= 0x20 || c === 0x7f) return null;
  }

  // Scheme check: if the URL begins with a scheme, it must be http/https/mailto
  const first = line.charCodeAt(j);
  if ((first >= 65 && first <= 90) || (first >= 97 && first <= 122)) {
    let p = j + 1;
    while (p < k) {
      const c = line.charCodeAt(p);
      if (
        (c >= 48 && c <= 57) ||
        (c >= 65 && c <= 90) ||
        (c >= 97 && c <= 122) ||
        c === 43 || // +
        c === 46 || // .
        c === 45    // -
      ) {
        p++;
      } else {
        break;
      }
    }
    if (p < k && line.charCodeAt(p) === 58 /* : */) {
      const scheme = line.slice(j, p).toLowerCase();
      if (scheme !== "http" && scheme !== "https" && scheme !== "mailto") {
        return null;
      }
    }
  }

  return { label, url, end: k + 1 };
}

// ── Step 2: pair markers and render ───────────────────────────────

function pairAndRender(pieces: Piece[]): string {
  let out = "";
  let i = 0;

  while (i < pieces.length) {
    const piece = pieces[i];

    if (piece.type === "bold" || piece.type === "em") {
      const target = piece.type;
      let j = i + 1;
      while (j < pieces.length && pieces[j].type !== target) j++;

      if (j < pieces.length && j > i + 1) {
        const inner = pairAndRender(pieces.slice(i + 1, j));
        const tag = target === "bold" ? "strong" : "em";
        out += `<${tag}>${inner}</${tag}>`;
        i = j + 1;
      } else {
        out += target === "bold" ? "**" : "_";
        i++;
      }
    } else {
      out += renderPiece(piece);
      i++;
    }
  }

  return out;
}

function renderPiece(piece: Piece): string {
  switch (piece.type) {
    case "text":
      return escapeHtml(piece.value);
    case "code":
      return "<code>" + escapeHtml(piece.value) + "</code>";
    case "link":
      return `<a href="${escapeHtml(piece.url)}">${escapeHtml(piece.label)}</a>`;
    default:
      return "";
  }
}

// ── helpers ───────────────────────────────────────────────────────

function isAlnum(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
