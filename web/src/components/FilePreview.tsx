import React, { useEffect, useMemo, useState } from "react";
import type { FileEntry, OpenDriveApi } from "../api";
import { IconDownload, IconFile, IconSearch, IconSparkles } from "../icons";
import { CopyButton } from "./CopyButton";

export interface FilePreviewProps {
  api: OpenDriveApi;
  driveId: string;
  file: FileEntry;
  textContent: string | null;
  embedded?: boolean;
  onClose?: () => void;
  onEditClick?: () => void;
}

type PreviewKind = "markdown" | "csv" | "json" | "image" | "pdf" | "audio" | "video" | "text" | "binary";

function getExtension(path: string): string {
  const base = path.split("/").pop() || "";
  const idx = base.lastIndexOf(".");
  return idx >= 0 ? base.slice(idx + 1).toLowerCase() : "";
}

function detectPreviewKind(file: FileEntry): PreviewKind {
  const ext = getExtension(file.filename || file.path);
  const fmt = (file.format || "").toLowerCase();

  if (ext === "md" || ext === "mdx" || fmt === "text/markdown") return "markdown";
  if (ext === "csv" || ext === "tsv" || fmt === "text/csv" || fmt === "text/tab-separated-values") return "csv";
  if (ext === "json" || fmt === "application/json") return "json";
  if (fmt === "application/pdf" || ext === "pdf") return "pdf";
  if (fmt.startsWith("image/") || ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "avif", "ico"].includes(ext)) {
    return "image";
  }
  if (fmt.startsWith("audio/") || ["mp3", "wav", "ogg", "m4a", "flac", "aac"].includes(ext)) return "audio";
  if (fmt.startsWith("video/") || ["mp4", "webm", "mov", "m4v"].includes(ext)) return "video";
  if (!file.is_binary) return "text";
  return "binary";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ---------------------------------------------------------------------------
// Zero-XSS Safe Markdown Renderer (Pure React elements, no dangerouslySetInnerHTML)
// ---------------------------------------------------------------------------

function isSafeUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("/")
  );
}

function renderInlineMarkdown(text: string, keyPrefix: string): React.ReactNode[] {
  const tokens: React.ReactNode[] = [];
  // Matches: `code`, [label](url), **bold**, *italic*, ~~strike~~
  const re = /(`[^`]+`|\[[^\]]+\]\([^)]+\)|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*\n]+\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = re.exec(text)) !== null) {
    if (match.index > lastIndex) {
      tokens.push(text.slice(lastIndex, match.index));
    }
    const raw = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (raw.startsWith("`") && raw.endsWith("`")) {
      tokens.push(<code key={key}>{raw.slice(1, -1)}</code>);
    } else if (raw.startsWith("**") && raw.endsWith("**")) {
      tokens.push(<strong key={key}>{renderInlineMarkdown(raw.slice(2, -2), key)}</strong>);
    } else if (raw.startsWith("~~") && raw.endsWith("~~")) {
      tokens.push(<del key={key}>{renderInlineMarkdown(raw.slice(2, -2), key)}</del>);
    } else if (raw.startsWith("*") && raw.endsWith("*")) {
      tokens.push(<em key={key}>{renderInlineMarkdown(raw.slice(1, -1), key)}</em>);
    } else if (raw.startsWith("[")) {
      const mLink = raw.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (mLink && isSafeUrl(mLink[2])) {
        tokens.push(
          <a
            key={key}
            href={mLink[2].trim()}
            target="_blank"
            rel="noopener noreferrer"
            style={{ color: "var(--accent)", textDecoration: "underline" }}
          >
            {mLink[1]}
          </a>
        );
      } else {
        tokens.push(raw);
      }
    } else {
      tokens.push(raw);
    }
    lastIndex = re.lastIndex;
  }

  if (lastIndex < text.length) {
    tokens.push(text.slice(lastIndex));
  }
  return tokens;
}

function splitTableCells(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((c) => c.trim());
}

function isTableDivider(line: string): boolean {
  const cells = splitTableCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

export function SafeMarkdownView({ content }: { content: string }) {
  const blocks = useMemo(() => {
    const lines = content.replace(/\r\n/g, "\n").split("\n");
    const out: React.ReactNode[] = [];
    let i = 0;
    let blockKey = 0;

    while (i < lines.length) {
      const line = lines[i];

      // Blank line
      if (line.trim() === "") {
        i++;
        continue;
      }

      // Fenced code block
      const fenceMatch = line.match(/^```([\w+-]*)\s*$/);
      if (fenceMatch) {
        const lang = (fenceMatch[1] || "").toLowerCase();
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !lines[i].startsWith("```")) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        const codeText = codeLines.join("\n");
        const isMermaid = lang === "mermaid";

        out.push(
          <div key={`b-${blockKey++}`} className="code-block-shell" style={{ margin: "0.75rem 0" }}>
            <div className="code-block-bar">
              <div style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
                {isMermaid ? (
                  <span className="pill-accent">Mermaid Diagram</span>
                ) : (
                  <span className="code-block-filename">{lang || "code"}</span>
                )}
              </div>
              <CopyButton text={codeText} label="Copy" size="sm" variant="ghost" />
            </div>
            <pre className="code-surface code-surface-attached">{codeText}</pre>
          </div>
        );
        continue;
      }

      // Headings (# .. ####)
      const hMatch = line.match(/^(#{1,4})\s+(.+)$/);
      if (hMatch) {
        const level = hMatch[1].length;
        const text = hMatch[2].trim();
        const k = `b-${blockKey++}`;
        const sizes = [22, 18, 15.5, 14];
        const margins = ["1.2rem 0 0.5rem", "1.1rem 0 0.45rem", "0.95rem 0 0.35rem", "0.8rem 0 0.3rem"];
        const style: React.CSSProperties = {
          fontSize: sizes[level - 1],
          fontWeight: 700,
          margin: margins[level - 1],
          paddingBottom: level <= 2 ? "0.3rem" : undefined,
          borderBottom: level <= 2 ? "1px solid var(--border)" : undefined,
        };
        out.push(
          <div key={k} role="heading" aria-level={level} style={style}>
            {renderInlineMarkdown(text, k)}
          </div>
        );
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
        out.push(
          <hr
            key={`b-${blockKey++}`}
            style={{ border: "none", borderTop: "1px solid var(--border)", margin: "1rem 0" }}
          />
        );
        i++;
        continue;
      }

      // Blockquote
      if (line.trimStart().startsWith(">")) {
        const qLines: string[] = [];
        while (i < lines.length && lines[i].trimStart().startsWith(">")) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ""));
          i++;
        }
        const k = `b-${blockKey++}`;
        out.push(
          <blockquote
            key={k}
            style={{
              margin: "0.75rem 0",
              padding: "0.55rem 0.9rem",
              borderLeft: "3px solid var(--accent)",
              background: "var(--surface-subtle)",
              borderRadius: "0 var(--radius-sm) var(--radius-sm) 0",
              color: "var(--text-secondary)",
            }}
          >
            {qLines.map((ql, qi) => (
              <p key={qi} style={{ marginBottom: qi < qLines.length - 1 ? "0.3rem" : 0 }}>
                {renderInlineMarkdown(ql, `${k}-${qi}`)}
              </p>
            ))}
          </blockquote>
        );
        continue;
      }

      // Markdown table
      if (line.includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1])) {
        const headers = splitTableCells(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length && lines[i].includes("|") && lines[i].trim() !== "") {
          rows.push(splitTableCells(lines[i]));
          i++;
        }
        const k = `b-${blockKey++}`;
        out.push(
          <div
            key={k}
            style={{
              overflowX: "auto",
              margin: "0.75rem 0",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
            }}
          >
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
              <thead>
                <tr style={{ background: "var(--surface-subtle)" }}>
                  {headers.map((h, hi) => (
                    <th
                      key={hi}
                      style={{
                        textAlign: "left",
                        padding: "0.5rem 0.7rem",
                        borderBottom: "1px solid var(--border)",
                        fontWeight: 600,
                      }}
                    >
                      {renderInlineMarkdown(h, `${k}-h-${hi}`)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, ri) => (
                  <tr
                    key={ri}
                    style={{
                      borderBottom: ri < rows.length - 1 ? "1px solid var(--border)" : "none",
                    }}
                  >
                    {headers.map((_, ci) => (
                      <td key={ci} style={{ padding: "0.45rem 0.7rem" }}>
                        {renderInlineMarkdown(r[ci] || "", `${k}-r-${ri}-${ci}`)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        continue;
      }

      // Unordered list
      if (/^\s*[-*+]\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*[-*+]\s+/, ""));
          i++;
        }
        const k = `b-${blockKey++}`;
        out.push(
          <ul key={k} style={{ margin: "0.5rem 0 0.75rem", paddingLeft: "1.35rem", display: "flex", flexDirection: "column", gap: "0.3rem" }}>
            {items.map((item, idx) => {
              const taskMatch = item.match(/^\[([ xX])\]\s+(.+)$/);
              if (taskMatch) {
                const checked = taskMatch[1].toLowerCase() === "x";
                return (
                  <li key={idx} style={{ listStyle: "none", marginLeft: "-1.1rem", display: "flex", alignItems: "center", gap: "0.45rem" }}>
                    <input type="checkbox" checked={checked} readOnly style={{ pointerEvents: "none" }} />
                    <span style={{ textDecoration: checked ? "line-through" : undefined, color: checked ? "var(--muted)" : undefined }}>
                      {renderInlineMarkdown(taskMatch[2], `${k}-${idx}`)}
                    </span>
                  </li>
                );
              }
              return <li key={idx}>{renderInlineMarkdown(item, `${k}-${idx}`)}</li>;
            })}
          </ul>
        );
        continue;
      }

      // Ordered list
      if (/^\s*\d+\.\s+/.test(line)) {
        const items: string[] = [];
        while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
          items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
          i++;
        }
        const k = `b-${blockKey++}`;
        out.push(
          <ol key={k} style={{ margin: "0.5rem 0 0.75rem", paddingLeft: "1.35rem", display: "flex", flexDirection: "column", gap: "0.3rem" }}>
            {items.map((item, idx) => (
              <li key={idx}>{renderInlineMarkdown(item, `${k}-${idx}`)}</li>
            ))}
          </ol>
        );
        continue;
      }

      // Paragraph (accumulate consecutive plain lines)
      const pLines: string[] = [];
      while (
        i < lines.length &&
        lines[i].trim() !== "" &&
        !/^```/.test(lines[i]) &&
        !/^#{1,4}\s+/.test(lines[i]) &&
        !/^\s*[-*+]\s+/.test(lines[i]) &&
        !/^\s*\d+\.\s+/.test(lines[i]) &&
        !lines[i].trimStart().startsWith(">") &&
        !(lines[i].includes("|") && i + 1 < lines.length && isTableDivider(lines[i + 1]))
      ) {
        pLines.push(lines[i]);
        i++;
      }
      const k = `b-${blockKey++}`;
      out.push(
        <p key={k} style={{ margin: "0.45rem 0", lineHeight: 1.65 }}>
          {renderInlineMarkdown(pLines.join(" "), k)}
        </p>
      );
    }

    return out;
  }, [content]);

  return <div style={{ maxWidth: 820 }}>{blocks}</div>;
}

// ---------------------------------------------------------------------------
// CSV / TSV Interactive Table
// ---------------------------------------------------------------------------

function parseDelimited(text: string, delimiter: "," | "\t"): { headers: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  const cleaned = text.replace(/\r\n/g, "\n");

  for (let i = 0; i < cleaned.length; i++) {
    const ch = cleaned[i];
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.trim() !== "")) rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== "")) rows.push(row);

  if (rows.length === 0) return { headers: [], rows: [] };
  const colCount = Math.max(...rows.map((r) => r.length));
  const headers = Array.from({ length: colCount }, (_, idx) => rows[0][idx]?.trim() || `Column ${idx + 1}`);
  const dataRows = rows.slice(1).map((r) => Array.from({ length: colCount }, (_, idx) => r[idx] ?? ""));
  return { headers, rows: dataRows };
}

function InteractiveTable({
  headers,
  rows,
  filterPlaceholder = "Filter rows...",
}: {
  headers: string[];
  rows: string[][];
  filterPlaceholder?: string;
}) {
  const [query, setQuery] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");

  const filteredAndSorted = useMemo(() => {
    const q = query.trim().toLowerCase();
    let list = q
      ? rows.filter((r) => r.some((cell) => cell.toLowerCase().includes(q)))
      : rows;

    if (sortCol !== null) {
      list = [...list].sort((a, b) => {
        const av = a[sortCol] ?? "";
        const bv = b[sortCol] ?? "";
        const an = Number(av);
        const bn = Number(bv);
        const cmp =
          av.trim() !== "" && bv.trim() !== "" && !Number.isNaN(an) && !Number.isNaN(bn)
            ? an - bn
            : av.localeCompare(bv, undefined, { numeric: true, sensitivity: "base" });
        return sortDir === "asc" ? cmp : -cmp;
      });
    }
    return list;
  }, [rows, query, sortCol, sortDir]);

  const toggleSort = (colIdx: number) => {
    if (sortCol === colIdx) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(colIdx);
      setSortDir("asc");
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
        <div className="search-box" style={{ maxWidth: 320, flex: 1 }}>
          <IconSearch size={14} className="search-icon" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={filterPlaceholder}
          />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
          <span className="pill-soft">
            {query.trim()
              ? `${filteredAndSorted.length} of ${rows.length} rows`
              : `${rows.length} row${rows.length === 1 ? "" : "s"}`}
          </span>
          <span className="pill-soft">{headers.length} cols</span>
        </div>
      </div>

      <div
        style={{
          overflow: "auto",
          maxHeight: 540,
          border: "1px solid var(--border)",
          borderRadius: "var(--radius-sm)",
          background: "var(--surface)",
        }}
      >
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ background: "var(--surface-subtle)", position: "sticky", top: 0, zIndex: 1 }}>
              {headers.map((h, idx) => {
                const isSorted = sortCol === idx;
                return (
                  <th
                    key={idx}
                    onClick={() => toggleSort(idx)}
                    style={{
                      textAlign: "left",
                      padding: "0.52rem 0.75rem",
                      borderBottom: "1px solid var(--border)",
                      fontWeight: 600,
                      cursor: "pointer",
                      userSelect: "none",
                      whiteSpace: "nowrap",
                      color: isSorted ? "var(--accent)" : "var(--text)",
                    }}
                  >
                    {h} {isSorted ? (sortDir === "asc" ? "▲" : "▼") : ""}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {filteredAndSorted.slice(0, 500).map((r, ri) => (
              <tr key={ri} style={{ borderBottom: "1px solid var(--border)" }}>
                {headers.map((_, ci) => (
                  <td
                    key={ci}
                    style={{
                      padding: "0.45rem 0.75rem",
                      maxWidth: 360,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                    title={r[ci] || ""}
                  >
                    {r[ci] || ""}
                  </td>
                ))}
              </tr>
            ))}
            {filteredAndSorted.length === 0 && (
              <tr>
                <td colSpan={Math.max(1, headers.length)} style={{ padding: "1.5rem", textAlign: "center", color: "var(--muted)" }}>
                  No rows match "{query}".
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      {filteredAndSorted.length > 500 && (
        <span className="helper-text">Showing first 500 matching rows. Narrow your filter to inspect more.</span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Collapsible Searchable JSON Tree + Auto-Table Viewer
// ---------------------------------------------------------------------------

function JsonNode({
  name,
  value,
  depth,
  expandAll,
  highlight,
}: {
  name?: string;
  value: unknown;
  depth: number;
  expandAll: boolean | null;
  highlight: string;
}) {
  const [open, setOpen] = useState(depth < 2);

  useEffect(() => {
    if (expandAll !== null) setOpen(expandAll);
  }, [expandAll]);

  const keyMatches = Boolean(highlight && name && name.toLowerCase().includes(highlight));

  if (value === null || typeof value !== "object") {
    const strVal = typeof value === "string" ? JSON.stringify(value) : String(value);
    const valColor =
      typeof value === "string"
        ? "var(--ok-text)"
        : typeof value === "number"
          ? "var(--accent)"
          : typeof value === "boolean"
            ? "#2563eb"
            : "var(--muted)";
    const valMatches = Boolean(highlight && strVal.toLowerCase().includes(highlight));

    return (
      <div
        style={{
          paddingLeft: depth * 16,
          lineHeight: 1.6,
          background: keyMatches || valMatches ? "var(--accent-soft)" : undefined,
          borderRadius: 4,
        }}
      >
        {name !== undefined && (
          <span style={{ color: "var(--text-secondary)", fontWeight: 600 }}>{JSON.stringify(name)}: </span>
        )}
        <span style={{ color: valColor, wordBreak: "break-word" }}>{strVal}</span>
      </div>
    );
  }

  const isArr = Array.isArray(value);
  const entries = isArr
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  const preview = isArr ? `Array(${entries.length})` : `{ ${entries.length} key${entries.length === 1 ? "" : "s"} }`;

  return (
    <div style={{ paddingLeft: depth * 16 }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        style={{
          border: "none",
          background: keyMatches ? "var(--accent-soft)" : "transparent",
          padding: "1px 4px",
          borderRadius: 4,
          cursor: "pointer",
          fontFamily: "var(--font-mono)",
          fontSize: 12.5,
          textAlign: "left",
        }}
      >
        <span style={{ color: "var(--muted)", marginRight: 5 }}>{open ? "▾" : "▸"}</span>
        {name !== undefined && (
          <span style={{ color: "var(--text-secondary)", fontWeight: 600 }}>{JSON.stringify(name)}: </span>
        )}
        <span style={{ color: "var(--muted)" }}>{preview}</span>
      </button>
      {open && (
        <div>
          {entries.map(([k, v]) => (
            <JsonNode key={k} name={k} value={v} depth={depth + 1} expandAll={expandAll} highlight={highlight} />
          ))}
        </div>
      )}
    </div>
  );
}

function JsonViewer({ content }: { content: string }) {
  const [search, setSearch] = useState("");
  const [expandAll, setExpandAll] = useState<boolean | null>(null);
  const [view, setView] = useState<"tree" | "table">("tree");

  const parsed = useMemo(() => {
    try {
      return { ok: true as const, data: JSON.parse(content) as unknown };
    } catch (err) {
      return { ok: false as const, error: err instanceof Error ? err.message : "Invalid JSON" };
    }
  }, [content]);

  const arrayTable = useMemo(() => {
    if (!parsed.ok || !Array.isArray(parsed.data) || parsed.data.length === 0) return null;
    const isArrayOfObjects = parsed.data.every(
      (item) => item !== null && typeof item === "object" && !Array.isArray(item)
    );
    if (!isArrayOfObjects) return null;
    const keySet = new Set<string>();
    for (const obj of parsed.data as Array<Record<string, unknown>>) {
      for (const k of Object.keys(obj)) keySet.add(k);
    }
    const headers = Array.from(keySet);
    const rows = (parsed.data as Array<Record<string, unknown>>).map((obj) =>
      headers.map((h) => {
        const v = obj[h];
        if (v === null || v === undefined) return "";
        return typeof v === "object" ? JSON.stringify(v) : String(v);
      })
    );
    return { headers, rows };
  }, [parsed]);

  useEffect(() => {
    if (arrayTable) setView("table");
    else setView("tree");
  }, [arrayTable]);

  if (!parsed.ok) {
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
        <div className="alert alert-error">Could not parse JSON: {parsed.error}</div>
        <pre className="code-surface">{content}</pre>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
        {view === "tree" ? (
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flex: 1, flexWrap: "wrap" }}>
            <div className="search-box" style={{ maxWidth: 280, flex: 1 }}>
              <IconSearch size={14} className="search-icon" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Highlight key or value..."
              />
            </div>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setExpandAll(true)}>
              Expand all
            </button>
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setExpandAll(false)}>
              Collapse all
            </button>
          </div>
        ) : (
          <span className="pill-soft">Auto-detected array of {arrayTable?.rows.length ?? 0} objects</span>
        )}

        {arrayTable && (
          <div className="segmented-mini">
            <button type="button" className={view === "table" ? "active" : ""} onClick={() => setView("table")}>
              Table
            </button>
            <button type="button" className={view === "tree" ? "active" : ""} onClick={() => setView("tree")}>
              Tree
            </button>
          </div>
        )}
      </div>

      {view === "table" && arrayTable ? (
        <InteractiveTable
          headers={arrayTable.headers}
          rows={arrayTable.rows}
          filterPlaceholder="Filter JSON records..."
        />
      ) : (
        <div
          style={{
            background: "var(--surface-subtle)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-md)",
            padding: "0.9rem 1rem",
            fontFamily: "var(--font-mono)",
            fontSize: 12.5,
            overflow: "auto",
            maxHeight: 540,
          }}
        >
          <JsonNode value={parsed.data} depth={0} expandAll={expandAll} highlight={search.trim().toLowerCase()} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main FilePreview Component
// ---------------------------------------------------------------------------

export function FilePreview({
  api,
  driveId,
  file,
  textContent,
  embedded = false,
  onClose,
  onEditClick,
}: FilePreviewProps) {
  const kind = useMemo(() => detectPreviewKind(file), [file]);
  const isMedia = kind === "image" || kind === "pdf" || kind === "audio" || kind === "video";

  const [tab, setTab] = useState<"preview" | "raw" | "ai-markdown">("preview");
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [blobError, setBlobError] = useState<string | null>(null);
  const [downloadError, setDownloadError] = useState(false);
  const download = () => {
    setDownloadError(false);
    void api.downloadFile(driveId, file).catch(() => setDownloadError(true));
  };
  const [blobLoading, setBlobLoading] = useState(false);

  const [mdView, setMdView] = useState<{ markdown: string; extractor?: string } | null>(null);
  const [mdLoading, setMdLoading] = useState(false);
  const [mdError, setMdError] = useState<string | null>(null);

  // Reset tab & markdown cache when switching files
  useEffect(() => {
    setTab("preview");
    setMdView(null);
    setMdError(null);
  }, [file.document_id, file.revision]);

  // Authenticated Blob ObjectURL streaming for media/PDF
  useEffect(() => {
    if (!isMedia) {
      setBlobUrl(null);
      setBlobError(null);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    setBlobLoading(true);
    setBlobError(null);
    setBlobUrl(null);

    api
      .fetchRawBlobUrl(
        driveId,
        file.document_id,
        file.revision,
        // Only rendered via <img>, where SVG script cannot run.
        kind === "image" && /\.svg$/i.test(file.filename) ? "image/svg+xml" : undefined
      )
      .then((url) => {
        if (cancelled) {
          URL.revokeObjectURL(url);
          return;
        }
        createdUrl = url;
        setBlobUrl(url);
      })
      .catch((err) => {
        if (!cancelled) {
          setBlobError(err instanceof Error ? err.message : "Could not load file preview.");
        }
      })
      .finally(() => {
        if (!cancelled) setBlobLoading(false);
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [api, driveId, file.document_id, file.revision, isMedia]);

  // Lazy load AI Markdown View (?view=markdown) when user clicks the tab
  // Note: do NOT put mdLoading in deps, otherwise setMdLoading(true) triggers cleanup & cancels the fetch!
  useEffect(() => {
    if (tab !== "ai-markdown" || mdView !== null) return;
    let cancelled = false;
    setMdLoading(true);
    setMdError(null);

    api
      .readMarkdownView(driveId, file.document_id)
      .then((res) => {
        if (!cancelled) {
          setMdView({ markdown: res.markdown, extractor: res.extractor });
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setMdError(err instanceof Error ? err.message : "Could not extract AI Markdown view.");
        }
      })
      .finally(() => {
        if (!cancelled) setMdLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [tab, mdView, api, driveId, file.document_id]);

  const csvData = useMemo(() => {
    if (kind !== "csv" || !textContent) return null;
    const isTsv = getExtension(file.filename || file.path) === "tsv" || file.format === "text/tab-separated-values";
    return parseDelimited(textContent, isTsv ? "\t" : ",");
  }, [kind, textContent, file.filename, file.path, file.format]);

  const previewTabLabel =
    kind === "csv" ? "Table" : kind === "json" ? "Formatted" : kind === "markdown" ? "Rendered" : "Preview";

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        flex: 1,
        minHeight: 0,
        background: "var(--surface)",
      }}
    >
      {downloadError && <div role="alert" className="alert alert-error">Could not start the download. Please try again.</div>}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.55rem",
          padding: embedded ? "0.45rem 0 0.75rem" : "0.6rem 1.1rem",
          borderBottom: "1px solid var(--border)",
          background: embedded ? "transparent" : "var(--surface-subtle)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
          <div className="segmented-mini" role="tablist">
            <button
              type="button"
              className={tab === "preview" ? "active" : ""}
              onClick={() => setTab("preview")}
            >
              {previewTabLabel}
            </button>
            {!file.is_binary && textContent !== null && (
              <button
                type="button"
                className={tab === "raw" ? "active" : ""}
                onClick={() => setTab("raw")}
              >
                Raw
              </button>
            )}
            <button
              type="button"
              className={tab === "ai-markdown" ? "active" : ""}
              onClick={() => setTab("ai-markdown")}
              title="See the exact Markdown text AI agents receive via ?view=markdown"
            >
              <IconSparkles size={13} />
              <span>AI Markdown</span>
            </button>
          </div>
          <span className="pill-soft">{file.format}</span>
          <span className="muted" style={{ fontSize: 12 }}>
            {formatBytes(file.size_bytes)} · v{file.revision}
          </span>
        </div>

        {!embedded && (
          <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
            <button type="button" onClick={download}
              className="btn btn-secondary btn-sm"
            >
              <IconDownload size={14} />
              <span>Download</span>
            </button>
            {onEditClick && !file.is_binary && (
              <button type="button" className="btn btn-primary btn-sm" onClick={onEditClick}>
                Edit
              </button>
            )}
            {onClose && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
                Close
              </button>
            )}
          </div>
        )}
      </div>

      {/* Preview body */}
      <div style={{ flex: 1, overflow: "auto", padding: embedded ? "1rem 0 0.5rem" : "1.25rem 1.5rem" }}>
        {tab === "ai-markdown" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
            <div className="info-note">
              <IconSparkles size={15} />
              <div style={{ flex: 1 }}>
                <strong>AI Markdown View</strong> — This is the exact Markdown representation returned to connected AI
                agents when they read <code>{file.path}</code> with <code>?view=markdown</code>.
              </div>
              {mdView?.markdown && <CopyButton text={mdView.markdown} label="Copy Markdown" size="sm" />}
            </div>

            {mdLoading && <p className="muted">Extracting Markdown view...</p>}
            {mdError && <div className="alert alert-error">{mdError}</div>}
            {mdView && (
              <>
                {mdView.extractor && (
                  <div>
                    <span className="pill-soft">Extractor: {mdView.extractor}</span>
                  </div>
                )}
                <div
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-md)",
                    padding: "1.1rem 1.25rem",
                    background: "var(--bg)",
                  }}
                >
                  <SafeMarkdownView content={mdView.markdown} />
                </div>
              </>
            )}
          </div>
        ) : tab === "raw" ? (
          <div className="code-block-shell">
            <div className="code-block-bar">
              <span className="code-block-filename">{file.path}</span>
              {textContent !== null && <CopyButton text={textContent} label="Copy" size="sm" variant="ghost" />}
            </div>
            <pre className="code-surface code-surface-attached" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
              {textContent ?? ""}
            </pre>
          </div>
        ) : kind === "markdown" ? (
          <SafeMarkdownView content={textContent ?? ""} />
        ) : kind === "csv" && csvData ? (
          <InteractiveTable headers={csvData.headers} rows={csvData.rows} filterPlaceholder="Search CSV rows..." />
        ) : kind === "json" ? (
          <JsonViewer content={textContent ?? ""} />
        ) : isMedia ? (
          <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "1rem" }}>
            {blobLoading && <p className="muted">Loading {kind} preview...</p>}
            {blobError && <div className="alert alert-error">{blobError}</div>}
            {blobUrl && kind === "image" && (
              <img
                src={blobUrl}
                alt={file.filename}
                style={{
                  maxWidth: "100%",
                  maxHeight: "72vh",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border)",
                  background: "var(--surface-subtle)",
                  objectFit: "contain",
                }}
              />
            )}
            {blobUrl && kind === "pdf" && (
              <iframe
                src={blobUrl}
                title={file.filename}
                style={{
                  width: "100%",
                  height: "74vh",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-md)",
                  background: "#fff",
                }}
              />
            )}
            {blobUrl && kind === "audio" && (
              <div className="surface-card" style={{ width: "100%", maxWidth: 520, alignItems: "center" }}>
                <strong>{file.filename}</strong>
                <audio controls src={blobUrl} style={{ width: "100%" }} />
              </div>
            )}
            {blobUrl && kind === "video" && (
              <video
                controls
                src={blobUrl}
                style={{
                  maxWidth: "100%",
                  maxHeight: "72vh",
                  borderRadius: "var(--radius-md)",
                  border: "1px solid var(--border)",
                  background: "#000",
                }}
              />
            )}
          </div>
        ) : kind === "text" ? (
          <pre className="code-surface" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
            {textContent ?? ""}
          </pre>
        ) : (
          <div className="empty-browser">
            <div className="empty-icon-circle">
              <IconFile size={22} />
            </div>
            <h3>{file.filename}</h3>
            <p className="muted">
              Binary file ({file.format}, {formatBytes(file.size_bytes)}). Download it or switch to{" "}
              <strong>AI Markdown View</strong> to inspect extracted text.
            </p>
            <div style={{ display: "flex", gap: "0.5rem", marginTop: "0.5rem" }}>
              <button type="button" onClick={download}
                className="btn btn-primary btn-sm"
              >
                <IconDownload size={14} />
                <span>Download file</span>
              </button>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => setTab("ai-markdown")}
              >
                <IconSparkles size={14} />
                <span>AI Markdown View</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
