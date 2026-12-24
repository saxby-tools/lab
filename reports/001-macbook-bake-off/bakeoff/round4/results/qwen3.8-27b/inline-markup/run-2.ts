export function render(text: string): string {
  const lines = text.split("\n");
  const paragraphs: string[][] = [];
  let cur: string[] = [];

  for (const line of lines) {
    if (isBlank(line)) {
      if (cur.length > 0) {
        paragraphs.push(cur);
        cur = [];
      }
    } else {
      cur.push(line);
    }
  }
  if (cur.length > 0) paragraphs.push(cur);
  if (paragraphs.length === 0) return "";

  return paragraphs
    .map((p) => `<p>${p.map(renderLine).join("<br>")}</p>`)
    .join("\n");
}

// ---------- helpers ----------

function isBlank(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}

function isAlnum(c: number): boolean {
  return (
    (c >= 48 && c <= 57) ||
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122)
  );
}

function esc(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 38) out += "&amp;";
    else if (c === 60) out += "&lt;";
    else if (c === 62) out += "&gt;";
    else if (c === 34) out += "&quot;";
    else if (c === 39) out += "&#39;";
    else out += s[i];
  }
  return out;
}

// ---------- pieces (step 1) ----------

type Piece =
  | { type: "text"; value: string }
  | { type: "code"; value: string }
  | { type: "link"; href: string; label: string }
  | { type: "bold" }
  | { type: "em" };

const ESC = "\\`*_[]()";
const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function renderLine(line: string): string {
  return processPieces(parseLine(line));
}

function parseLine(line: string): Piece[] {
  const p: Piece[] = [];
  let i = 0;
  const n = line.length;

  while (i < n) {
    const c = line[i];

    // --- escape ---
    if (c === "\\") {
      if (i + 1 < n && ESC.includes(line[i + 1])) {
        addText(p, line[i + 1]);
        i += 2;
        continue;
      }
      addText(p, "\\");
      i++;
      continue;
    }

    // --- code span ---
    if (c === "`") {
      const j = line.indexOf("`", i + 1);
      if (j === -1) {
        addText(p, "`");
        i++;
        continue;
      }
      p.push({ type: "code", value: line.slice(i + 1, j) });
      i = j + 1;
      continue;
    }

    // --- link ---
    if (c === "[") {
      const link = tryLink(line, i);
      if (link !== null) {
        p.push({ type: "link", href: link[0], label: link[1] });
        i = link[2];
        continue;
      }
    }

    // --- bold marker ---
    if (c === "*" && i + 1 < n && line[i + 1] === "*") {
      p.push({ type: "bold" });
      i += 2;
      continue;
    }

    // --- emphasis marker ---
    if (c === "_") {
      const before = i > 0 ? line.charCodeAt(i - 1) : 0;
      const after = i + 1 < n ? line.charCodeAt(i + 1) : 0;
      if (isAlnum(before) && isAlnum(after)) {
        addText(p, "_");
      } else {
        p.push({ type: "em" });
      }
      i++;
      continue;
    }

    // --- plain text ---
    addText(p, c);
    i++;
  }

  return p;
}

function addText(p: Piece[], s: string): void {
  const last = p[p.length - 1];
  if (last !== undefined && last.type === "text") {
    last.value += s;
  } else {
    p.push({ type: "text", value: s });
  }
}

// [label](url)  –  returns [href, label, endIndex] or null
function tryLink(
  line: string,
  start: number,
): [string, string, number] | null {
  let i = start + 1;
  const n = line.length;
  let label = "";
  let has = false;

  // parse label
  while (i < n) {
    const c = line[i];

    if (c === "\\") {
      if (i + 1 < n && ESC.includes(line[i + 1])) {
        label += line[i + 1];
        has = true;
        i += 2;
        continue;
      }
      label += "\\";
      has = true;
      i++;
      continue;
    }

    if (c === "[") return null;

    if (c === "]") {
      if (!has) return null;
      if (i + 1 >= n || line[i + 1] !== "(") return null;

      // parse URL
      let j = i + 2;
      let url = "";
      while (j < n && line[j] !== ")") {
        const code = line.charCodeAt(j);
        if (code <= 0x20 || code === 0x7f) return null;
        url += line[j];
        j++;
      }
      if (j >= n) return null;
      if (url.length === 0) return null;

      // scheme check
      const m = SCHEME_RE.exec(url);
      if (m !== null) {
        const scheme = m[1].toLowerCase();
        if (
          scheme !== "http" &&
          scheme !== "https" &&
          scheme !== "mailto"
        ) {
          return null;
        }
      }

      return [url, label, j + 1];
    }

    label += c;
    has = true;
    i++;
  }

  return null;
}

// ---------- step 2: pair markers ----------

function processPieces(pieces: Piece[]): string {
  let out = "";
  let i = 0;
  const n = pieces.length;

  while (i < n) {
    const piece = pieces[i];

    switch (piece.type) {
      case "bold": {
        let j = i + 1;
        while (j < n && pieces[j].type !== "bold") j++;
        if (j < n && j > i + 1) {
          out += "<strong>" + processPieces(pieces.slice(i + 1, j)) + "</strong>";
          i = j + 1;
        } else {
          out += "**";
          i++;
        }
        break;
      }
      case "em": {
        let j = i + 1;
        while (j < n && pieces[j].type !== "em") j++;
        if (j < n && j > i + 1) {
          out += "<em>" + processPieces(pieces.slice(i + 1, j)) + "</em>";
          i = j + 1;
        } else {
          out += "_";
          i++;
        }
        break;
      }
      case "text":
        out += esc(piece.value);
        i++;
        break;
      case "code":
        out += "<code>" + esc(piece.value) + "</code>";
        i++;
        break;
      case "link":
        out += `<a href="${esc(piece.href)}">${esc(piece.label)}</a>`;
        i++;
        break;
    }
  }

  return out;
}
