import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  BlackboardEntry,
  CommentThreadEntry,
  FileLeaseEntry,
  FileOutlineResult,
  OpenDriveApi,
  PresenceEntry,
} from "../api";
import {
  IconCheck,
  IconClock,
  IconFile,
  IconPlus,
  IconSearch,
  IconShield,
  IconSparkles,
  IconTrash,
  IconUsers,
} from "../icons";
import { CopyButton } from "./CopyButton";

const AVATAR_COLORS = [
  "#c84b11",
  "#047857",
  "#2563eb",
  "#7c3aed",
  "#b45309",
  "#0f766e",
  "#be185d",
];

function colorForActor(actor: string): string {
  let hash = 0;
  for (let i = 0; i < actor.length; i++) {
    hash = (hash * 31 + actor.charCodeAt(i)) | 0;
  }
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function initialsForActor(actor: string): string {
  const clean = actor.replace(/^(sandbox|agent|user):/i, "").trim();
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase() || "AI";
}

function shortFilename(path: string): string {
  const parts = path.split("/").filter(Boolean);
  return parts[parts.length - 1] || path;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function renderMentions(text: string): React.ReactNode {
  const parts = text.split(/(@[a-zA-Z0-9_-]+)/g);
  return parts.map((part, idx) =>
    part.startsWith("@") ? (
      <span
        key={idx}
        style={{
          color: "var(--accent)",
          fontWeight: 600,
          background: "var(--accent-soft)",
          padding: "0.05rem 0.28rem",
          borderRadius: 4,
        }}
      >
        {part}
      </span>
    ) : (
      <React.Fragment key={idx}>{part}</React.Fragment>
    )
  );
}

// ============================================================================
// 1. PresenceBar — Figma-style live multiplayer avatars + Follow Spotlight
// ============================================================================

export interface PresenceBarProps {
  presence: PresenceEntry[];
  leases: FileLeaseEntry[];
  followingActor: string | null;
  onToggleFollow: (actor: string | null) => void;
  onJumpToFile: (path: string) => void;
}

export function PresenceBar({
  presence,
  leases,
  followingActor,
  onToggleFollow,
  onJumpToFile,
}: PresenceBarProps) {
  const leaseByActor = useMemo(() => {
    const map = new Map<string, FileLeaseEntry>();
    for (const l of leases) map.set(l.actor, l);
    return map;
  }, [leases]);

  // Merge active presence with any lease holders not yet in presence
  const mergedActors = useMemo(() => {
    const seen = new Set<string>();
    const list: Array<{
      actor: string;
      path: string;
      line: number;
      status: string;
      intent: string;
      hasLease: boolean;
    }> = [];

    for (const p of presence) {
      seen.add(p.actor);
      list.push({
        actor: p.actor,
        path: p.path,
        line: p.line,
        status: p.status || "viewing",
        intent: p.intent || "",
        hasLease: leaseByActor.has(p.actor),
      });
    }
    for (const l of leases) {
      if (!seen.has(l.actor)) {
        list.push({
          actor: l.actor,
          path: l.path,
          line: 0,
          status: "editing",
          intent: l.intent || "holding lease",
          hasLease: true,
        });
      }
    }
    return list;
  }, [presence, leases, leaseByActor]);

  if (mergedActors.length === 0) {
    return null;
  }

  return (
    <div
      className="presence-strip"
      style={{
        flexWrap: "wrap",
        justifyContent: "space-between",
        gap: "0.45rem 0.75rem",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap", minWidth: 0 }}>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "0.35rem",
            fontWeight: 600,
            fontSize: 12,
            color: "var(--accent)",
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: "50%",
              background: "#10b981",
              boxShadow: "0 0 0 2px rgba(16, 185, 129, 0.25)",
            }}
          />
          Live ({mergedActors.length})
        </span>

        {mergedActors.map((entry) => {
          const isFollowing = followingActor === entry.actor;
          const color = colorForActor(entry.actor);
          const fileLabel = entry.path
            ? `${shortFilename(entry.path)}${entry.line > 0 ? `:${entry.line}` : ""}`
            : "";

          return (
            <div
              key={entry.actor}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "0.35rem",
                padding: "0.18rem 0.24rem 0.18rem 0.24rem",
                borderRadius: 999,
                background: isFollowing ? "var(--surface)" : "var(--surface)",
                border: `1.5px solid ${isFollowing ? "var(--accent)" : "var(--border-strong)"}`,
                boxShadow: isFollowing ? "0 0 0 2px var(--accent-soft)" : undefined,
                fontSize: 12,
              }}
              title={entry.intent ? `${entry.actor} — ${entry.intent}` : entry.actor}
            >
              <span
                style={{
                  width: 20,
                  height: 20,
                  borderRadius: "50%",
                  background: color,
                  color: "#fff",
                  fontSize: 10,
                  fontWeight: 700,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                {initialsForActor(entry.actor)}
              </span>

              <span style={{ fontWeight: 600, color: "var(--text)" }}>{entry.actor}</span>
              <span className="muted">·</span>
              <span style={{ color: "var(--text-secondary)" }}>{entry.status}</span>

              {entry.path && (
                <button
                  type="button"
                  className="btn-link"
                  style={{ fontSize: 12, fontFamily: "var(--font-mono)" }}
                  onClick={() => onJumpToFile(entry.path)}
                  title={`Jump to ${entry.path}`}
                >
                  {fileLabel}
                </button>
              )}

              {entry.hasLease && (
                <span className="pill-warn" style={{ padding: "0.04rem 0.36rem", fontSize: 10.5 }}>
                  lock
                </span>
              )}

              <button
                type="button"
                className={`btn btn-sm ${isFollowing ? "btn-primary" : "btn-ghost"}`}
                style={{
                  padding: "0.12rem 0.48rem",
                  fontSize: 11,
                  borderRadius: 999,
                }}
                onClick={() => onToggleFollow(isFollowing ? null : entry.actor)}
              >
                {isFollowing ? "Following" : "Follow"}
              </button>
            </div>
          );
        })}
      </div>

      {followingActor && (
        <div style={{ display: "inline-flex", alignItems: "center", gap: "0.4rem" }}>
          <span className="pill-accent">Spotlight: {followingActor}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: "0.14rem 0.45rem", fontSize: 11.5 }}
            onClick={() => onToggleFollow(null)}
          >
            Unfollow
          </button>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 2. CommentsDrawer — Line-anchored inline @agent comment threads
// ============================================================================

export interface CommentsDrawerProps {
  api: OpenDriveApi;
  driveId: string;
  filePath: string;
  onApplyDiff?: (diffText: string) => void;
  onNotify?: (kind: "info" | "success" | "warn" | "error", text: string) => void;
}

const AGENT_CHIPS = ["@claude", "@grok", "@codex", "@hermes", "@openclaw", "@agent"];

export function CommentsDrawer({
  api,
  driveId,
  filePath,
  onApplyDiff,
  onNotify,
}: CommentsDrawerProps) {
  const [threads, setThreads] = useState<CommentThreadEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<"open" | "resolved" | "all">("open");

  // New thread composer
  const [startLine, setStartLine] = useState("1");
  const [endLine, setEndLine] = useState("1");
  const [newBody, setNewBody] = useState("");
  const [newSuggestedDiff, setNewSuggestedDiff] = useState("");
  const [showDiffBox, setShowDiffBox] = useState(false);
  const [posting, setPosting] = useState(false);

  // Replies
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [busyThreadId, setBusyThreadId] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!driveId || !filePath) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.listComments(driveId, filePath);
      setThreads(res.threads || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load comments.");
    } finally {
      setLoading(false);
    }
  }, [api, driveId, filePath]);

  useEffect(() => {
    void load();
  }, [load]);

  const filteredThreads = useMemo(() => {
    if (statusFilter === "all") return threads;
    return threads.filter((t) => t.status === statusFilter);
  }, [threads, statusFilter]);

  const openCount = useMemo(
    () => threads.filter((t) => t.status === "open").length,
    [threads]
  );

  const handleCreateThread = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newBody.trim()) return;
    const sLine = Math.max(1, Number.parseInt(startLine, 10) || 1);
    const eLine = Math.max(sLine, Number.parseInt(endLine, 10) || sLine);

    setPosting(true);
    try {
      const res = await api.createCommentThread(driveId, {
        path: filePath,
        start_line: sLine,
        end_line: eLine,
        body: newBody.trim(),
        suggested_diff: newSuggestedDiff.trim() || undefined,
      });
      setThreads((prev) => [res.thread, ...prev]);
      setNewBody("");
      setNewSuggestedDiff("");
      setShowDiffBox(false);
      onNotify?.("success", `Added inline comment on L${sLine}${eLine > sLine ? `-L${eLine}` : ""}.`);
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not create comment thread.");
    } finally {
      setPosting(false);
    }
  };

  const handleReply = async (e: React.FormEvent, thread: CommentThreadEntry) => {
    e.preventDefault();
    const text = (replyDrafts[thread.id] || "").trim();
    if (!text) return;
    setBusyThreadId(thread.id);
    try {
      const res = await api.replyCommentThread(driveId, thread.id, { body: text });
      setThreads((prev) => prev.map((t) => (t.id === thread.id ? res.thread : t)));
      setReplyDrafts((prev) => ({ ...prev, [thread.id]: "" }));
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not post reply.");
    } finally {
      setBusyThreadId(null);
    }
  };

  const handleToggleStatus = async (thread: CommentThreadEntry) => {
    const nextStatus = thread.status === "open" ? "resolved" : "open";
    setBusyThreadId(thread.id);
    try {
      const res = await api.updateCommentThreadStatus(driveId, thread.id, nextStatus);
      setThreads((prev) => prev.map((t) => (t.id === thread.id ? res.thread : t)));
      onNotify?.("info", nextStatus === "resolved" ? "Thread resolved." : "Thread reopened.");
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not update thread status.");
    } finally {
      setBusyThreadId(null);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", height: "100%" }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem", flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
          <strong style={{ fontSize: 13.5 }}>Comments</strong>
          <span className="pill-accent">{openCount} open</span>
        </div>
        <div className="segmented-mini">
          {(["open", "resolved", "all"] as const).map((st) => (
            <button
              key={st}
              type="button"
              className={statusFilter === st ? "active" : ""}
              onClick={() => setStatusFilter(st)}
            >
              {st[0].toUpperCase() + st.slice(1)}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {/* New Thread Composer */}
      <form
        className="surface-card"
        style={{ padding: "0.85rem", gap: "0.55rem" }}
        onSubmit={handleCreateThread}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem", fontSize: 12 }}>
            <span className="muted">Lines</span>
            <input
              type="number"
              min={1}
              value={startLine}
              onChange={(e) => {
                setStartLine(e.target.value);
                if (Number(e.target.value) > Number(endLine)) {
                  setEndLine(e.target.value);
                }
              }}
              style={{ width: 62, padding: "0.24rem 0.4rem", fontSize: 12.5 }}
            />
          </label>
          <span className="muted" style={{ fontSize: 12 }}>to</span>
          <input
            type="number"
            min={1}
            value={endLine}
            onChange={(e) => setEndLine(e.target.value)}
            style={{ width: 62, padding: "0.24rem 0.4rem", fontSize: 12.5 }}
          />
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ marginLeft: "auto", fontSize: 11.5 }}
            onClick={() => setShowDiffBox((v) => !v)}
          >
            {showDiffBox ? "Hide diff" : "+ Suggest edit"}
          </button>
        </div>

        <div className="chip-group">
          {AGENT_CHIPS.map((chip) => (
            <button
              key={chip}
              type="button"
              className="chip"
              style={{ padding: "0.14rem 0.48rem", fontSize: 11.5 }}
              onClick={() =>
                setNewBody((prev) => `${prev && !prev.endsWith(" ") ? `${prev} ` : prev}${chip} `)
              }
            >
              {chip}
            </button>
          ))}
        </div>

        <textarea
          rows={2}
          value={newBody}
          onChange={(e) => setNewBody(e.target.value)}
          placeholder="Tag @claude, @grok, or @hermes with line-specific instructions..."
          style={{
            width: "100%",
            background: "var(--bg)",
            border: "1px solid var(--border-strong)",
            borderRadius: "var(--radius-sm)",
            padding: "0.48rem 0.6rem",
            fontSize: 13,
            resize: "vertical",
          }}
        />

        {showDiffBox && (
          <textarea
            rows={3}
            value={newSuggestedDiff}
            onChange={(e) => setNewSuggestedDiff(e.target.value)}
            placeholder="Optional suggested replacement text or diff snippet..."
            style={{
              width: "100%",
              background: "var(--surface-subtle)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-sm)",
              padding: "0.48rem 0.6rem",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              resize: "vertical",
            }}
          />
        )}

        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={posting || !newBody.trim()}
          >
            <IconPlus size={13} />
            <span>{posting ? "Posting..." : "Add comment"}</span>
          </button>
        </div>
      </form>

      {/* Thread List */}
      {loading ? (
        <p className="muted" style={{ fontSize: 13 }}>Loading inline comments...</p>
      ) : filteredThreads.length === 0 ? (
        <div className="surface-card" style={{ padding: "1rem", textAlign: "center" }}>
          <p className="muted" style={{ fontSize: 12.5 }}>
            No {statusFilter === "all" ? "" : `${statusFilter} `}comments on{" "}
            <code>{shortFilename(filePath)}</code>.
          </p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.65rem" }}>
          {filteredThreads.map((thread) => {
            const lineBadge =
              thread.start_line === thread.end_line
                ? `L${thread.start_line}`
                : `L${thread.start_line}–L${thread.end_line}`;
            const isBusy = busyThreadId === thread.id;
            const replyText = replyDrafts[thread.id] || "";

            return (
              <div
                key={thread.id}
                className="surface-card"
                style={{
                  padding: "0.85rem",
                  gap: "0.55rem",
                  opacity: thread.status === "resolved" ? 0.78 : 1,
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.45rem" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                    <span className="pill-accent" style={{ fontFamily: "var(--font-mono)" }}>
                      {lineBadge}
                    </span>
                    <span className={thread.status === "open" ? "pill-warn" : "pill-ok"}>
                      {thread.status}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={isBusy}
                    onClick={() => void handleToggleStatus(thread)}
                  >
                    {thread.status === "open" ? (
                      <>
                        <IconCheck size={13} />
                        <span>Resolve</span>
                      </>
                    ) : (
                      <span>Reopen</span>
                    )}
                  </button>
                </div>

                {/* Messages */}
                <div style={{ display: "flex", flexDirection: "column", gap: "0.45rem" }}>
                  {thread.messages.map((msg) => (
                    <div
                      key={msg.id}
                      style={{
                        padding: "0.45rem 0.6rem",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg)",
                        border: "1px solid var(--border)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "0.25rem",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", gap: "0.4rem", fontSize: 11.5 }}>
                        <strong style={{ color: "var(--text)" }}>{msg.actor}</strong>
                        <span className="muted">{formatDateTime(msg.created_at)}</span>
                      </div>
                      <div style={{ fontSize: 12.8, color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}>
                        {renderMentions(msg.body)}
                      </div>
                      {msg.suggested_diff && (
                        <div style={{ marginTop: "0.3rem", display: "flex", flexDirection: "column", gap: "0.35rem" }}>
                          <pre className="code-surface" style={{ padding: "0.5rem 0.65rem", fontSize: 11.8 }}>
                            {msg.suggested_diff}
                          </pre>
                          {onApplyDiff && (
                            <div>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() => onApplyDiff(msg.suggested_diff!)}
                              >
                                <IconSparkles size={13} />
                                <span>Apply suggested edit</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  ))}

                  {/* Thread-level suggested_diff if not already attached to a message */}
                  {thread.suggested_diff &&
                    !thread.messages.some((m) => m.suggested_diff === thread.suggested_diff) && (
                      <div style={{ display: "flex", flexDirection: "column", gap: "0.35rem" }}>
                        <pre className="code-surface" style={{ padding: "0.5rem 0.65rem", fontSize: 11.8 }}>
                          {thread.suggested_diff}
                        </pre>
                        {onApplyDiff && (
                          <div>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => onApplyDiff(thread.suggested_diff!)}
                            >
                              <IconSparkles size={13} />
                              <span>Apply suggested edit</span>
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                </div>

                {/* Reply box */}
                <form
                  onSubmit={(e) => void handleReply(e, thread)}
                  style={{ display: "flex", gap: "0.4rem", alignItems: "center" }}
                >
                  <input
                    type="text"
                    style={{ flex: 1, minWidth: 0, padding: "0.34rem 0.55rem", fontSize: 12.5 }}
                    value={replyText}
                    onChange={(e) =>
                      setReplyDrafts((prev) => ({ ...prev, [thread.id]: e.target.value }))
                    }
                    placeholder="Reply or @mention an agent..."
                  />
                  <button
                    type="submit"
                    className="btn btn-secondary btn-sm"
                    disabled={isBusy || !replyText.trim()}
                  >
                    Reply
                  </button>
                </form>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 3. BlackboardPanel — Shared Swarm Working Memory
// ============================================================================

export interface BlackboardPanelProps {
  api: OpenDriveApi;
  driveId: string;
  driveName: string;
  onNotify?: (kind: "info" | "success" | "warn" | "error", text: string) => void;
}

const BB_CATEGORIES = ["decision", "map", "todo", "note"] as const;

function formatBlackboardValue(val: unknown): string {
  if (typeof val === "string") return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function categoryPillClass(category: string): string {
  switch (category) {
    case "decision":
      return "pill-accent";
    case "map":
      return "pill-ok";
    case "todo":
      return "pill-warn";
    default:
      return "pill-soft";
  }
}

export function BlackboardPanel({
  api,
  driveId,
  driveName,
  onNotify,
}: BlackboardPanelProps) {
  const [entries, setEntries] = useState<BlackboardEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [categoryFilter, setCategoryFilter] = useState<string>("all");

  const [editKey, setEditKey] = useState("");
  const [editCategory, setEditCategory] = useState<string>("decision");
  const [editValue, setEditValue] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listBlackboard(driveId);
      setEntries(res.entries || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load blackboard entries.");
    } finally {
      setLoading(false);
    }
  }, [api, driveId]);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    if (categoryFilter === "all") return entries;
    return entries.filter((e) => e.category === categoryFilter);
  }, [entries, categoryFilter]);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedKey = editKey.trim();
    if (!cleanedKey || !editValue.trim()) return;
    setSaving(true);
    setError(null);

    let parsedValue: unknown = editValue.trim();
    const trimmed = editValue.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        parsedValue = JSON.parse(trimmed);
      } catch {
        parsedValue = trimmed;
      }
    }

    try {
      const res = await api.setBlackboardEntry(driveId, cleanedKey, {
        category: editCategory,
        value: parsedValue,
      });
      setEntries((prev) => {
        const exists = prev.some((item) => item.key === res.entry.key);
        if (exists) return prev.map((item) => (item.key === res.entry.key ? res.entry : item));
        return [res.entry, ...prev];
      });
      setEditKey("");
      setEditValue("");
      onNotify?.("success", `Saved blackboard key "${cleanedKey}".`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to save entry.";
      setError(msg);
      onNotify?.("error", msg);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (key: string) => {
    setDeletingKey(key);
    try {
      await api.deleteBlackboardEntry(driveId, key);
      setEntries((prev) => prev.filter((item) => item.key !== key));
      onNotify?.("info", `Removed "${key}" from swarm blackboard.`);
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not delete entry.");
    } finally {
      setDeletingKey(null);
    }
  };

  const startEditing = (entry: BlackboardEntry) => {
    setEditKey(entry.key);
    setEditCategory(entry.category || "note");
    setEditValue(formatBlackboardValue(entry.value));
  };

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
            <h1>Swarm Working Memory — {driveName}</h1>
            <span className="pill-accent">Shared Blackboard</span>
          </div>
          <p className="page-subtitle">
            Pin shared architecture maps, key decisions, open TODOs, and handoff notes so every human
            and AI agent wakes up instantly oriented via <code>orient</code>.
          </p>
        </div>

        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
          Refresh
        </button>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {/* Add / Update Entry Form */}
      <div className="surface-card">
        <div className="card-head">
          <div>
            <h3>Pin to Blackboard</h3>
            <p className="muted" style={{ fontSize: 13 }}>
              Use structured keys like <code>arch.map</code>, <code>decision.auth</code>, or{" "}
              <code>todo.v2_launch</code>. Plain text or JSON values are supported.
            </p>
          </div>
        </div>

        <form className="stack-form" onSubmit={handleSave}>
          <div className="form-row-2">
            <label className="field">
              <span>Key</span>
              <input
                type="text"
                required
                value={editKey}
                onChange={(e) => setEditKey(e.target.value)}
                placeholder="e.g. decision.storage_tiering"
              />
            </label>
            <div className="field">
              <span>Category</span>
              <div className="chip-group">
                {BB_CATEGORIES.map((cat) => (
                  <button
                    key={cat}
                    type="button"
                    className={`chip ${editCategory === cat ? "active" : ""}`}
                    onClick={() => setEditCategory(cat)}
                  >
                    {cat}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <label className="field">
            <span>Value (text or JSON)</span>
            <textarea
              rows={3}
              required
              value={editValue}
              onChange={(e) => setEditValue(e.target.value)}
              placeholder="Write shared context, architecture summary, or JSON object..."
              style={{
                background: "var(--surface)",
                border: "1px solid var(--border-strong)",
                borderRadius: "var(--radius-sm)",
                padding: "0.55rem 0.72rem",
                fontFamily: "var(--font-mono)",
                fontSize: 12.8,
                resize: "vertical",
              }}
            />
          </label>

          <div style={{ display: "flex", gap: "0.45rem" }}>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={saving || !editKey.trim() || !editValue.trim()}
            >
              <IconPlus size={14} />
              <span>{saving ? "Saving..." : "Save to Blackboard"}</span>
            </button>
            {(editKey || editValue) && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setEditKey("");
                  setEditValue("");
                }}
              >
                Clear
              </button>
            )}
          </div>
        </form>
      </div>

      {/* Entries List */}
      <div className="surface-card">
        <div className="card-head" style={{ flexWrap: "wrap" }}>
          <h3>Active Memory Entries ({filtered.length})</h3>
          <div className="segmented-mini">
            {(["all", ...BB_CATEGORIES] as const).map((cat) => (
              <button
                key={cat}
                type="button"
                className={categoryFilter === cat ? "active" : ""}
                onClick={() => setCategoryFilter(cat)}
              >
                {cat === "all" ? "All" : cat}
              </button>
            ))}
          </div>
        </div>

        {loading ? (
          <p className="muted">Loading shared working memory...</p>
        ) : filtered.length === 0 ? (
          <p className="muted">
            No entries yet. Pin an architecture map or decision above so agents can orient in one call.
          </p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {filtered.map((entry) => {
              const formatted = formatBlackboardValue(entry.value);
              const isMultilineOrJson = typeof entry.value !== "string" || formatted.includes("\n");
              return (
                <div
                  key={entry.key}
                  className="list-row"
                  style={{ flexDirection: "column", alignItems: "stretch", gap: "0.5rem" }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.6rem", flexWrap: "wrap" }}>
                    <div className="row-title">
                      <code style={{ fontWeight: 600 }}>{entry.key}</code>
                      <span className={categoryPillClass(entry.category)}>
                        {entry.category || "note"}
                      </span>
                      <span className="muted" style={{ fontSize: 12, display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <IconUsers size={12} />
                        {entry.updated_by}
                        <span>·</span>
                        <IconClock size={12} />
                        {formatDateTime(entry.updated_at)}
                      </span>
                    </div>

                    <div style={{ display: "flex", gap: "0.35rem" }}>
                      <CopyButton text={formatted} label="Copy" variant="ghost" />
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => startEditing(entry)}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger-soft btn-sm"
                        disabled={deletingKey === entry.key}
                        onClick={() => void handleDelete(entry.key)}
                      >
                        <IconTrash size={13} />
                        <span>{deletingKey === entry.key ? "..." : "Delete"}</span>
                      </button>
                    </div>
                  </div>

                  {isMultilineOrJson ? (
                    <pre className="code-surface" style={{ padding: "0.6rem 0.75rem", maxHeight: 220, overflow: "auto" }}>
                      {formatted}
                    </pre>
                  ) : (
                    <div style={{ fontSize: 13.5, color: "var(--text-secondary)" }}>{formatted}</div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 4. OutlineView — Structural Skeleton & Schema Preview
// ============================================================================

export interface OutlineViewProps {
  api: OpenDriveApi;
  driveId: string;
  documentId: string;
  onJumpToLine?: (line: number) => void;
}

export function OutlineView({
  api,
  driveId,
  documentId,
  onJumpToLine,
}: OutlineViewProps) {
  const [outline, setOutline] = useState<FileOutlineResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");

  useEffect(() => {
    let cancelled = false;
    if (!driveId || !documentId) return;
    setLoading(true);
    setError(null);
    api
      .getFileOutline(driveId, documentId)
      .then((res) => {
        if (!cancelled) setOutline(res);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Could not load file outline.");
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [api, driveId, documentId]);

  const filteredSymbols = useMemo(() => {
    if (!outline?.symbols) return [];
    const q = filter.trim().toLowerCase();
    if (!q) return outline.symbols;
    return outline.symbols.filter(
      (s) => s.name.toLowerCase().includes(q) || s.kind.toLowerCase().includes(q)
    );
  }, [outline, filter]);

  const sampleRows = useMemo(
    () => (outline?.sample_rows ? outline.sample_rows.slice(0, 5) : []),
    [outline]
  );

  if (loading) {
    return (
      <div style={{ padding: "0.75rem" }} className="muted">
        Extracting file skeleton...
      </div>
    );
  }

  if (error) {
    return <div className="alert alert-error">{error}</div>;
  }

  if (!outline) {
    return null;
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
      {/* Header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.45rem", flexWrap: "wrap" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
          <IconFile size={14} className="accent-icon" />
          <strong style={{ fontSize: 13.5 }}>Outline</strong>
          <span className="pill-accent">{outline.kind}</span>
        </div>
        <span className="pill-soft" style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
          {outline.total_lines} lines
        </span>
      </div>

      {/* Filter input for outlines with several symbols */}
      {outline.symbols.length > 5 && (
        <div className="search-box">
          <IconSearch size={13} className="search-icon" />
          <input
            type="text"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter symbols or headings..."
            style={{ fontSize: 12.5 }}
          />
        </div>
      )}

      {/* Symbols / Headings Tree */}
      {filteredSymbols.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          {filteredSymbols.map((sym, idx) => (
            <button
              key={`${sym.line}:${sym.name}:${idx}`}
              type="button"
              className="file-row"
              style={{
                padding: "0.35rem 0.5rem",
                paddingLeft: `${0.5 + Math.min(sym.depth, 5) * 0.75}rem`,
                gap: "0.45rem",
              }}
              onClick={() => onJumpToLine?.(sym.line)}
              title={`Jump to line ${sym.line}`}
            >
              <span
                className="pill-soft"
                style={{
                  fontFamily: "var(--font-mono)",
                  fontSize: 10.5,
                  padding: "0.06rem 0.36rem",
                  flexShrink: 0,
                }}
              >
                {sym.kind}
              </span>
              <span className="row-main truncate" style={{ fontSize: 12.8 }}>
                {sym.name}
              </span>
              <span className="version-pill">:{sym.line}</span>
            </button>
          ))}
        </div>
      ) : !outline.schema?.length ? (
        <p className="muted" style={{ fontSize: 12.5 }}>
          {filter ? "No matching symbols." : "No structural headings or symbols detected."}
        </p>
      ) : null}

      {/* Schema & 5 Sample Rows (CSV / JSON) */}
      {outline.schema && outline.schema.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: "0.55rem", marginTop: "0.25rem" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
            <IconShield size={13} className="accent-icon" />
            <span className="list-label">Detected Schema ({outline.schema.length} fields)</span>
          </div>
          <div className="chip-group">
            {outline.schema.map((col) => (
              <span key={col} className="pill-soft" style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
                {col}
              </span>
            ))}
          </div>

          {sampleRows.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "0.3rem" }}>
              <span className="list-label">Sample Rows ({sampleRows.length})</span>
              <div
                style={{
                  overflowX: "auto",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--surface)",
                }}
              >
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11.8 }}>
                  <thead>
                    <tr style={{ background: "var(--surface-subtle)", borderBottom: "1px solid var(--border)" }}>
                      {outline.schema.map((col) => (
                        <th
                          key={col}
                          style={{
                            textAlign: "left",
                            padding: "0.35rem 0.55rem",
                            fontFamily: "var(--font-mono)",
                            fontWeight: 600,
                            whiteSpace: "nowrap",
                            color: "var(--text-secondary)",
                          }}
                        >
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sampleRows.map((row, rIdx) => (
                      <tr key={rIdx} style={{ borderBottom: "1px solid var(--border)" }}>
                        {outline.schema!.map((col) => {
                          const cell = row[col];
                          const display =
                            cell === null || cell === undefined
                              ? ""
                              : typeof cell === "object"
                                ? JSON.stringify(cell)
                                : String(cell);
                          return (
                            <td
                              key={col}
                              style={{
                                padding: "0.32rem 0.55rem",
                                whiteSpace: "nowrap",
                                maxWidth: 180,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                color: "var(--text)",
                              }}
                              title={display}
                            >
                              {display}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
