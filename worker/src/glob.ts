/**
 * Ripgrep-style glob matcher supporting *, ?, **, [a-z], [!a-z], and {a,b} brace expansion.
 */

const MAX_BRACE_EXPANSIONS = 64;
const MAX_PATTERN_LENGTH = 512;

export class InvalidPatternError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidPatternError";
  }
}

function expandBraces(pattern: string, budget = { remaining: MAX_BRACE_EXPANSIONS }): string[] {
  const open = pattern.indexOf("{");
  if (open === -1) return [pattern];

  let depth = 0;
  let close = -1;
  for (let i = open; i < pattern.length; i++) {
    if (pattern[i] === "{") depth++;
    else if (pattern[i] === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [pattern];

  const prefix = pattern.slice(0, open);
  const suffix = pattern.slice(close + 1);
  const inner = pattern.slice(open + 1, close);

  // Split inner by top-level commas
  const parts: string[] = [];
  let start = 0;
  depth = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "{") depth++;
    else if (inner[i] === "}") depth--;
    else if (inner[i] === "," && depth === 0) {
      parts.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(inner.slice(start));

  const results: string[] = [];
  for (const part of parts) {
    if (budget.remaining <= 0) {
      throw new InvalidPatternError(`Glob brace expansion exceeded limit of ${MAX_BRACE_EXPANSIONS} variants.`);
    }
    for (const expanded of expandBraces(`${prefix}${part}${suffix}`, budget)) {
      budget.remaining--;
      if (budget.remaining < 0) {
        throw new InvalidPatternError(`Glob brace expansion exceeded limit of ${MAX_BRACE_EXPANSIONS} variants.`);
      }
      results.push(expanded);
    }
  }
  return results;
}

function singleGlobToRegex(glob: string): RegExp {
  let rx = "^";
  let i = 0;
  while (i < glob.length) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          rx += "(?:.*/)?";
          i += 3;
          continue;
        }
        rx += ".*";
        i += 2;
        continue;
      }
      rx += "[^/]*";
      i++;
      continue;
    }
    if (ch === "?") {
      rx += "[^/]";
      i++;
      continue;
    }
    if (ch === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end !== -1) {
        let cls = glob.slice(i + 1, end);
        if (cls.startsWith("!")) cls = "^" + cls.slice(1);
        rx += `[${cls}]`;
        i = end + 1;
        continue;
      }
    }
    if ("\\^$.|+()[]{}".includes(ch)) {
      rx += `\\${ch}`;
    } else {
      rx += ch;
    }
    i++;
  }
  rx += "$";
  return new RegExp(rx);
}

export function compileGlob(pattern: string): (path: string) => boolean {
  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new InvalidPatternError(`Glob pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters.`);
  }
  const normalized = pattern.replace(/\\/g, "/").replace(/^\/+/, "");
  const hasSlash = normalized.includes("/");
  const expanded = expandBraces(normalized);
  const regexes = expanded.map((p) => singleGlobToRegex(p));

  return (path: string) => {
    const candidate = path.replace(/\\/g, "/").replace(/^\/+/, "");
    // Ripgrep convention: if pattern has no '/', match against basename or full path
    const basename = candidate.includes("/")
      ? candidate.slice(candidate.lastIndexOf("/") + 1)
      : candidate;
    for (const rx of regexes) {
      if (rx.test(candidate)) return true;
      if (!hasSlash && rx.test(basename)) return true;
    }
    return false;
  };
}

export interface GrepMatch {
  document_id: string;
  path: string;
  line_number: number;
  line: string;
  match_start: number;
  match_end: number;
}

export function grepText(
  documentId: string,
  path: string,
  text: string,
  pattern: string,
  options: { regex?: boolean; caseSensitive?: boolean; maxMatches?: number } = {}
): GrepMatch[] {
  const caseSensitive = options.caseSensitive ?? false;
  const maxMatches = options.maxMatches ?? 50;
  const lines = text.split("\n");
  const matches: GrepMatch[] = [];

  if (pattern.length > MAX_PATTERN_LENGTH) {
    throw new InvalidPatternError(`Search pattern exceeds maximum length of ${MAX_PATTERN_LENGTH} characters.`);
  }

  if (options.regex) {
    const flags = caseSensitive ? "g" : "gi";
    let rx: RegExp;
    try {
      rx = new RegExp(pattern, flags);
    } catch (err) {
      throw new InvalidPatternError(`Invalid regular expression: ${err instanceof Error ? err.message : String(err)}`);
    }
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx];
      rx.lastIndex = 0;
      const m = rx.exec(line);
      if (m) {
        matches.push({
          document_id: documentId,
          path,
          line_number: idx + 1,
          line,
          match_start: m.index,
          match_end: m.index + m[0].length,
        });
        if (matches.length >= maxMatches) break;
      }
    }
    return matches;
  }

  const needle = caseSensitive ? pattern : pattern.toLowerCase();
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const haystack = caseSensitive ? line : line.toLowerCase();
    const pos = haystack.indexOf(needle);
    if (pos !== -1) {
      matches.push({
        document_id: documentId,
        path,
        line_number: idx + 1,
        line,
        match_start: pos,
        match_end: pos + needle.length,
      });
      if (matches.length >= maxMatches) break;
    }
  }
  return matches;
}

export function readLineRange(
  text: string,
  startLine = 1,
  lineCount?: number
): {
  text: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  truncated: boolean;
} {
  const lines = text === "" ? [] : text.split("\n");
  const total = lines.length;
  const safeStart = Math.max(1, Math.floor(startLine));
  const sliceStart = safeStart - 1;
  const sliceEnd =
    lineCount !== undefined && lineCount > 0
      ? Math.min(total, sliceStart + Math.floor(lineCount))
      : total;
  const slice = lines.slice(sliceStart, sliceEnd);
  return {
    text: slice.join("\n"),
    start_line: total === 0 ? 0 : safeStart,
    end_line: total === 0 ? 0 : sliceStart + slice.length,
    total_lines: total,
    truncated: sliceEnd < total,
  };
}
