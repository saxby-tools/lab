/**
 * Renders a simplified markdown-like markup into safe HTML.
 * 
 * Constraints:
 * - HTML escaping for all textual content and attributes.
 * - Paragraphs separated by blank lines (empty or only spaces/tabs).
 * - Paragraphs wrap lines in <p> and join them with <br>.
 * - Markup does not cross line boundaries.
 * - Two-step processing: 
 *   1. Identify atoms: Escapes, Code spans, Links, Bold/Emphasis markers.
 *   2. Pair markers: Handle nested Bold/Emphasis with specific pairing rules.
 */

type Token =
  | { type: 'text'; value: string }
  | { type: 'code'; value: string }
  | { type: 'link'; label: string; url: string }
  | { type: 'bold' }
  | { type: 'emph' };

function escapeHTML(text: string): string {
  return text.replace(/[&<>"']/g, (m) => {
    switch (m) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return m;
    }
  });
}

function isAlNum(char: string | undefined): boolean {
  return /^[a-zA-Z0-9]$/.test(char || '');
}

function tryParseLink(line: string, startIdx: number): { success: boolean; label?: string; url?: string; nextIdx: number } {
  let i = startIdx + 1; // Skip '['
  let label = "";
  let foundEndBracket = false;

  while (i < line.length) {
    if (line[i] === '\\') {
      const next = line[i + 1];
      if (next && " `*_[ ]()".includes(next)) {
        label += next;
        i += 2;
        continue;
      }
    }
    if (line[i] === '[') return { success: false, nextIdx: startIdx + 1 };
    if (line[i] === ']') {
      foundEndBracket = true;
      break;
    }
    label += line[i];
    i++;
  }

  if (!foundEndBracket || label.length === 0) return { success: false, nextIdx: startIdx + 1 };
  if (line[i + 1] !== '(') return { success: false, nextIdx: startIdx + 1 };

  let url = "";
  let j = i + 2; // Skip ']' and '('
  while (j < line.length && line[j] !== ')') {
    url += line[j];
    j++;
  }

  if (j === line.length || url.length === 0) return { success: false, nextIdx: startIdx + 1 };
  if (line[j] !== ')') return { success: false, nextIdx: startIdx + 1 };

  for (let k = 0; k < url.length; k++) {
    const code = url.charCodeAt(k);
    if (code <= 0x20 || code === 0x7F) return { success: false, nextIdx: startIdx + 1 };
  }

  const schemeMatch = url.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme !== 'http' && scheme !== 'https' && scheme !== 'mailto') {
      return { success: false, nextIdx: startIdx + 1 };
    }
  }

  return { success: true, label, url, nextIdx: j + 1 };
}

function parseStep1(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < line.length) {
    const char = line[i];

    if (char === '\\') {
      const next = line[i + 1];
      if (next && " `*_[ ]()".includes(next)) {
        tokens.push({ type: 'text', value: next });
        i += 2;
        continue;
      }
      tokens.push({ type: 'text', value: '\\' });
      i++;
    } else if (char === '`') {
      const endIdx = line.indexOf('`', i + 1);
      if (endIdx !== -1) {
        tokens.push({ type: 'code', value: line.slice(i + 1, endIdx) });
        i = endIdx + 1;
      } else {
        tokens.push({ type: 'text', value: '`' });
        i++;
      }
    } else if (char === '[') {
      const link = tryParseLink(line, i);
      if (link.success) {
        tokens.push({ type: 'link', label: link.label!, url: link.url! });
        i = link.nextIdx;
      } else {
        tokens.push({ type: 'text', value: '[' });
        i = link.nextIdx;
      }
    } else if (char === '*' && line[i + 1] === '*') {
      tokens.push({ type: 'bold' });
      i += 2;
    } else if (char === '_') {
      if (!(isAlNum(line[i - 1]) && isAlNum(line[i + 1]))) {
        tokens.push({ type: 'emph' });
      } else {
        tokens.push({ type: 'text', value: '_' });
      }
      i++;
    } else {
      tokens.push({ type: 'text', value: char });
      i++;
    }
  }

  // Consolidate adjacent text tokens for efficiency
  const consolidated: Token[] = [];
  for (const t of tokens) {
    const last = consolidated[consolidated.length - 1];
    if (last && last.type === 'text' && t.type === 'text') {
      (last as { value: string }).value += (t as { value: string }).value;
    } else {
      consolidated.push(t);
    }
  }
  return consolidated;
}

function renderToken(t: Token): string {
  switch (t.type) {
    case 'text': return escapeHTML(t.value);
    case 'code': return `<code>${escapeHTML(t.value)}</code>`;
    case 'link': return `<a href="${escapeHTML(t.url)}">${escapeHTML(t.label)}</a>`;
    case 'bold': return '**';
    case 'emph': return '_';
  }
}

function processMarkers(tokens: Token[]): string {
  let result = "";
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.type === 'bold' || t.type === 'emph') {
      const closeIdx = tokens.findIndex((tok, idx) => idx > i && tok.type === t.type);
      if (closeIdx !== -1 && closeIdx > i + 1) {
        const inner = processMarkers(tokens.slice(i + 1, closeIdx));
        const tag = t.type === 'bold' ? 'strong' : 'em';
        result += `<${tag}>${inner}</${tag}>`;
        i = closeIdx + 1;
        continue;
      }
    }
    result += renderToken(t);
    i++;
  }
  return result;
}

function renderLine(line: string): string {
  const tokens = parseStep1(line);
  return processMarkers(tokens);
}

export function render(text: string): string {
  const lines = text.split('\n');
  const paragraphs: string[] = [];
  let currentParagraphLines: string[] = [];

  for (const line of lines) {
    const isBlank = /^[ \t]*$/.test(line);
    if (isBlank) {
      if (currentParagraphLines.length > 0) {
        paragraphs.push(`<p>${currentParagraphLines.join('<br>')}</p>`);
        currentParagraphLines = [];
      }
    } else {
      currentParagraphLines.push(renderLine(line));
    }
  }

  if (currentParagraphLines.length > 0) {
    paragraphs.push(`<p>${currentParagraphLines.join('<br>')}</p>`);
  }

  return paragraphs.join('\n');
}
