/**
 * Automatic PDF / Office / Image / HTML / CSV -> Markdown extraction.
 * Uses Cloudflare Workers AI `env.AI.toMarkdown(...)` when bound, with fast pure-JS
 * fallbacks so `?view=markdown` works locally and on Free Workers accounts too.
 */

interface OptionalAiBinding {
  toMarkdown?: (
    files: Array<{ name: string; blob: Blob }>
  ) => Promise<Array<{ name: string; data?: string; format?: string; error?: string }>>;
}

export interface MarkdownExtractionResult {
  markdown: string;
  extractor: string;
}

function csvToMarkdownTable(csvText: string): string {
  const lines = csvText
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => l.trim().length > 0)
    .slice(0, 200);
  if (lines.length === 0) return "_Empty CSV file._";

  const parseRow = (line: string): string[] => {
    const cells: string[] = [];
    let cur = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === "," && !inQuotes) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  };

  const rows = lines.map(parseRow);
  const colCount = Math.max(...rows.map((r) => r.length));
  const pad = (r: string[]) =>
    Array.from({ length: colCount }, (_, idx) => (r[idx] || "").replace(/\|/g, "\\|"));

  const header = pad(rows[0]);
  const sep = header.map(() => "---");
  const body = rows.slice(1).map(pad);
  return [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
}

function htmlToMarkdown(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n")
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, "- $1\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extracts printable text operators `(text) Tj` / `[(a)(b)] TJ` from uncompressed PDF streams.
 * Works cleanly for simple/text PDFs when Workers AI binding is not configured.
 */
function fallbackExtractPdfText(bytes: Uint8Array, filename: string): string {
  const latin1 = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 2_000_000)));
  const extracted: string[] = [];

  // Match PDF text string literals inside Tj / TJ blocks
  const tjRe = /\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj/g;
  let m: RegExpExecArray | null;
  while ((m = tjRe.exec(latin1)) !== null) {
    const cleaned = m[1]
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "")
      .replace(/\\t/g, " ")
      .replace(/\\\(/g, "(")
      .replace(/\\\)/g, ")")
      .replace(/\\\\/g, "\\")
      .trim();
    if (cleaned.length >= 2) extracted.push(cleaned);
    if (extracted.length > 500) break;
  }

  if (extracted.length > 0) {
    return `# ${filename}\n\n${extracted.join("\n")}`;
  }
  return `# ${filename}\n\n_Binary PDF (${bytes.byteLength.toLocaleString()} bytes). Bind Cloudflare Workers AI (\`AI\`) in \`wrangler.jsonc\` for full OCR and compressed PDF-to-Markdown extraction._`;
}

/**
 * Extracts readable XML text fragments from uncompressed Office / XML payloads or summarizes binary blobs.
 */
function fallbackExtractBinaryMarkdown(bytes: Uint8Array, path: string, format: string): string {
  const filename = path.split("/").pop() || path;
  const lower = path.toLowerCase();

  if (format === "application/pdf" || lower.endsWith(".pdf")) {
    return fallbackExtractPdfText(bytes, filename);
  }

  if (format.startsWith("image/")) {
    return `# Image: ${filename}\n\n- **Path:** \`${path}\`\n- **Format:** \`${format}\`\n- **Size:** ${bytes.byteLength.toLocaleString()} bytes\n\n_Tip: Enable Cloudflare Workers AI (\`AI\`) binding in \`wrangler.jsonc\` to automatically extract text and image descriptions into Markdown._`;
  }

  // Try to decode readable UTF-8 XML text if present (e.g. uncompressed XML/SVG/ODT text)
  if (lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
    const snippet = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(
      bytes.subarray(0, Math.min(bytes.byteLength, 512_000))
    );
    const xmlMatches = snippet.match(/<w:t[^>]*>([^<]+)<\/w:t>|<t[^>]*>([^<]+)<\/t>/g);
    if (xmlMatches && xmlMatches.length > 0) {
      const text = xmlMatches
        .map((tag) => tag.replace(/<[^>]+>/g, ""))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text.length > 0) {
        return `# ${filename}\n\n${text}`;
      }
    }
    return `# ${filename}\n\n- **Office Document** (\`${format}\`, ${bytes.byteLength.toLocaleString()} bytes)\n\n_Bind Cloudflare Workers AI (\`AI\`) in \`wrangler.jsonc\` to enable full \`toMarkdown\` extraction for compressed Office files._`;
  }

  return `# ${filename}\n\n- **Binary file** (\`${format}\`, ${bytes.byteLength.toLocaleString()} bytes)`;
}

export async function extractMarkdownView(params: {
  env: Env;
  path: string;
  format: string;
  isBinary: boolean;
  bytes: Uint8Array;
}): Promise<MarkdownExtractionResult> {
  const { env, path, format, isBinary, bytes } = params;
  const filename = path.split("/").pop() || path;
  const lower = path.toLowerCase();

  // 1. Text/code files convert directly without external calls
  if (!isBinary) {
    const text = new TextDecoder().decode(bytes);
    if (format === "text/markdown" || lower.endsWith(".md") || lower.endsWith(".mdx")) {
      return { markdown: text, extractor: "passthrough-markdown" };
    }
    if (format === "text/csv" || lower.endsWith(".csv")) {
      return { markdown: `# ${filename}\n\n${csvToMarkdownTable(text)}`, extractor: "builtin-csv" };
    }
    if (format === "text/html" || lower.endsWith(".html") || lower.endsWith(".htm")) {
      return { markdown: htmlToMarkdown(text), extractor: "builtin-html" };
    }
    const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
    return {
      markdown: `# ${filename}\n\n\`\`\`${ext}\n${text}\n\`\`\``,
      extractor: "builtin-code",
    };
  }

  // 2. Binary PDF / Office / Image: try Cloudflare Workers AI `toMarkdown` when bound
  const maybeAi = (env as unknown as { AI?: OptionalAiBinding }).AI;
  if (maybeAi && typeof maybeAi.toMarkdown === "function" && bytes.byteLength <= 15 * 1024 * 1024) {
    try {
      const ab = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(ab).set(bytes);
      const blob = new Blob([ab], { type: format || "application/octet-stream" });
      const results = await maybeAi.toMarkdown([{ name: filename, blob }]);
      const first = results?.[0];
      if (first?.data && first.data.trim().length > 0) {
        return { markdown: first.data, extractor: "workers-ai-tomarkdown" };
      }
    } catch {
      // Fall back cleanly to built-in extractor
    }
  }

  // 3. Built-in zero-dependency fallback extractor
  return {
    markdown: fallbackExtractBinaryMarkdown(bytes, path, format),
    extractor: "builtin-fallback",
  };
}
