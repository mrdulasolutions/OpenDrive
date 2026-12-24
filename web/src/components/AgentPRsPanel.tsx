import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { ArtifactProposalEntry, OpenDriveApi } from "../api";
import {
  IconCheck,
  IconClock,
  IconShield,
  IconSparkles,
  IconTrash,
} from "../icons";

export interface AgentPRsPanelProps {
  api: OpenDriveApi;
  onMerged?: () => void | Promise<void>;
  onNotify?: (kind: "info" | "success" | "warn" | "error", text: string) => void;
}

type FilterStatus = "open" | "merged" | "closed" | "all";

const QUICK_MENTIONS = ["@agent", "@claude", "@grok", "@codex", "@hermes", "@openclaw"];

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

function renderMentionText(text: string): React.ReactNode {
  const parts = text.split(/(@[a-zA-Z0-9_-]+)/g);
  return parts.map((part, idx) =>
    part.startsWith("@") ? (
      <span
        key={idx}
        style={{
          color: "var(--accent)",
          fontWeight: 600,
          background: "var(--accent-soft)",
          padding: "0.05rem 0.3rem",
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

export function AgentPRsPanel({ api, onMerged, onNotify }: AgentPRsPanelProps) {
  const [proposals, setProposals] = useState<ArtifactProposalEntry[]>([]);
  const [filter, setFilter] = useState<FilterStatus>("open");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [expandedLogs, setExpandedLogs] = useState<Record<string, boolean>>({});
  const [commentDrafts, setCommentDrafts] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listArtifactProposals();
      setProposals(res.proposals || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Agent PR proposals.");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load]);

  const counts = useMemo(() => {
    let open = 0;
    let merged = 0;
    let closed = 0;
    for (const p of proposals) {
      if (p.status === "open") open++;
      else if (p.status === "merged") merged++;
      else if (p.status === "closed") closed++;
    }
    return { open, merged, closed, all: proposals.length };
  }, [proposals]);

  const visibleProposals = useMemo(() => {
    if (filter === "all") return proposals;
    return proposals.filter((p) => p.status === filter);
  }, [proposals, filter]);

  const updateProposalInState = (updated: ArtifactProposalEntry) => {
    setProposals((prev) => prev.map((item) => (item.id === updated.id ? updated : item)));
  };

  const handleRunSandboxCheck = async (proposal: ArtifactProposalEntry) => {
    setBusyAction((prev) => ({ ...prev, [proposal.id]: "checking" }));
    try {
      const res = await api.runProposalSandboxCheck(proposal.id);
      if (res.proposal) {
        updateProposalInState(res.proposal);
      } else {
        updateProposalInState({
          ...proposal,
          sandbox_status: res.sandbox_status,
          sandbox_output: res.sandbox_output,
        });
      }
      setExpandedLogs((prev) => ({ ...prev, [proposal.id]: true }));
      onNotify?.(
        res.sandbox_status === "passed" ? "success" : "warn",
        `Sandbox check ${res.sandbox_status} for "${proposal.title}".`
      );
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Sandbox check failed.");
    } finally {
      setBusyAction((prev) => {
        const next = { ...prev };
        delete next[proposal.id];
        return next;
      });
    }
  };

  const handleMerge = async (proposal: ArtifactProposalEntry) => {
    setBusyAction((prev) => ({ ...prev, [proposal.id]: "merging" }));
    try {
      const res = await api.mergeArtifactProposal(proposal.id);
      if (res.proposal) {
        updateProposalInState(res.proposal);
      } else {
        updateProposalInState({ ...proposal, status: "merged" });
      }
      onNotify?.(
        "success",
        `Merged "${proposal.title}" into ${proposal.source_repo}${
          res.synced_files ? ` (${res.synced_files} files synced)` : ""
        }.`
      );
      await onMerged?.();
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Merge failed.");
    } finally {
      setBusyAction((prev) => {
        const next = { ...prev };
        delete next[proposal.id];
        return next;
      });
    }
  };

  const handleClose = async (proposal: ArtifactProposalEntry) => {
    setBusyAction((prev) => ({ ...prev, [proposal.id]: "closing" }));
    try {
      const res = await api.closeArtifactProposal(proposal.id);
      if (res.proposal) {
        updateProposalInState(res.proposal);
      } else {
        updateProposalInState({ ...proposal, status: "closed" });
      }
      onNotify?.("info", `Closed proposal "${proposal.title}".`);
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not close proposal.");
    } finally {
      setBusyAction((prev) => {
        const next = { ...prev };
        delete next[proposal.id];
        return next;
      });
    }
  };

  const handlePostComment = async (e: React.FormEvent, proposal: ArtifactProposalEntry) => {
    e.preventDefault();
    const text = (commentDrafts[proposal.id] || "").trim();
    if (!text) return;
    setBusyAction((prev) => ({ ...prev, [proposal.id]: "commenting" }));
    try {
      const res = await api.commentArtifactProposal(proposal.id, { body: text });
      if (res.proposal) {
        updateProposalInState(res.proposal);
      } else if (res.comment) {
        updateProposalInState({
          ...proposal,
          comments: [...proposal.comments, res.comment],
        });
      }
      setCommentDrafts((prev) => ({ ...prev, [proposal.id]: "" }));
      onNotify?.("success", "Comment posted to Agent PR.");
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not post comment.");
    } finally {
      setBusyAction((prev) => {
        const next = { ...prev };
        delete next[proposal.id];
        return next;
      });
    }
  };

  const appendMention = (proposalId: string, handle: string) => {
    setCommentDrafts((prev) => {
      const existing = prev[proposalId] || "";
      const prefix = existing && !existing.endsWith(" ") ? `${existing} ` : existing;
      return { ...prev, [proposalId]: `${prefix}${handle} ` };
    });
  };

  return (
    <div className="page-container">
      {/* Header */}
      <div className="page-header">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", flexWrap: "wrap" }}>
            <h1>Agent PRs & Proposed Forks</h1>
            {counts.open > 0 && <span className="pill-accent">{counts.open} open</span>}
          </div>
          <p className="page-subtitle">
            Review work submitted by AI agents on isolated Cloudflare Artifacts forks. Run sandbox checks,
            request revisions inline, and merge verified changes directly into your Drive.
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
          <div className="segmented-mini" role="tablist" aria-label="Proposal status filter">
            {(
              [
                ["open", `Open (${counts.open})`],
                ["merged", `Merged (${counts.merged})`],
                ["closed", `Closed (${counts.closed})`],
                ["all", `All (${counts.all})`],
              ] as Array<[FilterStatus, string]>
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={filter === key ? "active" : ""}
                onClick={() => setFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
            Refresh
          </button>
        </div>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {loading ? (
        <div className="surface-card">
          <p className="muted">Loading Agent PRs...</p>
        </div>
      ) : visibleProposals.length === 0 ? (
        <div className="surface-card" style={{ alignItems: "center", textAlign: "center", padding: "2.25rem 1.5rem" }}>
          <IconSparkles size={24} className="accent-icon" />
          <h3>
            {filter === "open"
              ? "No open Agent PRs"
              : filter === "all"
                ? "No proposals yet"
                : `No ${filter} proposals`}
          </h3>
          <p className="muted" style={{ maxWidth: 460 }}>
            Fork any repository in Cloudflare Artifacts for an AI agent, and its proposed changes will show up
            here for sandbox checks, inline review comments, and 1-click merging.
          </p>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
          {visibleProposals.map((proposal) => {
            const busy = busyAction[proposal.id];
            const logOpen = Boolean(expandedLogs[proposal.id]);
            const draft = commentDrafts[proposal.id] || "";

            return (
              <div key={proposal.id} className="surface-card">
                {/* Top row: Title + Badges + Action Buttons */}
                <div className="card-head" style={{ flexWrap: "wrap", alignItems: "flex-start" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.35rem", flex: "1 1 320px", minWidth: 0 }}>
                    <div className="row-title">
                      <h3 style={{ margin: 0 }}>{proposal.title}</h3>
                      <span
                        className={
                          proposal.status === "open"
                            ? "pill-accent"
                            : proposal.status === "merged"
                              ? "pill-ok"
                              : "pill-muted"
                        }
                      >
                        {proposal.status}
                      </span>

                      {/* Sandbox Check Badge */}
                      {proposal.sandbox_status === "passed" ? (
                        <span className="pill-ok" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <IconCheck size={12} />
                          Sandbox Passed
                        </span>
                      ) : proposal.sandbox_status === "failed" ? (
                        <span
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: 4,
                            fontSize: 12,
                            fontWeight: 500,
                            padding: "0.16rem 0.55rem",
                            borderRadius: 999,
                            background: "var(--danger-bg)",
                            color: "var(--danger-text)",
                            border: "1px solid var(--danger-border)",
                          }}
                        >
                          Sandbox Failed
                        </span>
                      ) : (
                        <span className="pill-soft">Sandbox Not Run</span>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap", fontSize: 12.5 }}>
                      <code style={{ fontWeight: 600 }}>
                        {proposal.fork_repo} → {proposal.source_repo}
                      </code>
                      <span className="muted">by</span>
                      <code>{proposal.created_by}</code>
                      <span className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                        <IconClock size={12} />
                        {formatDateTime(proposal.updated_at || proposal.created_at)}
                      </span>
                    </div>

                    {proposal.description && (
                      <p style={{ fontSize: 13.5, color: "var(--text-secondary)", marginTop: "0.15rem" }}>
                        {proposal.description}
                      </p>
                    )}
                  </div>

                  {/* Action Controls */}
                  <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={Boolean(busy)}
                      onClick={() => void handleRunSandboxCheck(proposal)}
                    >
                      <IconShield size={14} />
                      <span>{busy === "checking" ? "Running check..." : "Run Sandbox Check"}</span>
                    </button>

                    {proposal.sandbox_output && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() =>
                          setExpandedLogs((prev) => ({ ...prev, [proposal.id]: !prev[proposal.id] }))
                        }
                      >
                        {logOpen ? "Hide Check Log" : "View Check Log"}
                      </button>
                    )}

                    {proposal.status === "open" && (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={Boolean(busy)}
                          onClick={() => void handleMerge(proposal)}
                        >
                          <IconCheck size={14} />
                          <span>{busy === "merging" ? "Merging..." : "Merge to Drive"}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-sm"
                          disabled={Boolean(busy)}
                          onClick={() => void handleClose(proposal)}
                        >
                          <IconTrash size={13} />
                          <span>{busy === "closing" ? "Closing..." : "Close"}</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Expandable Sandbox Check Output Log */}
                {logOpen && proposal.sandbox_output && (
                  <div
                    style={{
                      display: "flex",
                      flexDirection: "column",
                      gap: "0.35rem",
                    }}
                  >
                    <span className="list-label">Sandbox Check Output</span>
                    <pre
                      className="code-surface"
                      style={{
                        maxHeight: 240,
                        overflow: "auto",
                        whiteSpace: "pre-wrap",
                        borderColor:
                          proposal.sandbox_status === "failed"
                            ? "var(--danger-border)"
                            : proposal.sandbox_status === "passed"
                              ? "var(--ok-text)"
                              : "var(--border)",
                      }}
                    >
                      {proposal.sandbox_output}
                    </pre>
                  </div>
                )}

                {/* Inline Review Comment Thread */}
                <div
                  style={{
                    borderTop: "1px solid var(--border)",
                    paddingTop: "0.75rem",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.6rem",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                    <span className="list-label">
                      Review Discussion ({proposal.comments?.length || 0})
                    </span>
                  </div>

                  {proposal.comments && proposal.comments.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "0.45rem" }}>
                      {proposal.comments.map((comment) => (
                        <div
                          key={comment.id}
                          className="list-row"
                          style={{
                            flexDirection: "column",
                            alignItems: "stretch",
                            gap: "0.25rem",
                            padding: "0.55rem 0.75rem",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.5rem" }}>
                            <strong style={{ fontSize: 12.5 }}>{comment.actor}</strong>
                            <span className="muted" style={{ fontSize: 11.5 }}>
                              {formatDateTime(comment.created_at)}
                            </span>
                          </div>
                          <div style={{ fontSize: 13, color: "var(--text-secondary)", whiteSpace: "pre-wrap" }}>
                            {renderMentionText(comment.body)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Comment Composer */}
                  <form
                    onSubmit={(e) => void handlePostComment(e, proposal)}
                    style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}
                  >
                    <div style={{ display: "flex", gap: "0.35rem", alignItems: "center", flexWrap: "wrap" }}>
                      <span className="muted" style={{ fontSize: 11.5 }}>
                        Mention:
                      </span>
                      {QUICK_MENTIONS.map((m) => (
                        <button
                          key={m}
                          type="button"
                          className="chip"
                          style={{ padding: "0.14rem 0.5rem", fontSize: 11.5 }}
                          onClick={() => appendMention(proposal.id, m)}
                        >
                          {m}
                        </button>
                      ))}
                    </div>
                    <div style={{ display: "flex", gap: "0.5rem", alignItems: "center" }}>
                      <input
                        type="text"
                        style={{ flex: 1, minWidth: 0, padding: "0.42rem 0.65rem", fontSize: 13 }}
                        value={draft}
                        onChange={(e) =>
                          setCommentDrafts((prev) => ({ ...prev, [proposal.id]: e.target.value }))
                        }
                        placeholder="Leave review feedback or ask @agent to revise..."
                      />
                      <button
                        type="submit"
                        className="btn btn-secondary btn-sm"
                        disabled={busy === "commenting" || !draft.trim()}
                      >
                        {busy === "commenting" ? "Sending..." : "Comment"}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
