import React, { useMemo, useState } from "react";
import { IconHistory } from "../icons";

export interface DiffLine {
  kind: "same" | "add" | "del";
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface DiffSummary {
  lines: DiffLine[];
  added: number;
  removed: number;
  unchanged: number;
}

export interface DiffViewerProps {
  before: string;
  after: string;
  beforeLabel?: string;
  afterLabel?: string;
  filePath?: string;
  defaultMode?: "split" | "unified";
  maxHeight?: number | string;
  onRevert?: () => void | Promise<void>;
  revertLabel?: string;
  reverting?: boolean;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\r\n/g, "\n").split("\n");
}

/**
 * Dependency-free Myers / LCS line diff algorithm.
 * Trims common prefix/suffix first for speed, runs exact LCS DP on the differing middle window
 * (falling back gracefully to a linear hunk comparison if the differing region exceeds 1,600 lines).
 */
export function computeLineDiff(before: string, after: string): DiffSummary {
  const a = splitLines(before);
  const b = splitLines(after);

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const lines: DiffLine[] = [];
  let added = 0;
  let removed = 0;
  let unchanged = 0;

  for (let i = 0; i < prefix; i++) {
    lines.push({ kind: "same", text: a[i], oldLine: i + 1, newLine: i + 1 });
    unchanged++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const n = aMid.length;
  const m = bMid.length;

  if (n === 0 && m > 0) {
    for (let j = 0; j < m; j++) {
      lines.push({ kind: "add", text: bMid[j], oldLine: null, newLine: prefix + j + 1 });
      added++;
    }
  } else if (m === 0 && n > 0) {
    for (let i = 0; i < n; i++) {
      lines.push({ kind: "del", text: aMid[i], oldLine: prefix + i + 1, newLine: null });
      removed++;
    }
  } else if (n > 0 && m > 0) {
    // Guard memory/time for huge files (n * m > 2,500,000)
    if (n * m <= 2_500_000) {
      const cols = m + 1;
      const dp = new Int32Array((n + 1) * cols);

      for (let i = n - 1; i >= 0; i--) {
        const rowOff = i * cols;
        const nextRowOff = (i + 1) * cols;
        for (let j = m - 1; j >= 0; j--) {
          if (aMid[i] === bMid[j]) {
            dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
          } else {
            const down = dp[nextRowOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < n && j < m) {
        if (aMid[i] === bMid[j]) {
          lines.push({
            kind: "same",
            text: aMid[i],
            oldLine: prefix + i + 1,
            newLine: prefix + j + 1,
          });
          unchanged++;
          i++;
          j++;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
          lines.push({ kind: "del", text: aMid[i], oldLine: prefix + i + 1, newLine: null });
          removed++;
          i++;
        } else {
          lines.push({ kind: "add", text: bMid[j], oldLine: null, newLine: prefix + j + 1 });
          added++;
          j++;
        }
      }
      while (i < n) {
        lines.push({ kind: "del", text: aMid[i], oldLine: prefix + i + 1, newLine: null });
        removed++;
        i++;
      }
      while (j < m) {
        lines.push({ kind: "add", text: bMid[j], oldLine: null, newLine: prefix + j + 1 });
        added++;
        j++;
      }
    } else {
      for (let i = 0; i < n; i++) {
        lines.push({ kind: "del", text: aMid[i], oldLine: prefix + i + 1, newLine: null });
        removed++;
      }
      for (let j = 0; j < m; j++) {
        lines.push({ kind: "add", text: bMid[j], oldLine: null, newLine: prefix + j + 1 });
        added++;
      }
    }
  }

  const aSuffixStart = a.length - suffix;
  const bSuffixStart = b.length - suffix;
  for (let k = 0; k < suffix; k++) {
    lines.push({
      kind: "same",
      text: a[aSuffixStart + k],
      oldLine: aSuffixStart + k + 1,
      newLine: bSuffixStart + k + 1,
    });
    unchanged++;
  }

  return { lines, added, removed, unchanged };
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    if (lines[i].kind === "same") {
      rows.push({ left: lines[i], right: lines[i] });
      i++;
    } else {
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (i < lines.length && lines[i].kind !== "same") {
        if (lines[i].kind === "del") dels.push(lines[i]);
        else adds.push(lines[i]);
        i++;
      }
      const pairCount = Math.max(dels.length, adds.length);
      for (let p = 0; p < pairCount; p++) {
        rows.push({ left: dels[p] ?? null, right: adds[p] ?? null });
      }
    }
  }
  return rows;
}

function filterContextLines(lines: DiffLine[], radius = 3): Array<DiffLine | { kind: "skip"; hiddenCount: number }> {
  const keep = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].kind !== "same") {
      const start = Math.max(0, i - radius);
      const end = Math.min(lines.length - 1, i + radius);
      for (let k = start; k <= end; k++) keep[k] = 1;
    }
  }
  const out: Array<DiffLine | { kind: "skip"; hiddenCount: number }> = [];
  let hidden = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep[i]) {
      if (hidden > 0) {
        out.push({ kind: "skip", hiddenCount: hidden });
        hidden = 0;
      }
      out.push(lines[i]);
    } else {
      hidden++;
    }
  }
  if (hidden > 0) {
    out.push({ kind: "skip", hiddenCount: hidden });
  }
  return out;
}

export function DiffViewer({
  before,
  after,
  beforeLabel = "Before",
  afterLabel = "After",
  filePath,
  defaultMode = "split",
  maxHeight = 460,
  onRevert,
  revertLabel = "Revert to previous",
  reverting = false,
}: DiffViewerProps) {
  const [mode, setMode] = useState<"split" | "unified">(defaultMode);
  const [changesOnly, setChangesOnly] = useState(false);

  const summary = useMemo(() => computeLineDiff(before, after), [before, after]);
  const hasChanges = summary.added > 0 || summary.removed > 0;

  const displayUnified = useMemo(() => {
    if (!changesOnly || !hasChanges) return summary.lines;
    return filterContextLines(summary.lines, 3);
  }, [summary.lines, changesOnly, hasChanges]);

  const splitRows = useMemo(() => {
    const base = changesOnly && hasChanges
      ? filterContextLines(summary.lines, 3)
      : summary.lines;
    const rows: Array<SplitRow | { skip: number }> = [];
    let chunk: DiffLine[] = [];
    const flush = () => {
      if (chunk.length > 0) {
        rows.push(...buildSplitRows(chunk));
        chunk = [];
      }
    };
    for (const item of base) {
      if ("hiddenCount" in item) {
        flush();
        rows.push({ skip: item.hiddenCount });
      } else {
        chunk.push(item);
      }
    }
    flush();
    return rows;
  }, [summary.lines, changesOnly, hasChanges]);

  return (
    <div
      style={{
        border: "1px solid var(--border)",
        borderRadius: "var(--radius-md)",
        background: "var(--surface)",
        overflow: "hidden",
        display: "flex",
        flexDirection: "column",
      }}
    >
      {/* Header bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "0.75rem",
          padding: "0.55rem 0.85rem",
          background: "var(--surface-subtle)",
          borderBottom: "1px solid var(--border)",
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap", minWidth: 0 }}>
          {filePath && (
            <code style={{ fontWeight: 600, background: "var(--surface)", border: "1px solid var(--border)" }}>
              {filePath}
            </code>
          )}
          <span
            className="pill-ok"
            style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}
            title="Added lines"
          >
            +{summary.added}
          </span>
          <span
            style={{
              fontFamily: "var(--font-mono)",
              fontSize: 11.5,
              fontWeight: 500,
              padding: "0.16rem 0.55rem",
              borderRadius: 999,
              background: "var(--danger-bg)",
              color: "var(--danger-text)",
            }}
            title="Removed lines"
          >
            -{summary.removed}
          </span>
          <span className="muted" style={{ fontSize: 12 }}>
            {hasChanges
              ? `+${summary.added} / -${summary.removed} lines`
              : "No differences"}
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
          {hasChanges && summary.unchanged > 10 && (
            <button
              type="button"
              className={`btn btn-sm ${changesOnly ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setChangesOnly((v) => !v)}
            >
              {changesOnly ? "Showing changes" : "Changes only"}
            </button>
          )}
          <div className="segmented-mini" role="tablist" aria-label="Diff layout">
            <button
              type="button"
              className={mode === "split" ? "active" : ""}
              onClick={() => setMode("split")}
            >
              Split
            </button>
            <button
              type="button"
              className={mode === "unified" ? "active" : ""}
              onClick={() => setMode("unified")}
            >
              Unified
            </button>
          </div>
          {onRevert && (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              disabled={reverting}
              onClick={() => void onRevert()}
            >
              <IconHistory size={14} />
              <span>{reverting ? "Reverting..." : revertLabel}</span>
            </button>
          )}
        </div>
      </div>

      {/* Column labels for split mode */}
      {mode === "split" && (
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)",
            borderBottom: "1px solid var(--border)",
            background: "var(--bg)",
            fontSize: 11.5,
            fontWeight: 600,
            color: "var(--muted)",
          }}
        >
          <div style={{ padding: "0.3rem 0.75rem", borderRight: "1px solid var(--border)" }}>
            {beforeLabel}
          </div>
          <div style={{ padding: "0.3rem 0.75rem" }}>{afterLabel}</div>
        </div>
      )}

      {/* Diff body */}
      <div
        style={{
          overflow: "auto",
          maxHeight,
          fontFamily: "var(--font-mono)",
          fontSize: 12.2,
          lineHeight: 1.55,
        }}
      >
        {summary.lines.length === 0 ? (
          <div style={{ padding: "1.5rem", textAlign: "center", color: "var(--muted)", fontFamily: "var(--font-sans)" }}>
            Both versions are empty.
          </div>
        ) : mode === "unified" ? (
          <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
            <colgroup>
              <col style={{ width: 46 }} />
              <col style={{ width: 46 }} />
              <col style={{ width: 22 }} />
              <col />
            </colgroup>
            <tbody>
              {displayUnified.map((entry, idx) => {
                if ("hiddenCount" in entry) {
                  return (
                    <tr key={`skip-${idx}`} style={{ background: "var(--surface-subtle)" }}>
                      <td
                        colSpan={4}
                        style={{
                          padding: "0.28rem 0.75rem",
                          color: "var(--muted)",
                          fontFamily: "var(--font-sans)",
                          fontSize: 11.5,
                          textAlign: "center",
                        }}
                      >
                        ... {entry.hiddenCount} unchanged line{entry.hiddenCount === 1 ? "" : "s"} hidden ...
                      </td>
                    </tr>
                  );
                }
                const bg =
                  entry.kind === "add"
                    ? "var(--ok-bg)"
                    : entry.kind === "del"
                      ? "var(--danger-bg)"
                      : "transparent";
                const fg =
                  entry.kind === "add"
                    ? "var(--ok-text)"
                    : entry.kind === "del"
                      ? "var(--danger-text)"
                      : "var(--text)";
                const marker = entry.kind === "add" ? "+" : entry.kind === "del" ? "-" : " ";
                return (
                  <tr key={idx} style={{ background: bg }}>
                    <td
                      style={{
                        padding: "0 6px",
                        textAlign: "right",
                        color: "var(--muted)",
                        userSelect: "none",
                        borderRight: "1px solid var(--border)",
                        fontSize: 11,
                      }}
                    >
                      {entry.oldLine ?? ""}
                    </td>
                    <td
                      style={{
                        padding: "0 6px",
                        textAlign: "right",
                        color: "var(--muted)",
                        userSelect: "none",
                        borderRight: "1px solid var(--border)",
                        fontSize: 11,
                      }}
                    >
                      {entry.newLine ?? ""}
                    </td>
                    <td
                      style={{
                        padding: "0 4px",
                        textAlign: "center",
                        color: fg,
                        fontWeight: 700,
                        userSelect: "none",
                      }}
                    >
                      {marker}
                    </td>
                    <td
                      style={{
                        padding: "0 8px 0 2px",
                        color: fg,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {entry.text || " "}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : (
          <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
            <colgroup>
              <col style={{ width: 44 }} />
              <col style={{ width: 20 }} />
              <col style={{ width: "calc(50% - 64px)" }} />
              <col style={{ width: 44 }} />
              <col style={{ width: 20 }} />
              <col style={{ width: "calc(50% - 64px)" }} />
            </colgroup>
            <tbody>
              {splitRows.map((row, idx) => {
                if ("skip" in row) {
                  return (
                    <tr key={`sskip-${idx}`} style={{ background: "var(--surface-subtle)" }}>
                      <td
                        colSpan={6}
                        style={{
                          padding: "0.28rem 0.75rem",
                          color: "var(--muted)",
                          fontFamily: "var(--font-sans)",
                          fontSize: 11.5,
                          textAlign: "center",
                        }}
                      >
                        ... {row.skip} unchanged line{row.skip === 1 ? "" : "s"} hidden ...
                      </td>
                    </tr>
                  );
                }
                const l = row.left;
                const r = row.right;
                const lBg =
                  l?.kind === "del"
                    ? "var(--danger-bg)"
                    : l === null
                      ? "var(--surface-subtle)"
                      : "transparent";
                const lFg = l?.kind === "del" ? "var(--danger-text)" : "var(--text)";
                const rBg =
                  r?.kind === "add"
                    ? "var(--ok-bg)"
                    : r === null
                      ? "var(--surface-subtle)"
                      : "transparent";
                const rFg = r?.kind === "add" ? "var(--ok-text)" : "var(--text)";

                return (
                  <tr key={idx}>
                    <td
                      style={{
                        padding: "0 6px",
                        textAlign: "right",
                        color: "var(--muted)",
                        background: lBg,
                        borderRight: "1px solid var(--border)",
                        userSelect: "none",
                        fontSize: 11,
                      }}
                    >
                      {l?.oldLine ?? ""}
                    </td>
                    <td
                      style={{
                        padding: "0 3px",
                        textAlign: "center",
                        color: lFg,
                        background: lBg,
                        fontWeight: 700,
                        userSelect: "none",
                      }}
                    >
                      {l?.kind === "del" ? "-" : " "}
                    </td>
                    <td
                      style={{
                        padding: "0 8px 0 2px",
                        color: lFg,
                        background: lBg,
                        borderRight: "1px solid var(--border-strong)",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {l ? l.text || " " : ""}
                    </td>
                    <td
                      style={{
                        padding: "0 6px",
                        textAlign: "right",
                        color: "var(--muted)",
                        background: rBg,
                        borderRight: "1px solid var(--border)",
                        userSelect: "none",
                        fontSize: 11,
                      }}
                    >
                      {r?.newLine ?? ""}
                    </td>
                    <td
                      style={{
                        padding: "0 3px",
                        textAlign: "center",
                        color: rFg,
                        background: rBg,
                        fontWeight: 700,
                        userSelect: "none",
                      }}
                    >
                      {r?.kind === "add" ? "+" : " "}
                    </td>
                    <td
                      style={{
                        padding: "0 8px 0 2px",
                        color: rFg,
                        background: rBg,
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                      }}
                    >
                      {r ? r.text || " " : ""}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
