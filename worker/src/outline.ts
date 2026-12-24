/**
 * Structural Outline Engine, Token Budgeting, and Resilient Fuzzy Text Replacement.
 */

export interface OutlineSymbol {
  name: string;
  kind: string;
  line: number;
  depth: number;
}

export interface DocumentOutline {
  kind: "markdown" | "typescript" | "javascript" | "python" | "go" | "csv" | "json" | "text";
  symbols: OutlineSymbol[];
  schema?: string[];
  sample_rows?: unknown[];
  row_count?: number;
  total_lines: number;
}

export interface BudgetedTextResult {
  text: string;
  truncated: boolean;
  estimated_tokens: number;
}

export interface FuzzyReplaceResult {
  ok: boolean;
  content: string;
  fuzzyMatched: boolean;
}

const TRUNCATION_NOTICE = "\n...[truncated to fit max_tokens budget]...";

function getExtension(path: string): string {
  const clean = path.toLowerCase();
  const slash = clean.lastIndexOf("/");
  const base = slash === -1 ? clean : clean.slice(slash + 1);
  const dot = base.lastIndexOf(".");
  return dot === -1 ? "" : base.slice(dot + 1);
}

function parseCsvRows(text: string, delimiter = ",", maxRows = 10000): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r") {
      if (text[i + 1] === "\n") i++;
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) {
        rows.push(row);
        if (rows.length >= maxRows) return rows;
      }
      row = [];
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.trim() !== "")) {
        rows.push(row);
        if (rows.length >= maxRows) return rows;
      }
      row = [];
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== "")) {
      rows.push(row);
    }
  }

  return rows;
}

function extractMarkdownOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];
  let inFence = false;
  let fenceChar = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    const heading = /^(#{1,4})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      symbols.push({
        name: heading[2].trim(),
        kind: `h${heading[1].length}`,
        line: i + 1,
        depth: heading[1].length,
      });
    }
  }

  return symbols;
}

function extractTsJsOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || /^\s/.test(line)) continue;

    let m: RegExpExecArray | null;

    if ((m = /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/.exec(line))) {
      symbols.push({ name: m[1], kind: "function", line: i + 1, depth: 1 });
      continue;
    }
    if ((m = /^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      symbols.push({ name: m[1], kind: "class", line: i + 1, depth: 1 });
      continue;
    }
    if ((m = /^(?:export\s+)?interface\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      symbols.push({ name: m[1], kind: "interface", line: i + 1, depth: 1 });
      continue;
    }
    if ((m = /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/.exec(line))) {
      symbols.push({ name: m[1], kind: "type", line: i + 1, depth: 1 });
      continue;
    }
    if ((m = /^(?:export\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/.exec(line))) {
      symbols.push({ name: m[1], kind: "enum", line: i + 1, depth: 1 });
      continue;
    }
    if (
      (m =
        /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s*)?(?:<[^>]*>\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=>/.exec(
          line
        ))
    ) {
      symbols.push({ name: m[1], kind: "function", line: i + 1, depth: 1 });
      continue;
    }
    if (
      (m =
        /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?function\b/.exec(
          line
        ))
    ) {
      symbols.push({ name: m[1], kind: "function", line: i + 1, depth: 1 });
      continue;
    }
  }

  return symbols;
}

function extractPythonOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = /^([ \t]*)(async\s+def|def|class)\s+([A-Za-z_]\w*)/.exec(line);
    if (!m) continue;

    const rawIndent = m[1];
    let spaces = 0;
    for (const ch of rawIndent) {
      spaces += ch === "\t" ? 4 : 1;
    }
    const depth = spaces === 0 ? 1 : Math.floor((spaces + 3) / 4) + 1;
    const keyword = m[2];
    const kind =
      keyword === "class"
        ? "class"
        : keyword.startsWith("async")
          ? "async_function"
          : "function";

    symbols.push({
      name: m[3],
      kind,
      line: i + 1,
      depth,
    });
  }

  return symbols;
}

function extractGoOutline(lines: string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;

    if ((m = /^func\s+(\([^)]+\)\s*)?([A-Za-z_]\w*)\s*(?:\[[^\]]*\]\s*)?\(/.exec(line))) {
      const hasReceiver = Boolean(m[1]);
      symbols.push({
        name: m[2],
        kind: hasReceiver ? "method" : "function",
        line: i + 1,
        depth: hasReceiver ? 2 : 1,
      });
      continue;
    }

    if ((m = /^type\s+([A-Za-z_]\w*)\s+(?:\[[^\]]*\]\s*)?(struct|interface)\b/.exec(line))) {
      symbols.push({
        name: m[1],
        kind: m[2],
        line: i + 1,
        depth: 1,
      });
    }
  }

  return symbols;
}

function extractCsvOutline(text: string, delimiter: string, totalLines: number): DocumentOutline {
  const rows = parseCsvRows(text, delimiter);
  if (rows.length === 0) {
    return { kind: "csv", symbols: [], schema: [], sample_rows: [], row_count: 0, total_lines: totalLines };
  }

  const headers = rows[0].map((h, idx) => h.trim() || `col_${idx + 1}`);
  const dataRows = rows.slice(1);
  const sampleRows = dataRows.slice(0, 5).map((r) => {
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = r[c] ?? "";
    }
    return obj;
  });

  const symbols: OutlineSymbol[] = headers.map((col) => ({
    name: col,
    kind: "column",
    line: 1,
    depth: 1,
  }));

  return {
    kind: "csv",
    symbols,
    schema: headers,
    sample_rows: sampleRows,
    row_count: dataRows.length,
    total_lines: totalLines,
  };
}

function findJsonKeyLine(lines: string[], key: string): number {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rx = new RegExp(`^\\s{0,4}"${escaped}"\\s*:`);
  for (let i = 0; i < lines.length; i++) {
    if (rx.test(lines[i])) return i + 1;
  }
  return 1;
}

function extractJsonOutline(text: string, lines: string[]): DocumentOutline {
  try {
    const parsed: unknown = JSON.parse(text);
    if (Array.isArray(parsed)) {
      const keySet = new Set<string>();
      for (const item of parsed.slice(0, 10)) {
        if (item && typeof item === "object" && !Array.isArray(item)) {
          for (const k of Object.keys(item as Record<string, unknown>)) {
            keySet.add(k);
          }
        }
      }
      const schema = Array.from(keySet);
      const symbols: OutlineSymbol[] = schema.map((k) => ({
        name: k,
        kind: "field",
        line: 1,
        depth: 1,
      }));
      return {
        kind: "json",
        symbols,
        schema,
        sample_rows: parsed.slice(0, 3),
        row_count: parsed.length,
        total_lines: lines.length,
      };
    }

    if (parsed && typeof parsed === "object") {
      const keys = Object.keys(parsed as Record<string, unknown>);
      const symbols: OutlineSymbol[] = keys.map((k) => ({
        name: k,
        kind: "key",
        line: findJsonKeyLine(lines, k),
        depth: 1,
      }));
      return {
        kind: "json",
        symbols,
        schema: keys,
        total_lines: lines.length,
      };
    }
  } catch {
    // Fall through on invalid JSON
  }

  return { kind: "json", symbols: [], total_lines: lines.length };
}

/**
 * Extracts structural symbols, headers, or tabular schema from a text document.
 */
export function extractOutline(path: string, text: string): DocumentOutline {
  const lines = text === "" ? [] : text.split(/\r?\n/);
  const totalLines = lines.length;
  const ext = getExtension(path);

  if (ext === "md" || ext === "mdx" || ext === "markdown") {
    return { kind: "markdown", symbols: extractMarkdownOutline(lines), total_lines: totalLines };
  }
  if (ext === "ts" || ext === "tsx" || ext === "mts" || ext === "cts") {
    return { kind: "typescript", symbols: extractTsJsOutline(lines), total_lines: totalLines };
  }
  if (ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") {
    return { kind: "javascript", symbols: extractTsJsOutline(lines), total_lines: totalLines };
  }
  if (ext === "py" || ext === "pyi") {
    return { kind: "python", symbols: extractPythonOutline(lines), total_lines: totalLines };
  }
  if (ext === "go") {
    return { kind: "go", symbols: extractGoOutline(lines), total_lines: totalLines };
  }
  if (ext === "csv" || ext === "tsv") {
    return extractCsvOutline(text, ext === "tsv" ? "\t" : ",", totalLines);
  }
  if (ext === "json" || ext === "jsonc") {
    return extractJsonOutline(text, lines);
  }

  return { kind: "text", symbols: [], total_lines: totalLines };
}

/**
 * Approximates 1 token ≈ 4 characters and safely truncates text to stay within `maxTokens`.
 */
export function applyBudgetedText(text: string, maxTokens?: number): BudgetedTextResult {
  const estimated = Math.ceil(text.length / 4);
  if (maxTokens === undefined || !Number.isFinite(maxTokens) || maxTokens <= 0) {
    return { text, truncated: false, estimated_tokens: estimated };
  }

  const maxChars = Math.max(1, Math.floor(maxTokens * 4));
  if (text.length <= maxChars) {
    return { text, truncated: false, estimated_tokens: estimated };
  }

  let cut = text.slice(0, maxChars);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > Math.floor(maxChars * 0.75)) {
    cut = cut.slice(0, lastNewline);
  }

  const budgeted = `${cut}${TRUNCATION_NOTICE}`;
  return {
    text: budgeted,
    truncated: true,
    estimated_tokens: Math.ceil(budgeted.length / 4),
  };
}

function normalizeWsLine(line: string): string {
  return line.trim().replace(/\s+/g, " ");
}

function leadingWhitespace(line: string): string {
  const m = /^[ \t]*/.exec(line);
  return m ? m[0] : "";
}

function reindentReplacement(
  matchedSrcLines: string[],
  oldLines: string[],
  newLines: string[]
): string[] {
  let srcBaseIndent = "";
  let oldBaseIndent = "";
  for (let i = 0; i < oldLines.length; i++) {
    if (oldLines[i].trim() !== "" && matchedSrcLines[i]?.trim() !== "") {
      srcBaseIndent = leadingWhitespace(matchedSrcLines[i]);
      oldBaseIndent = leadingWhitespace(oldLines[i]);
      break;
    }
  }

  if (srcBaseIndent === oldBaseIndent) {
    return newLines;
  }

  return newLines.map((line) => {
    if (line.trim() === "") return "";
    if (oldBaseIndent.length > 0 && line.startsWith(oldBaseIndent)) {
      return `${srcBaseIndent}${line.slice(oldBaseIndent.length)}`;
    }
    return `${srcBaseIndent}${line.trimStart()}`;
  });
}

/**
 * Replaces `oldText` with `newText` in `source`.
 * Tries exact substring matching first; if not found, falls back to whitespace-normalized
 * line-window anchor matching with automatic indentation preservation.
 */
export function fuzzyReplaceText(
  source: string,
  oldText: string,
  newText: string,
  replaceAll = false
): FuzzyReplaceResult {
  if (!oldText) {
    return { ok: false, content: source, fuzzyMatched: false };
  }

  // 1) Exact match path (avoiding $ special sequences in String.prototype.replace)
  if (source.includes(oldText)) {
    if (replaceAll) {
      return {
        ok: true,
        content: source.split(oldText).join(newText),
        fuzzyMatched: false,
      };
    }
    const idx = source.indexOf(oldText);
    return {
      ok: true,
      content: `${source.slice(0, idx)}${newText}${source.slice(idx + oldText.length)}`,
      fuzzyMatched: false,
    };
  }

  // 2) Whitespace-normalized line-window anchor matching
  const lineEnding = source.includes("\r\n") ? "\r\n" : "\n";
  const srcLines = source.split(/\r?\n/);
  const oldLines = oldText.split(/\r?\n/);
  const newLines = newText.split(/\r?\n/);

  // Trim a single trailing empty line in oldLines/newLines if oldText ended with a newline
  const normOld = oldLines.map(normalizeWsLine);
  const winLen = normOld.length;
  if (winLen === 0 || winLen > srcLines.length) {
    return { ok: false, content: source, fuzzyMatched: false };
  }

  const normSrc = srcLines.map(normalizeWsLine);
  const matchStarts: number[] = [];

  for (let i = 0; i <= srcLines.length - winLen; i++) {
    let matches = true;
    for (let k = 0; k < winLen; k++) {
      if (normSrc[i + k] !== normOld[k]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      matchStarts.push(i);
      if (!replaceAll) break;
      i += winLen - 1;
    }
  }

  if (matchStarts.length === 0) {
    return { ok: false, content: source, fuzzyMatched: false };
  }

  const outLines = [...srcLines];
  for (let idx = matchStarts.length - 1; idx >= 0; idx--) {
    const start = matchStarts[idx];
    const matchedSlice = outLines.slice(start, start + winLen);
    const adjusted = reindentReplacement(matchedSlice, oldLines, newLines);
    outLines.splice(start, winLen, ...adjusted);
  }

  return {
    ok: true,
    content: outLines.join(lineEnding),
    fuzzyMatched: true,
  };
}
