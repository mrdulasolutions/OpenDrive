/**
 * Automatic PDF / Office / Image / HTML / CSV -> Markdown extraction.
 * Uses Cloudflare Workers AI `env.AI.toMarkdown(...)` when bound, with fast zero-dependency
 * native extractors (ZIP + OOXML + FlateDecode PDF via Web Streams `DecompressionStream`)
 * so `?view=markdown` works 100% free with zero external API keys inside Cloudflare Workers.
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

const MAX_ZIP_ENTRIES = 30;
const MAX_ZIP_ENTRY_BYTES = 4 * 1024 * 1024; // 4 MB per XML entry
const MAX_ZIP_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MB total decompressed
const MAX_ZIP_CD_SCAN = 5000;

const MAX_PDF_SCAN_BYTES = 8 * 1024 * 1024;
const MAX_PDF_STREAMS = 80;
const MAX_PDF_STREAM_BYTES = 2 * 1024 * 1024; // 2 MB per decompressed PDF stream
const MAX_PDF_TOTAL_DECOMPRESSED = 12 * 1024 * 1024;
const MAX_PDF_TEXT_ITEMS = 1500;

const utf8Decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false });
const latin1Decoder = new TextDecoder("latin1");

/**
 * Safely decompresses a byte slice using the built-in Web Streams `DecompressionStream`,
 * streaming concurrently to avoid backpressure deadlocks and enforcing a strict output size cap.
 */
async function decompressBytes(
  compressed: Uint8Array,
  format: "deflate-raw" | "deflate",
  maxBytes: number
): Promise<Uint8Array> {
  const input = new Uint8Array(compressed.byteLength);
  input.set(compressed);

  const ds = new DecompressionStream(format);
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();

  const writePromise = (async () => {
    try {
      await writer.write(input);
      await writer.close();
    } catch {
      // Reader may cancel early on size cap or malformed input
    }
  })();

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Decompressed stream exceeds safety cap");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  await writePromise;

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Pure zero-dependency ZIP reader using End of Central Directory (0x06054b50),
 * Central Directory file headers (0x02014b50), Local File headers (0x04034b50),
 * and `DecompressionStream("deflate-raw")` with zip-bomb safety caps.
 */
export async function extractZipEntries(
  bytes: Uint8Array,
  wanted: (name: string) => boolean
): Promise<Map<string, Uint8Array>> {
  const result = new Map<string, Uint8Array>();
  if (bytes.byteLength < 22) return result;

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 1. Locate End of Central Directory record (0x06054b50), scanning backwards up to 64KB + 22B
  const minEocd = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minEocd; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLen = view.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.byteLength) {
        eocdOffset = i;
        break;
      }
    }
  }
  if (eocdOffset < 0) return result;

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);

  if (cdOffset >= bytes.byteLength || cdOffset + cdSize > bytes.byteLength) {
    return result;
  }

  // 2. Parse Central Directory file headers (0x02014b50)
  const cdEnd = cdOffset + cdSize;
  const maxEntriesToScan = Math.min(totalEntries || MAX_ZIP_CD_SCAN, MAX_ZIP_CD_SCAN);
  let pos = cdOffset;
  let scanned = 0;
  let totalDecompressed = 0;

  while (pos + 46 <= cdEnd && scanned < maxEntriesToScan && result.size < MAX_ZIP_ENTRIES) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;

    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const nameStart = pos + 46;
    const nextPos = nameStart + nameLen + extraLen + commentLen;
    if (nextPos > cdEnd || nextPos <= pos) break;

    const name = utf8Decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    pos = nextPos;
    scanned++;

    if (!wanted(name)) continue;

    // Zip-bomb header pre-checks
    if (uncompSize > MAX_ZIP_ENTRY_BYTES || compSize > MAX_ZIP_ENTRY_BYTES * 2) continue;
    const remainingBudget = MAX_ZIP_TOTAL_BYTES - totalDecompressed;
    if (remainingBudget <= 0) break;

    // 3. Validate Local File Header (0x04034b50) to find exact payload offset
    if (localHeaderOffset + 30 > bytes.byteLength) continue;
    if (view.getUint32(localHeaderOffset, true) !== 0x04034b50) continue;

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataStart < 0 || dataEnd > bytes.byteLength || dataEnd < dataStart) continue;

    const entryCap = Math.min(MAX_ZIP_ENTRY_BYTES, remainingBudget);

    if (method === 0) {
      if (compSize > entryCap) continue;
      const slice = bytes.slice(dataStart, dataEnd);
      totalDecompressed += slice.byteLength;
      result.set(name, slice);
    } else if (method === 8) {
      try {
        const decompressed = await decompressBytes(
          bytes.subarray(dataStart, dataEnd),
          "deflate-raw",
          entryCap
        );
        totalDecompressed += decompressed.byteLength;
        result.set(name, decompressed);
      } catch {
        // Skip corrupted or over-cap entries cleanly
      }
    }
  }

  return result;
}

function decodeXmlEntities(str: string): string {
  return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);/g, (full, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      case "nbsp":
        return " ";
      default: {
        const code =
          entity.startsWith("#x") || entity.startsWith("#X")
            ? parseInt(entity.slice(2), 16)
            : entity.startsWith("#")
              ? parseInt(entity.slice(1), 10)
              : NaN;
        if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return full;
          }
        }
        return full;
      }
    }
  });
}

function formatMarkdownTable(rows: string[][]): string {
  if (rows.length === 0) return "";
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const pad = (r: string[]) =>
    Array.from({ length: colCount }, (_, idx) =>
      (r[idx] || "")
        .replace(/\r?\n/g, " ")
        .replace(/\|/g, "\\|")
        .trim()
    );

  const header = pad(rows[0]);
  const sep = header.map(() => "---");
  const body = rows.slice(1).map(pad);
  return [
    `| ${header.join(" | ")} |`,
    `| ${sep.join(" | ")} |`,
    ...body.map((r) => `| ${r.join(" | ")} |`),
  ].join("\n");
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

  return formatMarkdownTable(lines.map(parseRow));
}

/**
 * Finds every `<tag ...>inner</tag>` block (case-insensitive) and replaces it
 * with `render(inner)`. Linear time: if no closing tag exists after a given
 * position, none exists after any later one either, so the scan stops instead
 * of re-searching to the end for every opening tag (which a lazy regex does).
 */
function replaceTagBlocks(src: string, tag: string, render: (inner: string) => string): string {
  const openRe = new RegExp(`<${tag}(?=[\\s>/])`, "gi");
  const closeRe = new RegExp(`</${tag}\\s*>`, "gi");
  let out = "";
  let cursor = 0;
  while (true) {
    openRe.lastIndex = cursor;
    const open = openRe.exec(src);
    if (!open) break;
    const gt = src.indexOf(">", open.index);
    if (gt < 0) break;
    closeRe.lastIndex = gt + 1;
    const close = closeRe.exec(src);
    if (!close) break;
    out += src.slice(cursor, open.index) + render(src.slice(gt + 1, close.index));
    cursor = close.index + close[0].length;
  }
  return out + src.slice(cursor);
}

/** Removes `<...>` tags in linear time (an unterminated `<` keeps the rest as text). */
function stripTags(src: string): string {
  let out = "";
  let cursor = 0;
  while (true) {
    const lt = src.indexOf("<", cursor);
    if (lt < 0) break;
    const gt = src.indexOf(">", lt + 1);
    if (gt < 0) break;
    out += src.slice(cursor, lt);
    cursor = gt + 1;
  }
  return out + src.slice(cursor);
}

export function htmlToMarkdown(html: string): string {
  let s = replaceTagBlocks(html, "script", () => "");
  s = replaceTagBlocks(s, "style", () => "");
  s = replaceTagBlocks(s, "h1", (inner) => `\n# ${inner}\n`);
  s = replaceTagBlocks(s, "h2", (inner) => `\n## ${inner}\n`);
  s = replaceTagBlocks(s, "h3", (inner) => `\n### ${inner}\n`);
  s = replaceTagBlocks(s, "li", (inner) => `- ${inner}\n`);
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n");
  return stripTags(s)
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Extracts inline text from a Word `<w:p>` fragment, respecting `<w:t>`, `<w:br/>`, and `<w:tab/>`.
 */
function extractDocxParagraphText(pXml: string): string {
  const parts: string[] = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:(?:br|cr)\b[^>]*\/?>|<w:tab\b[^>]*\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(pXml)) !== null) {
    if (m[1] !== undefined) {
      parts.push(decodeXmlEntities(m[1]));
    } else if (m[0].startsWith("<w:tab")) {
      parts.push(" ");
    } else {
      parts.push("\n");
    }
  }
  return parts
    .join("")
    .split("\n")
    .map((line) => line.trimEnd())
    .join("\n")
    .trim();
}

function formatDocxParagraph(pXml: string): { kind: "heading" | "list" | "paragraph"; text: string } | null {
  const text = extractDocxParagraphText(pXml);
  if (!text) return null;

  const pPrMatch = pXml.match(/<w:pPr\b[^>]*>([\s\S]*?)<\/w:pPr>/);
  const pPr = pPrMatch ? pPrMatch[1] : "";

  const styleMatch = pPr.match(/<w:pStyle\b[^>]*w:val=["']([^"']+)["']/i);
  const styleVal = styleMatch ? styleMatch[1].trim() : "";

  if (styleVal) {
    const headingMatch = styleVal.match(/^heading\s*([1-6])$/i);
    if (headingMatch) {
      const level = Number(headingMatch[1]);
      return { kind: "heading", text: `${"#".repeat(level)} ${text.replace(/\n+/g, " ")}` };
    }
    if (/^title$/i.test(styleVal)) {
      return { kind: "heading", text: `# ${text.replace(/\n+/g, " ")}` };
    }
    if (/^subtitle$/i.test(styleVal)) {
      return { kind: "heading", text: `## ${text.replace(/\n+/g, " ")}` };
    }
  }

  if (/<w:numPr\b/.test(pPr)) {
    const ilvlMatch = pPr.match(/<w:ilvl\b[^>]*w:val=["'](\d+)["']/i);
    const ilvl = ilvlMatch ? Math.min(Number(ilvlMatch[1]), 4) : 0;
    const indent = "  ".repeat(ilvl);
    return { kind: "list", text: `${indent}- ${text.replace(/\n+/g, " ")}` };
  }

  return { kind: "paragraph", text };
}

function formatDocxTable(tblXml: string): string | null {
  const rows: string[][] = [];
  const trRe = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
  let trMatch: RegExpExecArray | null;
  while ((trMatch = trRe.exec(tblXml)) !== null) {
    const cells: string[] = [];
    const tcRe = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
    let tcMatch: RegExpExecArray | null;
    while ((tcMatch = tcRe.exec(trMatch[1])) !== null) {
      const cellParagraphs: string[] = [];
      const pRe = /<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g;
      let pMatch: RegExpExecArray | null;
      while ((pMatch = pRe.exec(tcMatch[1])) !== null) {
        const t = extractDocxParagraphText(pMatch[1]);
        if (t) cellParagraphs.push(t);
      }
      cells.push(cellParagraphs.join(" "));
    }
    if (cells.some((c) => c.length > 0)) {
      rows.push(cells);
    }
    if (rows.length >= 200) break;
  }

  if (rows.length === 0) return null;
  return formatMarkdownTable(rows);
}

/**
 * Finds the matching closing tag index for a potentially nested XML element like `<w:tbl>`.
 */
function findBalancedClose(xml: string, openTag: string, closeTag: string, afterOpenPos: number): number {
  let depth = 1;
  let pos = afterOpenPos;
  while (pos < xml.length && depth > 0) {
    const nextOpen = xml.indexOf(openTag, pos);
    const nextClose = xml.indexOf(closeTag, pos);
    if (nextClose < 0) return xml.length;
    if (nextOpen >= 0 && nextOpen < nextClose) {
      const afterName = xml[nextOpen + openTag.length];
      if (afterName === " " || afterName === ">" || afterName === "/" || afterName === "\t" || afterName === "\n") {
        // Check if self-closing
        const gt = xml.indexOf(">", nextOpen);
        if (gt > nextOpen && xml[gt - 1] !== "/") {
          depth++;
        }
      }
      pos = nextOpen + openTag.length;
    } else {
      depth--;
      pos = nextClose + closeTag.length;
      if (depth === 0) return pos;
    }
  }
  return xml.length;
}

/**
 * Extracts crisp Markdown from a real compressed `.docx` (OOXML) file.
 */
export async function extractDocxMarkdown(
  bytes: Uint8Array,
  _filename: string
): Promise<MarkdownExtractionResult | null> {
  const entries = await extractZipEntries(bytes, (name) => name.toLowerCase() === "word/document.xml");
  let docBytes: Uint8Array | undefined;
  for (const [name, data] of entries) {
    if (name.toLowerCase() === "word/document.xml") {
      docBytes = data;
      break;
    }
  }
  if (!docBytes) return null;

  const xml = utf8Decoder.decode(docBytes);
  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*?)<\/w:body>/);
  const body = bodyMatch ? bodyMatch[1] : xml;

  const blocks: Array<{ kind: "heading" | "list" | "paragraph" | "table"; text: string }> = [];
  const blockStartRe = /<w:(p|tbl)(?=[\s>/])/g;
  let pos = 0;

  while (pos < body.length) {
    blockStartRe.lastIndex = pos;
    const m = blockStartRe.exec(body);
    if (!m) break;

    const tagName = m[1];
    const startIdx = m.index;
    const tagGt = body.indexOf(">", startIdx);
    if (tagGt < 0) break;

    // Self-closing empty tag like `<w:p/>`
    if (body[tagGt - 1] === "/") {
      pos = tagGt + 1;
      continue;
    }

    if (tagName === "tbl") {
      const endIdx = findBalancedClose(body, "<w:tbl", "</w:tbl>", tagGt + 1);
      const tblXml = body.slice(startIdx, endIdx);
      const tableMd = formatDocxTable(tblXml);
      if (tableMd) blocks.push({ kind: "table", text: tableMd });
      pos = endIdx;
    } else {
      const closeIdx = body.indexOf("</w:p>", tagGt + 1);
      const endIdx = closeIdx >= 0 ? closeIdx + 6 : body.length;
      const pXml = body.slice(startIdx, endIdx);
      const parsed = formatDocxParagraph(pXml);
      if (parsed) blocks.push(parsed);
      pos = endIdx;
    }
  }

  if (blocks.length === 0) return null;

  const lines: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const cur = blocks[i];
    const prev = i > 0 ? blocks[i - 1] : null;
    if (prev && prev.kind === "list" && cur.kind === "list") {
      lines.push(`\n${cur.text}`);
    } else if (prev) {
      lines.push(`\n\n${cur.text}`);
    } else {
      lines.push(cur.text);
    }
  }

  return {
    markdown: lines.join("").trim(),
    extractor: "builtin-docx",
  };
}

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const siRe = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch: RegExpExecArray | null;
  while ((siMatch = siRe.exec(xml)) !== null) {
    const parts: string[] = [];
    const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch: RegExpExecArray | null;
    while ((tMatch = tRe.exec(siMatch[1])) !== null) {
      parts.push(decodeXmlEntities(tMatch[1]));
    }
    strings.push(parts.join(""));
  }
  return strings;
}

function parseWorkbookSheetNames(xml: string): string[] {
  const names: string[] = [];
  const sheetRe = /<sheet\b[^>]*\bname=["']([^"']+)["'][^>]*\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = sheetRe.exec(xml)) !== null) {
    names.push(decodeXmlEntities(m[1]));
  }
  return names;
}

function parseXlsxSheetRows(xml: string, sharedStrings: string[]): string[][] {
  const rows: string[][] = [];
  const rowRe = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch: RegExpExecArray | null;

  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowCells: string[] = [];
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch: RegExpExecArray | null;
    let sequentialCol = 0;

    while ((cellMatch = cellRe.exec(rowMatch[1])) !== null) {
      const attrs = cellMatch[1] || "";
      const body = cellMatch[2] || "";

      const refMatch = attrs.match(/\br=["']([A-Z]+)\d+["']/i);
      const colIdx = refMatch ? colLettersToIndex(refMatch[1].toUpperCase()) : sequentialCol;
      sequentialCol = colIdx + 1;

      if (colIdx >= 60) continue; // Cap overly wide sparse columns

      const typeMatch = attrs.match(/\bt=["']([^"']+)["']/i);
      const cellType = typeMatch ? typeMatch[1] : "";

      let value = "";
      if (cellType === "s") {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        if (vMatch) {
          const idx = parseInt(vMatch[1].trim(), 10);
          if (Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length) {
            value = sharedStrings[idx];
          }
        }
      } else if (cellType === "inlineStr") {
        const parts: string[] = [];
        const tRe = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tMatch: RegExpExecArray | null;
        while ((tMatch = tRe.exec(body)) !== null) {
          parts.push(decodeXmlEntities(tMatch[1]));
        }
        value = parts.join("");
      } else if (cellType === "b") {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        value = vMatch && vMatch[1].trim() === "1" ? "TRUE" : "FALSE";
      } else {
        const vMatch = body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        if (vMatch) {
          value = decodeXmlEntities(vMatch[1].trim());
        }
      }

      while (rowCells.length <= colIdx) rowCells.push("");
      rowCells[colIdx] = value;
    }

    if (rowCells.some((c) => c.trim().length > 0)) {
      rows.push(rowCells);
    }
    if (rows.length >= 200) break;
  }

  return rows;
}

/**
 * Extracts Markdown tables from a real compressed `.xlsx` workbook (up to first 3 sheets).
 */
export async function extractXlsxMarkdown(
  bytes: Uint8Array,
  filename: string
): Promise<MarkdownExtractionResult | null> {
  const entries = await extractZipEntries(bytes, (name) => {
    const lower = name.toLowerCase();
    if (lower === "xl/sharedstrings.xml" || lower === "xl/workbook.xml") return true;
    const sheetMatch = lower.match(/^xl\/worksheets\/sheet(\d+)\.xml$/);
    return sheetMatch !== null && Number(sheetMatch[1]) <= 10;
  });

  let sharedStrings: string[] = [];
  let sheetNames: string[] = [];
  const sheets: Array<{ num: number; data: Uint8Array }> = [];

  for (const [name, data] of entries) {
    const lower = name.toLowerCase();
    if (lower === "xl/sharedstrings.xml") {
      sharedStrings = parseSharedStrings(utf8Decoder.decode(data));
    } else if (lower === "xl/workbook.xml") {
      sheetNames = parseWorkbookSheetNames(utf8Decoder.decode(data));
    } else {
      const m = lower.match(/^xl\/worksheets\/sheet(\d+)\.xml$/);
      if (m) {
        sheets.push({ num: Number(m[1]), data });
      }
    }
  }

  if (sheets.length === 0) return null;

  sheets.sort((a, b) => a.num - b.num);
  const selected = sheets.slice(0, 3);
  const sections: string[] = [];

  for (let i = 0; i < selected.length; i++) {
    const sheet = selected[i];
    const xml = utf8Decoder.decode(sheet.data);
    const rows = parseXlsxSheetRows(xml, sharedStrings);
    if (rows.length === 0) continue;
    const title = sheetNames[sheet.num - 1] || `Sheet ${sheet.num}`;
    sections.push(`## ${title}\n\n${formatMarkdownTable(rows)}`);
  }

  if (sections.length === 0) return null;

  return {
    markdown: `# ${filename}\n\n${sections.join("\n\n")}`,
    extractor: "builtin-xlsx",
  };
}

/**
 * Extracts per-slide Markdown from a real compressed `.pptx` presentation.
 */
export async function extractPptxMarkdown(
  bytes: Uint8Array,
  filename: string
): Promise<MarkdownExtractionResult | null> {
  const entries = await extractZipEntries(bytes, (name) =>
    /^ppt\/slides\/slide(\d+)\.xml$/i.test(name)
  );

  const slides: Array<{ num: number; data: Uint8Array }> = [];
  for (const [name, data] of entries) {
    const m = name.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
    if (m) {
      slides.push({ num: Number(m[1]), data });
    }
  }

  if (slides.length === 0) return null;
  slides.sort((a, b) => a.num - b.num);

  const sections: string[] = [];
  for (const slide of slides) {
    const xml = utf8Decoder.decode(slide.data);
    const paragraphs: string[] = [];
    const pRe = /<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g;
    let pMatch: RegExpExecArray | null;

    while ((pMatch = pRe.exec(xml)) !== null) {
      const parts: string[] = [];
      const tokenRe = /<a:t\b[^>]*>([\s\S]*?)<\/a:t>|<a:br\b[^>]*\/?>/g;
      let tMatch: RegExpExecArray | null;
      while ((tMatch = tokenRe.exec(pMatch[1])) !== null) {
        if (tMatch[1] !== undefined) {
          parts.push(decodeXmlEntities(tMatch[1]));
        } else {
          parts.push("\n");
        }
      }
      const line = parts.join("").trim();
      if (line) paragraphs.push(line);
    }

    if (paragraphs.length > 0) {
      sections.push(`## Slide ${slide.num}\n\n${paragraphs.join("\n\n")}`);
    }
  }

  if (sections.length === 0) return null;

  return {
    markdown: `# ${filename}\n\n${sections.join("\n\n")}`,
    extractor: "builtin-pptx",
  };
}

function decodePdfLiteralString(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    if (i >= raw.length) break;
    const esc = raw[i];
    switch (esc) {
      case "n":
        out += "\n";
        break;
      case "r":
        out += "";
        break;
      case "t":
        out += " ";
        break;
      case "b":
      case "f":
        break;
      case "(":
        out += "(";
        break;
      case ")":
        out += ")";
        break;
      case "\\":
        out += "\\";
        break;
      case "\r":
        if (raw[i + 1] === "\n") i++;
        break;
      case "\n":
        break;
      default: {
        if (esc >= "0" && esc <= "7") {
          let oct = esc;
          for (let k = 0; k < 2 && i + 1 < raw.length && raw[i + 1] >= "0" && raw[i + 1] <= "7"; k++) {
            i++;
            oct += raw[i];
          }
          const code = parseInt(oct, 8);
          if (code >= 32 || code === 9 || code === 10) {
            out += String.fromCharCode(code);
          }
        } else {
          out += esc;
        }
      }
    }
  }
  return out;
}

function isReadablePdfText(text: string): boolean {
  if (text.length < 2) return false;
  let printable = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 32 && code <= 126) || code === 9 || code === 10 || code >= 160) {
      printable++;
    }
  }
  return printable / text.length >= 0.8;
}

/**
 * Reads a balanced PDF literal string starting at `openParenIdx` (where `src[openParenIdx] === "("`).
 * Returns `{ raw, endIdx }` where `endIdx` is the index immediately after the closing `)`.
 */
function readPdfLiteral(
  src: string,
  openParenIdx: number,
  budget: { left: number }
): { raw: string; endIdx: number } | null {
  let depth = 1;
  let i = openParenIdx + 1;
  while (i < src.length && depth > 0) {
    if (--budget.left < 0) return null;
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    i++;
  }
  if (depth !== 0) return null;
  return { raw: src.slice(openParenIdx + 1, i - 1), endIdx: i };
}

/**
 * Linear O(n) scanner for PDF `Tj`, `'`, `"`, and `[...] TJ` text operators.
 */
function extractPdfTextOperators(content: string, out: string[], maxItems: number): void {
  let i = 0;
  const len = content.length;
  // An unbalanced "(" makes readPdfLiteral scan to the end; retrying from each
  // following "(" would be O(n^2) on crafted input ("((((..."). Well-formed
  // content scans each literal ~2x, so cap total literal scanning at a small
  // multiple of the input and stop extracting once it is spent.
  const budget = { left: len * 8 + 1_000_000 };

  while (i < len && out.length < maxItems && budget.left > 0) {
    const ch = content[i];

    if (ch === "(") {
      const lit = readPdfLiteral(content, i, budget);
      if (!lit) {
        i++;
        continue;
      }
      i = lit.endIdx;
      let j = i;
      while (j < len && (content[j] === " " || content[j] === "\t" || content[j] === "\r" || content[j] === "\n")) {
        j++;
      }
      const isTj =
        (content[j] === "T" && content[j + 1] === "j" && (j + 2 >= len || !/[A-Za-z0-9]/.test(content[j + 2]))) ||
        content[j] === "'" ||
        content[j] === '"';
      if (isTj) {
        const cleaned = decodePdfLiteralString(lit.raw).trim();
        if (isReadablePdfText(cleaned)) {
          out.push(cleaned);
        }
        i = content[j] === "T" ? j + 2 : j + 1;
      }
      continue;
    }

    if (ch === "[") {
      let j = i + 1;
      const parts: string[] = [];
      let closed = false;

      while (j < len) {
        const c = content[j];
        if (c === "]") {
          closed = true;
          j++;
          break;
        }
        if (c === "(") {
          const lit = readPdfLiteral(content, j, budget);
          if (!lit) break;
          parts.push(decodePdfLiteralString(lit.raw));
          j = lit.endIdx;
          continue;
        }
        // Kerning adjustment numbers in TJ arrays: large negative values indicate word spaces
        if (c === "-" || c === "+" || c === "." || (c >= "0" && c <= "9")) {
          const numStart = j;
          j++;
          while (j < len && ((content[j] >= "0" && content[j] <= "9") || content[j] === ".")) {
            j++;
          }
          const num = parseFloat(content.slice(numStart, j));
          if (Number.isFinite(num) && num <= -120 && parts.length > 0 && !parts[parts.length - 1].endsWith(" ")) {
            parts.push(" ");
          }
          continue;
        }
        if (c === " " || c === "\t" || c === "\r" || c === "\n") {
          j++;
          continue;
        }
        // Unexpected non-TJ array token: abort array scan quickly
        break;
      }

      if (closed && parts.length > 0) {
        let k = j;
        while (k < len && (content[k] === " " || content[k] === "\t" || content[k] === "\r" || content[k] === "\n")) {
          k++;
        }
        if (content[k] === "T" && content[k + 1] === "J" && (k + 2 >= len || !/[A-Za-z0-9]/.test(content[k + 2]))) {
          const cleaned = parts.join("").replace(/[ \t]+/g, " ").trim();
          if (isReadablePdfText(cleaned)) {
            out.push(cleaned);
          }
          i = k + 2;
          continue;
        }
      }
      i++;
      continue;
    }

    i++;
  }
}

/**
 * Extracts text from both uncompressed PDF operators and `/FlateDecode`-compressed content streams
 * using `DecompressionStream("deflate")`.
 */
export async function extractPdfMarkdown(
  bytes: Uint8Array,
  filename: string
): Promise<MarkdownExtractionResult | null> {
  const scanLen = Math.min(bytes.byteLength, MAX_PDF_SCAN_BYTES);
  const latin1 = latin1Decoder.decode(bytes.subarray(0, scanLen));
  const extracted: string[] = [];

  // Track compressed stream byte ranges so the uncompressed scanner skips raw zlib bytes
  const compressedSpans: Array<[number, number]> = [];
  const streamRe = /\bstream(?:\r\n|\n|\r)/g;
  let m: RegExpExecArray | null;
  let streamsProcessed = 0;
  let totalDecompressed = 0;

  while ((m = streamRe.exec(latin1)) !== null && extracted.length < MAX_PDF_TEXT_ITEMS) {
    const dataStart = m.index + m[0].length;
    const endIdx = latin1.indexOf("endstream", dataStart);
    if (endIdx < 0) break;

    let dataEnd = endIdx;
    while (dataEnd > dataStart && (bytes[dataEnd - 1] === 0x0a || bytes[dataEnd - 1] === 0x0d)) {
      dataEnd--;
    }

    const lookback = latin1.slice(Math.max(0, m.index - 512), m.index);
    const prevBoundary = Math.max(lookback.lastIndexOf("endobj"), lookback.lastIndexOf("endstream"));
    const objHeader = prevBoundary >= 0 ? lookback.slice(prevBoundary) : lookback;

    const isFlate = /\/FlateDecode\b/.test(objHeader);
    const isImage = /\/Subtype\s*\/Image\b/.test(objHeader);

    if (isFlate) {
      compressedSpans.push([m.index, endIdx + 9]);
      if (!isImage && streamsProcessed < MAX_PDF_STREAMS && dataEnd > dataStart) {
        const remaining = MAX_PDF_TOTAL_DECOMPRESSED - totalDecompressed;
        if (remaining > 0) {
          streamsProcessed++;
          try {
            const decompressed = await decompressBytes(
              bytes.subarray(dataStart, dataEnd),
              "deflate",
              Math.min(MAX_PDF_STREAM_BYTES, remaining)
            );
            totalDecompressed += decompressed.byteLength;
            const streamText = latin1Decoder.decode(decompressed);
            extractPdfTextOperators(streamText, extracted, MAX_PDF_TEXT_ITEMS);
          } catch {
            // Ignore per-stream decompression errors cleanly
          }
        }
      }
    }

    streamRe.lastIndex = endIdx + 9;
  }

  // Also scan uncompressed portions of the PDF for direct `Tj` / `TJ` operators
  if (extracted.length < MAX_PDF_TEXT_ITEMS) {
    if (compressedSpans.length === 0) {
      extractPdfTextOperators(latin1, extracted, MAX_PDF_TEXT_ITEMS);
    } else {
      let cursor = 0;
      for (const [spanStart, spanEnd] of compressedSpans) {
        if (spanStart > cursor) {
          extractPdfTextOperators(latin1.slice(cursor, spanStart), extracted, MAX_PDF_TEXT_ITEMS);
        }
        cursor = spanEnd;
        if (extracted.length >= MAX_PDF_TEXT_ITEMS) break;
      }
      if (cursor < latin1.length && extracted.length < MAX_PDF_TEXT_ITEMS) {
        extractPdfTextOperators(latin1.slice(cursor), extracted, MAX_PDF_TEXT_ITEMS);
      }
    }
  }

  if (extracted.length > 0) {
    return {
      markdown: `# ${filename}\n\n${extracted.join("\n")}`,
      extractor: "builtin-pdf",
    };
  }

  return null;
}

/**
 * Fallback summary when binary payloads are images, scanned PDFs, or unsupported archives.
 */
function fallbackExtractBinaryMarkdown(bytes: Uint8Array, path: string, format: string): string {
  const filename = path.split("/").pop() || path;
  const lower = path.toLowerCase();

  if (format === "application/pdf" || lower.endsWith(".pdf")) {
    return `# ${filename}\n\n_Binary PDF (${bytes.byteLength.toLocaleString()} bytes) with no extractable text streams (likely scanned/image-only). Bind Cloudflare Workers AI (\`AI\`) in \`wrangler.jsonc\` for OCR-based PDF-to-Markdown extraction._`;
  }

  if (format.startsWith("image/")) {
    return `# Image: ${filename}\n\n- **Path:** \`${path}\`\n- **Format:** \`${format}\`\n- **Size:** ${bytes.byteLength.toLocaleString()} bytes\n\n_Tip: Enable Cloudflare Workers AI (\`AI\`) binding in \`wrangler.jsonc\` to automatically extract text and image descriptions into Markdown._`;
  }

  if (lower.endsWith(".docx") || lower.endsWith(".xlsx") || lower.endsWith(".pptx")) {
    const snippet = utf8Decoder.decode(bytes.subarray(0, Math.min(bytes.byteLength, 512_000)));
    const xmlMatches = snippet.match(/<w:t[^>]*>([^<]+)<\/w:t>|<t[^>]*>([^<]+)<\/t>/g);
    if (xmlMatches && xmlMatches.length > 0) {
      const text = xmlMatches
        .map((tag) => decodeXmlEntities(tag.replace(/<[^>]+>/g, "")))
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      if (text.length > 0) {
        return `# ${filename}\n\n${text}`;
      }
    }
    return `# ${filename}\n\n- **Office Document** (\`${format}\`, ${bytes.byteLength.toLocaleString()} bytes)\n\n_Could not locate readable OOXML text streams inside archive._`;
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
    const text = utf8Decoder.decode(bytes);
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

  // 2. Binary PDF / Office / Image: try optional Cloudflare Workers AI `toMarkdown` when bound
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
      // Fall back cleanly to built-in native extractors
    }
  }

  // 3. Built-in zero-dependency native extractors (OOXML ZIP + FlateDecode PDF)
  if (
    lower.endsWith(".docx") ||
    format === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    const docx = await extractDocxMarkdown(bytes, filename);
    if (docx) return docx;
  }

  if (
    lower.endsWith(".xlsx") ||
    format === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
  ) {
    const xlsx = await extractXlsxMarkdown(bytes, filename);
    if (xlsx) return xlsx;
  }

  if (
    lower.endsWith(".pptx") ||
    format === "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  ) {
    const pptx = await extractPptxMarkdown(bytes, filename);
    if (pptx) return pptx;
  }

  if (lower.endsWith(".pdf") || format === "application/pdf") {
    const pdf = await extractPdfMarkdown(bytes, filename);
    if (pdf) return pdf;
  }

  // 4. Metadata fallback for images, scanned PDFs, or unrecognized binaries
  return {
    markdown: fallbackExtractBinaryMarkdown(bytes, path, format),
    extractor: "builtin-fallback",
  };
}
