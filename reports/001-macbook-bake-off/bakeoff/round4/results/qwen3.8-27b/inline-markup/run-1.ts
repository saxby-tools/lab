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
    .map((p) => "<p>" + p.map(renderLine).join("<br>") + "</p>")
    .join("\n");
}

// ── helpers ────────────────────────────────────────────────────────────────

function isBlank(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}

function escapeHtml(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "&") out += "&amp;";
    else if (c === "<") out += "&lt;";
    else if (c === ">") out += "&gt;";
    else if (c === '"') out += "&quot;";
    else if (c === "'") out += "&#39;";
    else out += c;
  }
  return out;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiLetter(code) || isAsciiDigit(code);
}

// ── Step 1: parse a single line into pieces ───────────────────────────────

type Piece =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; label: string; url: string }
  | { type: "bold-marker" }
  | { type: "em-marker" };

const SPECIAL = "\\`*_[]()";

function parseLine(line: string): Piece[] {
  const pieces: Piece[] = [];
  let i = 0;
  const n = line.length;

  while (i < n) {
    const ch = line[i];

    // 1. Escape
    if (ch === "\\") {
      if (i + 1 < n && SPECIAL.includes(line[i + 1])) {
        pieces.push({ type: "text", value: line[i + 1] });
        i += 2;
        continue;
      }
      pieces.push({ type: "text", value: "\\" });
      i++;
      continue;
    }

    // 2. Code span
    if (ch === "`") {
      let end = -1;
      for (let j = i + 1; j < n; j++) {
        if (line[j] === "`") {
          end = j;
          break;
        }
      }
      if (end === -1) {
        pieces.push({ type: "text", value: "`" });
        i++;
        continue;
      }
      pieces.push({ type: "code", value: line.slice(i + 1, end) });
      i = end + 1;
      continue;
    }

    // 3. Link
    if (ch === "[") {
      const link = tryParseLink(line, i);
      if (link !== null) {
        pieces.push(link.piece);
        i = link.end;
        continue;
      }
      pieces.push({ type: "text", value: "[" });
      i++;
      continue;
    }

    // 4. Bold marker (**)
    if (ch === "*" && i + 1 < n && line[i + 1] === "*") {
      pieces.push({ type: "bold-marker" });
      i += 2;
      continue;
    }

    // 5. Emphasis marker (_)
    if (ch === "_") {
      const before = i > 0 ? line.charCodeAt(i - 1) : 0;
      const after = i + 1 < n ? line.charCodeAt(i + 1) : 0;
      if (!(isAsciiAlnum(before) && isAsciiAlnum(after))) {
        pieces.push({ type: "em-marker" });
        i++;
        continue;
      }
    }

    // 6. Plain text
    pieces.push({ type: "text", value: ch });
    i++;
  }

  return pieces;
}

function tryParseLink(
  line: string,
  start: number,
): { piece: Piece; end: number } | null {
  let i = start + 1;
  const n = line.length;
  let label = "";

  while (i < n) {
    // Escape inside label
    if (line[i] === "\\") {
      if (i + 1 < n && SPECIAL.includes(line[i + 1])) {
        label += line[i + 1];
        i += 2;
        continue;
      }
      label += "\\";
      i++;
      continue;
    }

    // Closing bracket of label
    if (line[i] === "]") {
      if (label.length === 0) return null;
      if (i + 1 >= n || line[i + 1] !== "(") return null;

      // Parse URL
      const urlStart = i + 2;
      let urlEnd = -1;
      for (let j = urlStart; j < n; j++) {
        if (line[j] === ")") {
          urlEnd = j;
          break;
        }
      }
      if (urlEnd === -1) return null;

      const url = line.slice(urlStart, urlEnd);
      if (url.length === 0) return null;

      // URL must not contain chars ≤ U+0020 or U+007F
      for (let j = 0; j < url.length; j++) {
        const code = line.charCodeAt(urlStart + j);
        if (code <= 0x20 || code === 0x7f) return null;
      }

      // Scheme check
      if (!hasValidScheme(url)) return null;

      return {
        piece: { type: "link", label, url },
        end: urlEnd + 1,
      };
    }

    // Unescaped [ in label → invalid
    if (line[i] === "[") return null;

    label += line[i];
    i++;
  }

  return null;
}

function hasValidScheme(url: string): boolean {
  let i = 0;
  if (i >= url.length || !isAsciiLetter(url.charCodeAt(i))) return true;
  i++;
  while (i < url.length) {
    const c = url[i];
    const code = url.charCodeAt(i);
    if (isAsciiLetter(code) || isAsciiDigit(code) || c === "+" || c === "." || c === "-") {
      i++;
    } else {
      break;
    }
  }
  if (i >= url.length || url[i] !== ":") return true;
  const scheme = url.slice(0, i).toLowerCase();
  return scheme === "http" || scheme === "https" || scheme === "mailto";
}

// ── Step 2: pair markers and render ────────────────────────────────────────

function renderLine(line: string): string {
  return renderPieces(parseLine(line));
}

function renderPieces(pieces: Piece[]): string {
  // Find the first marker
  let firstMarker = -1;
  for (let i = 0; i < pieces.length; i++) {
    if (pieces[i].type === "bold-marker" || pieces[i].type === "em-marker") {
      firstMarker = i;
      break;
    }
  }

  if (firstMarker === -1) {
    return pieces.map(renderPiece).join("");
  }

  const markerKind = pieces[firstMarker].type; // "bold-marker" | "em-marker"

  // Find the nearest later marker of the same kind
  let nearest = -1;
  for (let i = firstMarker + 1; i < pieces.length; i++) {
    if (pieces[i].type === markerKind) {
      nearest = i;
      break;
    }
  }

  // No later marker, or no piece between → this marker is plain text
  if (nearest === -1 || nearest === firstMarker + 1) {
    return renderPiece(pieces[firstMarker]) + renderPieces(pieces.slice(firstMarker + 1));
  }

  // Open/close pair
  const innerHtml = renderPieces(pieces.slice(firstMarker + 1, nearest));
  const tag = markerKind === "bold-marker" ? "strong" : "em";
  const before = pieces.slice(0, firstMarker).map(renderPiece).join("");
  const after = renderPieces(pieces.slice(nearest + 1));

  return before + `<${tag}>${innerHtml}</${tag}>` + after;
}

function renderPiece(piece: Piece): string {
  switch (piece.type) {
    case "text":
      return escapeHtml(piece.value);
    case "code":
      return "<code>" + escapeHtml(piece.value) + "</code>";
    case "link":
      return `<a href="${escapeHtml(piece.url)}">${escapeHtml(piece.label)}</a>`;
    case "bold-marker":
      return "**";
    case "em-marker":
      return "_";
    default: {
      const _exhaustive: never = piece;
      return "";
    }
  }
}
