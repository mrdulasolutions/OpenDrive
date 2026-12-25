import React, { useCallback, useEffect, useState } from "react";
import type {
  ApprovalPolicyEntry,
  AuditEventEntry,
  Drive,
  DriveEvent,
  DrivePolicyConfig,
  FileDiffResult,
  FileEntry,
  FolderAclEntry,
  OpenDriveApi,
  PendingApprovalEntry,
  ShareLinkEntry,
  SnapshotEntry,
  WebhookEntry,
} from "../api";
import {
  IconActivity,
  IconCheck,
  IconClock,
  IconDownload,
  IconHistory,
  IconPlus,
  IconShield,
  IconTrash,
  IconUsers,
} from "../icons";
import { CopyButton } from "./CopyButton";
import { DiffViewer } from "./DiffViewer";

type NotifyFn = (message: string, tone?: "success" | "warn" | "error" | "info") => void;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function isAgentActor(actor: string): boolean {
  return actor.startsWith("sandbox:") || actor.toLowerCase().includes("agent") || actor.toLowerCase().includes("mcp");
}

// ============================================================================
// 1. SnapshotsPanel
// ============================================================================

export interface SnapshotsPanelProps {
  api: OpenDriveApi;
  driveId: string;
  driveName: string;
  canWrite?: boolean;
  onRestored?: () => void | Promise<void>;
  onNotify?: NotifyFn;
}

export function SnapshotsPanel({
  api,
  driveId,
  driveName,
  canWrite = true,
  onRestored,
  onNotify,
}: SnapshotsPanelProps) {
  const [snapshots, setSnapshots] = useState<SnapshotEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [creating, setCreating] = useState(false);

  const [confirmRestoreId, setConfirmRestoreId] = useState<string | null>(null);
  const [restoringId, setRestoringId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listSnapshots(driveId);
      setSnapshots(res.snapshots || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load snapshots.");
    } finally {
      setLoading(false);
    }
  }, [api, driveId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError(null);
    try {
      await api.createSnapshot(driveId, {
        name: name.trim(),
        description: description.trim() || undefined,
      });
      setName("");
      setDescription("");
      onNotify?.(`Snapshot created for ${driveName}.`, "success");
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to create snapshot.";
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setCreating(false);
    }
  };

  const handleRestore = async (snap: SnapshotEntry) => {
    setRestoringId(snap.id);
    setError(null);
    try {
      const res = await api.restoreSnapshot(driveId, snap.id);
      setConfirmRestoreId(null);
      onNotify?.(
        `Restored "${snap.name}" (${res.restored_files ?? snap.file_count} files).`,
        "success"
      );
      await onRestored?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Restore failed.";
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setRestoringId(null);
    }
  };

  const handleDelete = async (snap: SnapshotEntry) => {
    try {
      await api.deleteSnapshot(driveId, snap.id);
      setConfirmDeleteId(null);
      setSnapshots((prev) => prev.filter((s) => s.id !== snap.id));
      onNotify?.(`Deleted snapshot "${snap.name}".`, "info");
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Could not delete snapshot.", "error");
    }
  };

  return (
    <div className="settings-stack">
      <div className="surface-card">
        <div className="card-head">
          <div>
            <h3>Drive Snapshots — {driveName}</h3>
            <p className="muted" style={{ fontSize: 13 }}>
              Freeze an instant restore point of every file in this drive. Uses <strong>0 extra R2 storage</strong>{" "}
              because snapshots point to existing content-addressed revisions.
            </p>
          </div>
          <span className="pill-ok">0 extra storage</span>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        {canWrite && (
          <form className="stack-form" onSubmit={handleCreate}>
            <div className="form-row-2">
              <label className="field">
                <span>Snapshot name</span>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="e.g. Before Q4 agent cleanup"
                />
              </label>
              <label className="field">
                <span>Note (optional)</span>
                <input
                  type="text"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Why you took this checkpoint"
                />
              </label>
            </div>
            <div>
              <button type="submit" className="btn btn-primary btn-sm" disabled={creating || !name.trim()}>
                <IconPlus size={14} />
                <span>{creating ? "Creating snapshot..." : "Create snapshot"}</span>
              </button>
            </div>
          </form>
        )}
      </div>

      <div className="surface-card">
        <div className="card-head">
          <h3>Saved Snapshots ({snapshots.length})</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
            Refresh
          </button>
        </div>

        {loading ? (
          <p className="muted">Loading snapshots...</p>
        ) : snapshots.length === 0 ? (
          <p className="muted">No snapshots yet. Create one before letting an AI agent run bulk edits.</p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {snapshots.map((snap) => (
              <div key={snap.id} className="list-row" style={{ flexWrap: "wrap" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row-title">
                    <strong>{snap.name}</strong>
                    <span className="pill-soft">
                      {snap.file_count} file{snap.file_count === 1 ? "" : "s"}
                    </span>
                    <span className="pill-soft">{formatBytes(snap.total_bytes)}</span>
                  </div>
                  <div className="row-sub">
                    {snap.description ? `${snap.description} · ` : ""}
                    Taken {formatDateTime(snap.created_at)} by <code>{snap.created_by}</code>
                  </div>
                </div>

                {canWrite && (
                  <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
                    {confirmRestoreId === snap.id ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setConfirmRestoreId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={restoringId === snap.id}
                          onClick={() => void handleRestore(snap)}
                        >
                          {restoringId === snap.id ? "Restoring..." : "Confirm restore drive"}
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => setConfirmRestoreId(snap.id)}
                      >
                        <IconHistory size={14} />
                        <span>Restore drive</span>
                      </button>
                    )}

                    {confirmDeleteId === snap.id ? (
                      <>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setConfirmDeleteId(null)}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-sm"
                          onClick={() => void handleDelete(snap)}
                        >
                          Delete
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setConfirmDeleteId(snap.id)}
                        title="Delete snapshot"
                      >
                        <IconTrash size={14} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 2. SharesPanel
// ============================================================================

export interface SharesPanelProps {
  api: OpenDriveApi;
  driveId: string;
  driveName: string;
  files?: FileEntry[];
  origin?: string;
  onNotify?: NotifyFn;
}

const TTL_PRESETS = [
  { label: "24 hours", seconds: 86400 },
  { label: "7 days", seconds: 7 * 86400 },
  { label: "30 days", seconds: 30 * 86400 },
];

export function SharesPanel({
  api,
  driveId,
  driveName,
  files = [],
  origin = typeof window !== "undefined" ? window.location.origin : "",
  onNotify,
}: SharesPanelProps) {
  const [shares, setShares] = useState<ShareLinkEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [kind, setKind] = useState<"read" | "dropbox">("read");
  const [label, setLabel] = useState("");
  const [documentId, setDocumentId] = useState("");
  const [folderPrefix, setFolderPrefix] = useState("");
  const [ttlSeconds, setTtlSeconds] = useState(7 * 86400);
  const [password, setPassword] = useState("");
  const [emailDomain, setEmailDomain] = useState("");
  const [maxUses, setMaxUses] = useState("");
  const [creating, setCreating] = useState(false);

  const [createdLink, setCreatedLink] = useState<{ label: string; url: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listShares(driveId);
      setShares(res.shares || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load share links.");
    } finally {
      setLoading(false);
    }
  }, [api, driveId]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setError(null);
    try {
      const cleanOrigin = origin.replace(/\/+$/, "");
      const res = await api.createShare(driveId, {
        kind,
        label: label.trim() || (kind === "dropbox" ? "File Request Dropbox" : "Shared Link"),
        document_id: kind === "read" && documentId ? documentId : null,
        folder_prefix: kind === "dropbox" || !documentId ? folderPrefix.trim().replace(/^\/+|\/+$/g, "") : "",
        password: password.trim() || undefined,
        allowed_email_domain: emailDomain.trim().replace(/^@/, "") || undefined,
        ttl_seconds: ttlSeconds,
        max_uses: maxUses.trim() ? Math.max(1, Number(maxUses)) : null,
      });
      const token = res.token || res.share.token;
      const shareUrl = res.url || (token ? `${cleanOrigin}/?share=${encodeURIComponent(token)}` : "");
      if (shareUrl) {
        setCreatedLink({ label: res.share.label, url: shareUrl });
      }
      setLabel("");
      setPassword("");
      setEmailDomain("");
      setMaxUses("");
      onNotify?.("Share link created.", "success");
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to create share link.";
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (share: ShareLinkEntry) => {
    try {
      await api.revokeShare(driveId, share.id);
      onNotify?.(`Revoked "${share.label}".`, "info");
      await load();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Could not revoke link.", "error");
    }
  };

  const activeShares = shares.filter((s) => !s.revoked_at);

  return (
    <div className="settings-stack">
      {createdLink && (
        <div className="secret-banner">
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong>Share link ready — {createdLink.label}</strong>
            <p className="muted" style={{ fontSize: 12.5 }}>
              Copy and send this URL. For security, the full token is only shown right now.
            </p>
            <code className="secret-code">{createdLink.url}</code>
          </div>
          <div className="secret-actions">
            <CopyButton text={createdLink.url} label="Copy link" variant="primary" />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCreatedLink(null)}>
              Done
            </button>
          </div>
        </div>
      )}

      <div className="surface-card">
        <div className="card-head">
          <div>
            <h3>External Share Links &amp; Upload Dropboxes — {driveName}</h3>
            <p className="muted" style={{ fontSize: 13 }}>
              Share a read-only file or folder with clients, or create a drag-and-drop File Request Dropbox where
              external contractors can upload files directly into a chosen folder.
            </p>
          </div>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        <form className="stack-form" onSubmit={handleCreate}>
          <div className="segmented" style={{ maxWidth: 360 }}>
            <button type="button" className={kind === "read" ? "active" : ""} onClick={() => setKind("read")}>
              Read-only link
            </button>
            <button type="button" className={kind === "dropbox" ? "active" : ""} onClick={() => setKind("dropbox")}>
              Upload dropbox
            </button>
          </div>

          <div className="form-row-2">
            <label className="field">
              <span>Link label</span>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder={kind === "dropbox" ? "e.g. Contractor Invoices Dropbox" : "e.g. Q4 Proposal for Client"}
              />
            </label>

            {kind === "read" ? (
              <label className="field">
                <span>Specific file (optional — leave blank for folder)</span>
                <select value={documentId} onChange={(e) => setDocumentId(e.target.value)}>
                  <option value="">Share a folder instead</option>
                  {files
                    .filter((f) => !f.deleted_at)
                    .map((f) => (
                      <option key={f.document_id} value={f.document_id}>
                        {f.path}
                      </option>
                    ))}
                </select>
              </label>
            ) : (
              <label className="field">
                <span>Target folder for uploads</span>
                <input
                  type="text"
                  value={folderPrefix}
                  onChange={(e) => setFolderPrefix(e.target.value)}
                  placeholder="e.g. incoming/contractors (blank = root)"
                />
              </label>
            )}
          </div>

          {kind === "read" && !documentId && (
            <label className="field">
              <span>Folder path (leave blank for entire drive)</span>
              <input
                type="text"
                value={folderPrefix}
                onChange={(e) => setFolderPrefix(e.target.value)}
                placeholder="e.g. shared/client-pack"
              />
            </label>
          )}

          <div className="field">
            <span>Link expires after</span>
            <div className="chip-group">
              {TTL_PRESETS.map((p) => (
                <button
                  key={p.seconds}
                  type="button"
                  className={`chip ${ttlSeconds === p.seconds ? "active" : ""}`}
                  onClick={() => setTtlSeconds(p.seconds)}
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>

          <div className="form-row-2">
            <label className="field">
              <span>Password (optional)</span>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="Require a passcode to open"
              />
            </label>
            <label className="field">
              <span>Ask for an email domain (optional)</span>
              <small className="muted">OpenDrive checks the text only. It can’t verify who owns the email. Use a password for private links.</small>
              <input
                type="text"
                value={emailDomain}
                onChange={(e) => setEmailDomain(e.target.value)}
                placeholder="e.g. clientcorp.com"
              />
            </label>
          </div>

          <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
            <label className="field" style={{ maxWidth: 200 }}>
              <span>Max uses (optional)</span>
              <input
                type="number"
                min={1}
                value={maxUses}
                onChange={(e) => setMaxUses(e.target.value)}
                placeholder="Unlimited"
              />
            </label>
            <button type="submit" className="btn btn-primary btn-sm" disabled={creating}>
              <IconPlus size={14} />
              <span>{creating ? "Creating link..." : kind === "dropbox" ? "Create Upload Dropbox" : "Create Read Link"}</span>
            </button>
          </div>
        </form>
      </div>

      <div className="surface-card">
        <div className="card-head">
          <h3>Active Links ({activeShares.length})</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
            Refresh
          </button>
        </div>

        {loading ? (
          <p className="muted">Loading share links...</p>
        ) : activeShares.length === 0 ? (
          <p className="muted">No active share links on this drive.</p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {activeShares.map((s) => {
              const target = s.folder_prefix ? `/${s.folder_prefix}` : s.document_id ? `File ${s.document_id}` : "Entire drive";
              return (
                <div key={s.id} className="list-row" style={{ flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div className="row-title">
                      <strong>{s.label}</strong>
                      <span className={s.kind === "dropbox" ? "pill-accent" : "pill-soft"}>
                        {s.kind === "dropbox" ? "Dropbox" : "Read-only"}
                      </span>
                      {s.has_password && <span className="pill-soft">Password</span>}
                      {s.allowed_email_domain && <span className="pill-soft">@{s.allowed_email_domain}</span>}
                    </div>
                    <div className="row-sub">
                      <code>{s.token_prefix}...</code> · Target: <code>{target}</code> · Uses: {s.use_count}
                      {s.max_uses ? `/${s.max_uses}` : ""} · Expires {formatDateTime(s.expires_at)}
                    </div>
                  </div>
                  <div style={{ display: "flex", gap: "0.4rem" }}>
                    {s.url && <CopyButton text={s.url} label="Copy link" />}
                    <button
                      type="button"
                      className="btn btn-danger-soft btn-sm"
                      onClick={() => void handleRevoke(s)}
                    >
                      Revoke
                    </button>
                  </div>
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
// 3. WebhooksPanel
// ============================================================================

export interface WebhooksPanelProps {
  api: OpenDriveApi;
  driveId: string;
  driveName: string;
  onNotify?: NotifyFn;
}

const WEBHOOK_EVENTS = [
  { id: "file.created", label: "File created" },
  { id: "file.updated", label: "File updated" },
  { id: "file.deleted", label: "File deleted" },
  { id: "file.restored", label: "File restored" },
  { id: "approval.created", label: "Approval requested" },
  { id: "snapshot.created", label: "Snapshot created" },
];

export function WebhooksPanel({ api, driveId, driveName, onNotify }: WebhooksPanelProps) {
  const [hooks, setHooks] = useState<WebhookEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [pathGlob, setPathGlob] = useState("**/*");
  const [selectedEvents, setSelectedEvents] = useState<string[]>(["file.created", "file.updated"]);
  const [creating, setCreating] = useState(false);

  const [revealedSecret, setRevealedSecret] = useState<{ name: string; secret: string } | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listWebhooks(driveId);
      setHooks(res.webhooks || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load webhooks.");
    } finally {
      setLoading(false);
    }
  }, [api, driveId]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleEvent = (ev: string) => {
    setSelectedEvents((prev) => (prev.includes(ev) ? prev.filter((x) => x !== ev) : [...prev, ev]));
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !url.trim() || selectedEvents.length === 0) return;
    setCreating(true);
    setError(null);
    try {
      const res = await api.createWebhook(driveId, {
        name: name.trim(),
        url: url.trim(),
        path_glob: pathGlob.trim() || "**/*",
        events: selectedEvents,
      });
      const secret = res.secret || res.webhook.secret;
      if (secret) {
        setRevealedSecret({ name: res.webhook.name, secret });
      }
      setName("");
      setUrl("");
      setPathGlob("**/*");
      onNotify?.("Webhook created.", "success");
      await load();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not create webhook.";
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setCreating(false);
    }
  };

  const handleTest = async (hook: WebhookEntry) => {
    setTestingId(hook.id);
    try {
      const res = await api.testWebhook(driveId, hook.id);
      if (res.ok) {
        onNotify?.(`Test event delivered to "${hook.name}" (HTTP ${res.status ?? 200}).`, "success");
      } else {
        onNotify?.(`Webhook test failed: ${res.error || `HTTP ${res.status}`}`, "warn");
      }
      await load();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Test failed.", "error");
    } finally {
      setTestingId(null);
    }
  };

  const handleToggleEnabled = async (hook: WebhookEntry) => {
    try {
      await api.updateWebhook(driveId, hook.id, { enabled: !hook.enabled });
      setHooks((prev) => prev.map((h) => (h.id === hook.id ? { ...h, enabled: !h.enabled } : h)));
      onNotify?.(`${hook.name} ${hook.enabled ? "paused" : "enabled"}.`, "info");
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Update failed.", "error");
    }
  };

  const handleDelete = async (hook: WebhookEntry) => {
    try {
      await api.deleteWebhook(driveId, hook.id);
      setHooks((prev) => prev.filter((h) => h.id !== hook.id));
      onNotify?.(`Deleted webhook "${hook.name}".`, "info");
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Delete failed.", "error");
    }
  };

  return (
    <div className="settings-stack">
      {revealedSecret && (
        <div className="secret-banner">
          <div style={{ flex: 1, minWidth: 0 }}>
            <strong>Signing secret for "{revealedSecret.name}"</strong>
            <p className="muted" style={{ fontSize: 12.5 }}>
              Copy this <code>whsec_</code> secret now — we only display it once. Verify incoming requests using the{" "}
              <code>X-OpenDrive-Signature: sha256=...</code> HMAC header.
            </p>
            <code className="secret-code">{revealedSecret.secret}</code>
          </div>
          <div className="secret-actions">
            <CopyButton text={revealedSecret.secret} label="Copy secret" variant="primary" />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setRevealedSecret(null)}>
              Done
            </button>
          </div>
        </div>
      )}

      <div className="surface-card">
        <div className="card-head">
          <div>
            <h3>Signed Folder Webhooks — {driveName}</h3>
            <p className="muted" style={{ fontSize: 13 }}>
              Trigger Slack bots, CI pipelines, or AI workflows whenever matching files change. Every payload is signed
              with HMAC-SHA256.
            </p>
          </div>
        </div>

        {error && <div className="alert alert-error">{error}</div>}

        <form className="stack-form" onSubmit={handleCreate}>
          <div className="form-row-2">
            <label className="field">
              <span>Webhook name</span>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Notify Slack on Docs edits"
              />
            </label>
            <label className="field">
              <span>Folder / file glob</span>
              <input
                type="text"
                value={pathGlob}
                onChange={(e) => setPathGlob(e.target.value)}
                placeholder="e.g. docs/**/*.md or **/*"
              />
            </label>
          </div>

          <label className="field">
            <span>Destination HTTPS URL</span>
            <input
              type="url"
              required
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://hooks.example.com/opendrive"
            />
          </label>

          <div className="field">
            <span>Events to subscribe</span>
            <div style={{ display: "flex", flexWrap: "wrap", gap: "0.65rem", paddingTop: "0.2rem" }}>
              {WEBHOOK_EVENTS.map((ev) => (
                <label key={ev.id} className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={selectedEvents.includes(ev.id)}
                    onChange={() => toggleEvent(ev.id)}
                  />
                  <span>{ev.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div>
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={creating || !name.trim() || !url.trim() || selectedEvents.length === 0}
            >
              <IconPlus size={14} />
              <span>{creating ? "Creating..." : "Create webhook"}</span>
            </button>
          </div>
        </form>
      </div>

      <div className="surface-card">
        <div className="card-head">
          <h3>Configured Webhooks ({hooks.length})</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void load()}>
            Refresh
          </button>
        </div>

        {loading ? (
          <p className="muted">Loading webhooks...</p>
        ) : hooks.length === 0 ? (
          <p className="muted">No webhooks configured for this drive yet.</p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {hooks.map((hook) => (
              <div key={hook.id} className="list-row" style={{ flexWrap: "wrap" }}>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div className="row-title">
                    <strong>{hook.name}</strong>
                    <span className={hook.enabled ? "pill-ok" : "pill-muted"}>
                      {hook.enabled ? "Enabled" : "Paused"}
                    </span>
                    {hook.last_status !== null && (
                      <span className={hook.last_status >= 200 && hook.last_status < 300 ? "pill-ok" : "pill-warn"}>
                        HTTP {hook.last_status}
                      </span>
                    )}
                    {hook.last_error && hook.last_status === null && (
                      <span className="pill-warn">{hook.last_error}</span>
                    )}
                  </div>
                  <div className="row-sub">
                    <code>{hook.url}</code> · Glob: <code>{hook.path_glob || "**/*"}</code> · Events:{" "}
                    {hook.events.join(", ")}
                    {hook.last_fired_at ? ` · Last fired ${formatDateTime(hook.last_fired_at)}` : ""}
                  </div>
                </div>

                <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={testingId === hook.id}
                    onClick={() => void handleTest(hook)}
                  >
                    {testingId === hook.id ? "Testing..." : "Test"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    onClick={() => void handleToggleEnabled(hook)}
                  >
                    {hook.enabled ? "Pause" : "Enable"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-sm"
                    onClick={() => void handleDelete(hook)}
                    title="Delete webhook"
                  >
                    <IconTrash size={14} />
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

// ============================================================================
// 4. ReviewsAndApprovalsPanel
// ============================================================================

export interface ReviewsAndApprovalsPanelProps {
  api: OpenDriveApi;
  driveId: string;
  driveName: string;
  onApproved?: () => void | Promise<void>;
  onReverted?: () => void | Promise<void>;
  onNotify?: NotifyFn;
}

export function ReviewsAndApprovalsPanel({
  api,
  driveId,
  driveName,
  onApproved,
  onReverted,
  onNotify,
}: ReviewsAndApprovalsPanelProps) {
  const [approvals, setApprovals] = useState<PendingApprovalEntry[]>([]);
  const [approvalFilter, setApprovalFilter] = useState<"pending" | "approved" | "rejected">("pending");
  const [loadingApprovals, setLoadingApprovals] = useState(true);
  const [expandedApprovalId, setExpandedApprovalId] = useState<string | null>(null);
  const [actingApprovalId, setActingApprovalId] = useState<string | null>(null);

  const [events, setEvents] = useState<DriveEvent[]>([]);
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [agentOnly, setAgentOnly] = useState(true);
  const [openDiffSeq, setOpenDiffSeq] = useState<number | null>(null);
  const [diffCache, setDiffCache] = useState<Record<number, { loading: boolean; data?: FileDiffResult; error?: string }>>({});
  const [revertingSeq, setRevertingSeq] = useState<number | null>(null);

  const loadApprovals = useCallback(async () => {
    setLoadingApprovals(true);
    try {
      const res = await api.listApprovals(approvalFilter, driveId);
      setApprovals(res.approvals || []);
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Could not load approvals.", "error");
    } finally {
      setLoadingApprovals(false);
    }
  }, [api, approvalFilter, driveId, onNotify]);

  const loadEvents = useCallback(async () => {
    setLoadingEvents(true);
    try {
      const res = await api.listEvents(driveId, 0);
      const sorted = [...(res.events || [])].sort((a, b) => b.seq - a.seq);
      setEvents(sorted);
    } catch {
      setEvents([]);
    } finally {
      setLoadingEvents(false);
    }
  }, [api, driveId]);

  useEffect(() => {
    void loadApprovals();
  }, [loadApprovals]);

  useEffect(() => {
    void loadEvents();
  }, [loadEvents]);

  const handleDecision = async (item: PendingApprovalEntry, decision: "approve" | "reject") => {
    setActingApprovalId(item.id);
    try {
      if (decision === "approve") {
        await api.approveChange(item.id);
        onNotify?.(`Approved change to ${item.path}.`, "success");
        await onApproved?.();
      } else {
        await api.rejectChange(item.id);
        onNotify?.(`Rejected change to ${item.path}.`, "info");
      }
      await loadApprovals();
      await loadEvents();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : `Could not ${decision} change.`, "error");
    } finally {
      setActingApprovalId(null);
    }
  };

  const handleToggleEventDiff = async (ev: DriveEvent) => {
    if (openDiffSeq === ev.seq) {
      setOpenDiffSeq(null);
      return;
    }
    setOpenDiffSeq(ev.seq);
    if (diffCache[ev.seq]?.data) return;

    setDiffCache((prev) => ({ ...prev, [ev.seq]: { loading: true } }));
    try {
      const fromRev = Math.max(1, ev.revision - 1);
      const diff = await api.getFileDiff(driveId, ev.document_id, fromRev, ev.revision);
      setDiffCache((prev) => ({ ...prev, [ev.seq]: { loading: false, data: diff } }));
    } catch (err) {
      setDiffCache((prev) => ({
        ...prev,
        [ev.seq]: {
          loading: false,
          error: err instanceof Error ? err.message : "Could not load diff for this revision.",
        },
      }));
    }
  };

  const handleRevertEvent = async (ev: DriveEvent) => {
    const targetRev = Math.max(1, ev.revision - 1);
    setRevertingSeq(ev.seq);
    try {
      await api.revertFile(driveId, ev.document_id, targetRev, `Reverted edit by ${ev.actor} (v${ev.revision})`);
      onNotify?.(`Reverted ${ev.path} back to v${targetRev}.`, "success");
      await onReverted?.();
      await loadEvents();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Revert failed.", "error");
    } finally {
      setRevertingSeq(null);
    }
  };

  const fileChangeEvents = events.filter((ev) => {
    const isFileEdit =
      ev.type === "file.created" ||
      ev.type === "file.updated" ||
      ev.type === "file.merged" ||
      ev.type === "file.deleted";
    if (!isFileEdit) return false;
    return agentOnly ? isAgentActor(ev.actor) : true;
  });

  return (
    <div className="settings-stack">
      {/* Section A: Pending Approval Gates */}
      <div className="surface-card">
        <div className="card-head" style={{ flexWrap: "wrap" }}>
          <div>
            <div className="card-title-row">
              <IconShield size={16} className="accent-icon" />
              <h3>Approval Gates — {driveName}</h3>
            </div>
            <p className="muted" style={{ fontSize: 13 }}>
              Review proposed writes or bulk deletes from AI agents before they touch protected folders.
            </p>
          </div>
          <div className="segmented-mini">
            {(["pending", "approved", "rejected"] as const).map((s) => (
              <button
                key={s}
                type="button"
                className={approvalFilter === s ? "active" : ""}
                onClick={() => setApprovalFilter(s)}
              >
                {s[0].toUpperCase() + s.slice(1)}
              </button>
            ))}
          </div>
        </div>

        {loadingApprovals ? (
          <p className="muted">Loading approvals...</p>
        ) : approvals.length === 0 ? (
          <p className="muted">
            {approvalFilter === "pending"
              ? "All clear — no pending changes waiting for your approval."
              : `No ${approvalFilter} requests found.`}
          </p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {approvals.map((item) => {
              const isExpanded = expandedApprovalId === item.id;
              const isBusy = actingApprovalId === item.id;
              const hasDiffTexts = item.current_text !== undefined || item.proposed_text !== undefined;

              return (
                <div
                  key={item.id}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg)",
                    padding: "0.8rem 0.9rem",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.75rem",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="row-title">
                        <code>{item.path}</code>
                        <span className="pill-warn">{item.action.replace("_", " ")}</span>
                        <span className="pill-soft">{item.actor}</span>
                      </div>
                      <div className="row-sub">
                        {item.summary || "Proposed change"} · {formatDateTime(item.created_at)}
                        {item.base_revision !== null ? ` · Base v${item.base_revision}` : ""}
                      </div>
                    </div>

                    <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
                      {hasDiffTexts && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => setExpandedApprovalId(isExpanded ? null : item.id)}
                        >
                          {isExpanded ? "Hide diff" : "View diff"}
                        </button>
                      )}
                      {item.status === "pending" && (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isBusy}
                            onClick={() => void handleDecision(item, "approve")}
                          >
                            <IconCheck size={14} />
                            <span>{isBusy ? "Working..." : "Approve"}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-soft btn-sm"
                            disabled={isBusy}
                            onClick={() => void handleDecision(item, "reject")}
                          >
                            Reject
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {isExpanded && hasDiffTexts && (
                    <DiffViewer
                      before={item.current_text ?? ""}
                      after={item.proposed_text ?? ""}
                      beforeLabel={item.base_revision !== null ? `Current (v${item.base_revision})` : "Current"}
                      afterLabel={`Proposed by ${item.actor}`}
                      filePath={item.path}
                      maxHeight={360}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Section B: Review Agent Changes Timeline */}
      <div className="surface-card">
        <div className="card-head" style={{ flexWrap: "wrap" }}>
          <div>
            <div className="card-title-row">
              <IconActivity size={16} className="accent-icon" />
              <h3>Review Agent Changes</h3>
            </div>
            <p className="muted" style={{ fontSize: 13 }}>
              Inspect recent edits line-by-line and roll back any mistake in one click.
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
            <div className="segmented-mini">
              <button type="button" className={agentOnly ? "active" : ""} onClick={() => setAgentOnly(true)}>
                AI agents only
              </button>
              <button type="button" className={!agentOnly ? "active" : ""} onClick={() => setAgentOnly(false)}>
                All edits
              </button>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadEvents()}>
              Refresh
            </button>
          </div>
        </div>

        {loadingEvents ? (
          <p className="muted">Loading change timeline...</p>
        ) : fileChangeEvents.length === 0 ? (
          <p className="muted">
            {agentOnly
              ? "No recent AI agent edits on this drive yet. Switch to \"All edits\" to see human changes."
              : "No recent file edits recorded yet."}
          </p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {fileChangeEvents.slice(0, 40).map((ev) => {
              const isOpen = openDiffSeq === ev.seq;
              const diffState = diffCache[ev.seq];
              const canCompare = ev.revision > 1 && ev.type !== "file.deleted";

              return (
                <div
                  key={ev.seq}
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-sm)",
                    background: "var(--bg)",
                    padding: "0.75rem 0.9rem",
                    display: "flex",
                    flexDirection: "column",
                    gap: "0.7rem",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="row-title">
                        <code>{ev.path}</code>
                        <span className={isAgentActor(ev.actor) ? "pill-accent" : "pill-soft"}>{ev.actor}</span>
                        <span className="version-pill">v{ev.revision}</span>
                        <span className="pill-soft">{ev.type.replace("file.", "")}</span>
                      </div>
                      <div className="row-sub">{formatDateTime(ev.timestamp)}</div>
                    </div>

                    <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap" }}>
                      {canCompare && (
                        <>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => void handleToggleEventDiff(ev)}
                          >
                            {isOpen ? "Hide diff" : "View diff"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            disabled={revertingSeq === ev.seq}
                            onClick={() => void handleRevertEvent(ev)}
                          >
                            <IconHistory size={14} />
                            <span>{revertingSeq === ev.seq ? "Reverting..." : `Revert to v${ev.revision - 1}`}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {isOpen && (
                    <div>
                      {diffState?.loading && <p className="muted">Loading diff...</p>}
                      {diffState?.error && <div className="alert alert-error">{diffState.error}</div>}
                      {diffState?.data && (
                        <DiffViewer
                          before={diffState.data.from_text}
                          after={diffState.data.to_text}
                          beforeLabel={`v${diffState.data.from_revision}`}
                          afterLabel={`v${diffState.data.to_revision} (${ev.actor})`}
                          filePath={ev.path}
                          maxHeight={360}
                          onRevert={() => handleRevertEvent(ev)}
                          revertLabel={`Revert to v${ev.revision - 1}`}
                          reverting={revertingSeq === ev.seq}
                        />
                      )}
                    </div>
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
// 5. AuditLogPanel
// ============================================================================

export interface AuditLogPanelProps {
  api: OpenDriveApi;
  drives?: Drive[];
  defaultDriveId?: string;
  onNotify?: NotifyFn;
}

export function AuditLogPanel({
  api,
  drives = [],
  defaultDriveId = "",
  onNotify,
}: AuditLogPanelProps) {
  const [events, setEvents] = useState<AuditEventEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [actorFilter, setActorFilter] = useState("");
  const [actionFilter, setActionFilter] = useState("");
  const [driveFilter, setDriveFilter] = useState(defaultDriveId);
  const [exporting, setExporting] = useState<"csv" | "json" | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listAuditLogs({
        actor: actorFilter.trim() || undefined,
        action: actionFilter.trim() || undefined,
        drive_id: driveFilter || undefined,
        limit: 150,
      });
      setEvents(res.events || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load audit logs.");
    } finally {
      setLoading(false);
    }
  }, [api, actorFilter, actionFilter, driveFilter]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleExport = async (format: "csv" | "json") => {
    setExporting(format);
    try {
      await api.downloadAuditLogs(format, {
        actor: actorFilter.trim() || undefined,
        action: actionFilter.trim() || undefined,
        drive_id: driveFilter || undefined,
      });
      onNotify?.(`Exported audit log as ${format.toUpperCase()}.`, "success");
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : `Failed to export ${format.toUpperCase()}.`, "error");
    } finally {
      setExporting(null);
    }
  };

  return (
    <div className="surface-card">
      <div className="card-head" style={{ flexWrap: "wrap" }}>
        <div>
          <div className="card-title-row">
            <IconClock size={16} className="accent-icon" />
            <h3>Compliance Audit Log</h3>
          </div>
          <p className="muted" style={{ fontSize: 13 }}>
            Immutable record of file writes, key rotations, shares, approvals, and Zero Trust sign-ins.
          </p>
        </div>

        <div style={{ display: "flex", gap: "0.45rem", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={exporting !== null}
            onClick={() => void handleExport("csv")}
          >
            <IconDownload size={14} />
            <span>{exporting === "csv" ? "Exporting..." : "Export CSV"}</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={exporting !== null}
            onClick={() => void handleExport("json")}
          >
            <IconDownload size={14} />
            <span>{exporting === "json" ? "Exporting..." : "Export JSON"}</span>
          </button>
        </div>
      </div>

      {/* Filters */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: "0.6rem" }}>
        <input
          type="text"
          value={actorFilter}
          onChange={(e) => setActorFilter(e.target.value)}
          placeholder="Filter by actor (e.g. sandbox:)"
        />
        <input
          type="text"
          value={actionFilter}
          onChange={(e) => setActionFilter(e.target.value)}
          placeholder="Filter by action (e.g. file.write)"
        />
        {drives.length > 0 && (
          <select value={driveFilter} onChange={(e) => setDriveFilter(e.target.value)}>
            <option value="">All drives</option>
            {drives.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
        )}
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void load()}>
          Apply &amp; Refresh
        </button>
      </div>

      {error && <div className="alert alert-error">{error}</div>}

      {loading ? (
        <p className="muted">Loading audit events...</p>
      ) : events.length === 0 ? (
        <p className="muted">No audit events match your current filters.</p>
      ) : (
        <div
          style={{
            overflowX: "auto",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-sm)",
          }}
        >
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12.8 }}>
            <thead>
              <tr style={{ background: "var(--surface-subtle)", textAlign: "left" }}>
                <th style={{ padding: "0.5rem 0.7rem", borderBottom: "1px solid var(--border)" }}>Time</th>
                <th style={{ padding: "0.5rem 0.7rem", borderBottom: "1px solid var(--border)" }}>Actor</th>
                <th style={{ padding: "0.5rem 0.7rem", borderBottom: "1px solid var(--border)" }}>Action</th>
                <th style={{ padding: "0.5rem 0.7rem", borderBottom: "1px solid var(--border)" }}>Resource</th>
                <th style={{ padding: "0.5rem 0.7rem", borderBottom: "1px solid var(--border)" }}>Details</th>
              </tr>
            </thead>
            <tbody>
              {events.map((ev) => {
                let detailsSummary = ev.details_json || "";
                try {
                  const parsed = JSON.parse(ev.details_json) as Record<string, unknown>;
                  detailsSummary = Object.entries(parsed)
                    .filter(([, v]) => v !== null && v !== undefined && v !== "")
                    .map(([k, v]) => `${k}=${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
                    .join(" · ");
                } catch {
                  // leave raw
                }
                return (
                  <tr key={ev.id} style={{ borderBottom: "1px solid var(--border)" }}>
                    <td style={{ padding: "0.48rem 0.7rem", whiteSpace: "nowrap", color: "var(--muted)" }}>
                      {formatDateTime(ev.created_at)}
                    </td>
                    <td style={{ padding: "0.48rem 0.7rem", whiteSpace: "nowrap" }}>
                      <span className={isAgentActor(ev.actor) ? "pill-accent" : "pill-soft"}>{ev.actor}</span>
                    </td>
                    <td style={{ padding: "0.48rem 0.7rem", whiteSpace: "nowrap" }}>
                      <code>{ev.action}</code>
                    </td>
                    <td style={{ padding: "0.48rem 0.7rem", maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {ev.resource_id ? <code>{ev.resource_id}</code> : <span className="muted">—</span>}
                    </td>
                    <td
                      style={{
                        padding: "0.48rem 0.7rem",
                        maxWidth: 320,
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                        color: "var(--text-secondary)",
                      }}
                      title={detailsSummary}
                    >
                      {detailsSummary || "—"}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// 6. PoliciesAndAclsPanel
// ============================================================================

export interface PoliciesAndAclsPanelProps {
  api: OpenDriveApi;
  driveId: string;
  driveName: string;
  isAdmin?: boolean;
  onNotify?: NotifyFn;
}

const BYTES_PER_GB = 1024 * 1024 * 1024;

export function PoliciesAndAclsPanel({
  api,
  driveId,
  driveName,
  isAdmin = true,
  onNotify,
}: PoliciesAndAclsPanelProps) {
  const [policy, setPolicy] = useState<DrivePolicyConfig>({
    drive_id: driveId,
    max_revisions: 50,
    retention_days: 90,
    storage_quota_bytes: 0,
    secrets_scan_mode: "warn",
  });
  const [quotaGb, setQuotaGb] = useState("0");
  const [savingPolicy, setSavingPolicy] = useState(false);

  const [approvalPolicies, setApprovalPolicies] = useState<ApprovalPolicyEntry[]>([]);
  const [gateFolder, setGateFolder] = useState("policies/");
  const [gateAppliesTo, setGateAppliesTo] = useState<"sandbox" | "non_admin" | "all">("sandbox");
  const [gateWrite, setGateWrite] = useState(true);
  const [gateBulkDelete, setGateBulkDelete] = useState(true);
  const [creatingGate, setCreatingGate] = useState(false);

  const [acls, setAcls] = useState<FolderAclEntry[]>([]);
  const [aclFolder, setAclFolder] = useState("");
  const [aclSubjectType, setAclSubjectType] = useState<"email" | "actor" | "role">("email");
  const [aclSubjectValue, setAclSubjectValue] = useState("");
  const [aclPermission, setAclPermission] = useState<"deny" | "read" | "read_write" | "admin">("read");
  const [creatingAcl, setCreatingAcl] = useState(false);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [polRes, gateRes, aclRes] = await Promise.all([
        api.getDrivePolicy(driveId).catch(() => null),
        api.listApprovalPolicies(driveId).catch(() => ({ policies: [] })),
        api.listAcls(driveId).catch(() => ({ acls: [] })),
      ]);
      if (polRes?.policy) {
        setPolicy(polRes.policy);
        setQuotaGb(
          polRes.policy.storage_quota_bytes > 0
            ? String(Number((polRes.policy.storage_quota_bytes / BYTES_PER_GB).toFixed(2)))
            : "0"
        );
      }
      setApprovalPolicies(gateRes.policies || []);
      setAcls(aclRes.acls || []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load governance policies.");
    } finally {
      setLoading(false);
    }
  }, [api, driveId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleSavePolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPolicy(true);
    setError(null);
    try {
      const parsedGb = Math.max(0, Number(quotaGb) || 0);
      const res = await api.updateDrivePolicy(driveId, {
        max_revisions: Math.max(1, Number(policy.max_revisions) || 50),
        retention_days: Math.max(1, Number(policy.retention_days) || 90),
        storage_quota_bytes: Math.round(parsedGb * BYTES_PER_GB),
        secrets_scan_mode: policy.secrets_scan_mode,
      });
      if (res.policy) setPolicy(res.policy);
      onNotify?.(`Saved policies for ${driveName}.`, "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not save drive policy.";
      setError(msg);
      onNotify?.(msg, "error");
    } finally {
      setSavingPolicy(false);
    }
  };

  const handleCreateGate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingGate(true);
    try {
      await api.createApprovalPolicy(driveId, {
        folder_prefix: gateFolder.trim().replace(/^\/+|\/+$/g, ""),
        require_on_write: gateWrite,
        require_on_bulk_delete: gateBulkDelete,
        applies_to: gateAppliesTo,
        enabled: true,
      });
      setGateFolder("");
      onNotify?.("Approval gate rule added.", "success");
      await loadAll();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Failed to add approval gate.", "error");
    } finally {
      setCreatingGate(false);
    }
  };

  const handleDeleteGate = async (id: string) => {
    try {
      await api.deleteApprovalPolicy(driveId, id);
      setApprovalPolicies((prev) => prev.filter((p) => p.id !== id));
      onNotify?.("Approval gate rule removed.", "info");
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Failed to remove rule.", "error");
    }
  };

  const handleCreateAcl = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!aclSubjectValue.trim()) return;
    setCreatingAcl(true);
    try {
      await api.createAcl(driveId, {
        folder_prefix: aclFolder.trim().replace(/^\/+|\/+$/g, ""),
        subject_type: aclSubjectType,
        subject_value: aclSubjectValue.trim(),
        permission: aclPermission,
      });
      setAclFolder("");
      setAclSubjectValue("");
      onNotify?.("Folder ACL added.", "success");
      await loadAll();
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Failed to add folder ACL.", "error");
    } finally {
      setCreatingAcl(false);
    }
  };

  const handleDeleteAcl = async (id: string) => {
    try {
      await api.deleteAcl(driveId, id);
      setAcls((prev) => prev.filter((a) => a.id !== id));
      onNotify?.("Folder ACL removed.", "info");
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : "Failed to remove ACL.", "error");
    }
  };

  if (loading) {
    return <p className="muted">Loading drive policies and folder ACLs...</p>;
  }

  return (
    <div className="settings-stack">
      {error && <div className="alert alert-error">{error}</div>}

      {/* Card 1: Retention, Storage Quota & Secrets Guardrail */}
      <div className="surface-card">
        <div className="card-head">
          <div>
            <div className="card-title-row">
              <IconShield size={16} className="accent-icon" />
              <h3>Retention, Quota &amp; Secrets Guardrail — {driveName}</h3>
            </div>
            <p className="muted" style={{ fontSize: 13 }}>
              Control version history limits, storage budgets, and automatic scanning for leaked API keys or PII.
            </p>
          </div>
        </div>

        <form className="stack-form" onSubmit={handleSavePolicy}>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "0.75rem" }}>
            <label className="field">
              <span>Max revisions per file</span>
              <input
                type="number"
                min={1}
                max={1000}
                disabled={!isAdmin}
                value={policy.max_revisions}
                onChange={(e) => setPolicy((p) => ({ ...p, max_revisions: Number(e.target.value) }))}
              />
            </label>
            <label className="field">
              <span>Retention window (days)</span>
              <input
                type="number"
                min={1}
                max={3650}
                disabled={!isAdmin}
                value={policy.retention_days}
                onChange={(e) => setPolicy((p) => ({ ...p, retention_days: Number(e.target.value) }))}
              />
            </label>
            <label className="field">
              <span>Storage quota (GB, 0 = unlimited)</span>
              <input
                type="number"
                min={0}
                step="0.5"
                disabled={!isAdmin}
                value={quotaGb}
                onChange={(e) => setQuotaGb(e.target.value)}
              />
            </label>
          </div>

          <div className="field">
            <span>Secrets / PII Guardrail</span>
            <div className="segmented" style={{ maxWidth: 340 }}>
              {(
                [
                  { id: "off", label: "Off" },
                  { id: "warn", label: "Warn" },
                  { id: "block", label: "Block writes" },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={!isAdmin}
                  className={policy.secrets_scan_mode === opt.id ? "active" : ""}
                  onClick={() => setPolicy((p) => ({ ...p, secrets_scan_mode: opt.id }))}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <span className="helper-text">
              Detects AWS keys, GitHub/OpenAI tokens, private keys, and SSNs before they land in R2.
            </span>
          </div>

          {isAdmin && (
            <div>
              <button type="submit" className="btn btn-primary btn-sm" disabled={savingPolicy}>
                {savingPolicy ? "Saving..." : "Save drive policy"}
              </button>
            </div>
          )}
        </form>
      </div>

      {/* Card 2: Approval Gate Rules */}
      <div className="surface-card">
        <div className="card-head">
          <div>
            <h3>Approval Gate Rules</h3>
            <p className="muted" style={{ fontSize: 13 }}>
              Require human review before AI agents (or non-admins) write into sensitive folders like{" "}
              <code>policies/</code> or <code>finance/</code>.
            </p>
          </div>
        </div>

        {isAdmin && (
          <form className="stack-form" onSubmit={handleCreateGate}>
            <div className="form-row-2">
              <label className="field">
                <span>Protected folder prefix (blank = whole drive)</span>
                <input
                  type="text"
                  value={gateFolder}
                  onChange={(e) => setGateFolder(e.target.value)}
                  placeholder="e.g. policies/ or legal/"
                />
              </label>
              <label className="field">
                <span>Applies to</span>
                <select
                  value={gateAppliesTo}
                  onChange={(e) => setGateAppliesTo(e.target.value as "sandbox" | "non_admin" | "all")}
                >
                  <option value="sandbox">AI agents (sandbox passes)</option>
                  <option value="non_admin">Everyone except admins</option>
                  <option value="all">All actors (including admins)</option>
                </select>
              </label>
            </div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem", flexWrap: "wrap" }}>
              <div style={{ display: "flex", gap: "1rem", flexWrap: "wrap" }}>
                <label className="toggle-inline">
                  <input type="checkbox" checked={gateWrite} onChange={(e) => setGateWrite(e.target.checked)} />
                  <span>Require approval on file writes</span>
                </label>
                <label className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={gateBulkDelete}
                    onChange={(e) => setGateBulkDelete(e.target.checked)}
                  />
                  <span>Require approval on bulk deletes</span>
                </label>
              </div>
              <button type="submit" className="btn btn-secondary btn-sm" disabled={creatingGate}>
                <IconPlus size={14} />
                <span>{creatingGate ? "Adding..." : "Add gate rule"}</span>
              </button>
            </div>
          </form>
        )}

        {approvalPolicies.length === 0 ? (
          <p className="muted">No approval gate rules configured on this drive yet.</p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {approvalPolicies.map((rule) => (
              <div key={rule.id} className="list-row">
                <div>
                  <div className="row-title">
                    <code>/{rule.folder_prefix || "(entire drive)"}</code>
                    <span className="pill-accent">
                      {rule.applies_to === "sandbox"
                        ? "AI agents"
                        : rule.applies_to === "non_admin"
                          ? "Non-admins"
                          : "Everyone"}
                    </span>
                    {rule.require_on_write && <span className="pill-soft">Writes</span>}
                    {rule.require_on_bulk_delete && <span className="pill-soft">Bulk delete</span>}
                  </div>
                  <div className="row-sub">Added {formatDateTime(rule.created_at)}</div>
                </div>
                {isAdmin && (
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-sm"
                    onClick={() => void handleDeleteGate(rule.id)}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Card 3: Per-Folder ACLs */}
      <div className="surface-card">
        <div className="card-head">
          <div>
            <div className="card-title-row">
              <IconUsers size={16} className="accent-icon" />
              <h3>Per-Folder Access Control (ACLs)</h3>
            </div>
            <p className="muted" style={{ fontSize: 13 }}>
              Override permissions on specific subfolders — e.g. deny <code>hr/</code> for contractors or grant{" "}
              <code>read</code> only to a role.
            </p>
          </div>
        </div>

        {isAdmin && (
          <form className="stack-form" onSubmit={handleCreateAcl}>
            <div className="form-row-2">
              <label className="field">
                <span>Folder prefix</span>
                <input
                  type="text"
                  value={aclFolder}
                  onChange={(e) => setAclFolder(e.target.value)}
                  placeholder="e.g. hr/payroll"
                />
              </label>
              <label className="field">
                <span>Permission</span>
                <select
                  value={aclPermission}
                  onChange={(e) => setAclPermission(e.target.value as "deny" | "read" | "read_write" | "admin")}
                >
                  <option value="deny">Deny access</option>
                  <option value="read">Read only</option>
                  <option value="read_write">Read &amp; write</option>
                  <option value="admin">Folder admin</option>
                </select>
              </label>
            </div>
            <div className="form-row-2">
              <label className="field">
                <span>Match by</span>
                <select
                  value={aclSubjectType}
                  onChange={(e) => setAclSubjectType(e.target.value as "email" | "actor" | "role")}
                >
                  <option value="email">Email address</option>
                  <option value="actor">Actor / token name</option>
                  <option value="role">Workspace role</option>
                </select>
              </label>
              <label className="field">
                <span>Subject value</span>
                <input
                  type="text"
                  required
                  value={aclSubjectValue}
                  onChange={(e) => setAclSubjectValue(e.target.value)}
                  placeholder={
                    aclSubjectType === "email"
                      ? "alex@company.com"
                      : aclSubjectType === "role"
                        ? "read_write"
                        : "sandbox:claude-agent"
                  }
                />
              </label>
            </div>
            <div>
              <button
                type="submit"
                className="btn btn-secondary btn-sm"
                disabled={creatingAcl || !aclSubjectValue.trim()}
              >
                <IconPlus size={14} />
                <span>{creatingAcl ? "Adding ACL..." : "Add folder ACL"}</span>
              </button>
            </div>
          </form>
        )}

        {acls.length === 0 ? (
          <p className="muted">No folder-level ACL overrides yet. Workspace roles apply everywhere.</p>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {acls.map((acl) => (
              <div key={acl.id} className="list-row">
                <div>
                  <div className="row-title">
                    <code>/{acl.folder_prefix || "(root)"}</code>
                    <span className="pill-soft">
                      {acl.subject_type}: {acl.subject_value}
                    </span>
                    <span className={acl.permission === "deny" ? "pill-warn" : "pill-ok"}>{acl.permission}</span>
                  </div>
                  <div className="row-sub">
                    Created {formatDateTime(acl.created_at)} by <code>{acl.created_by}</code>
                  </div>
                </div>
                {isAdmin && (
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-sm"
                    onClick={() => void handleDeleteAcl(acl.id)}
                  >
                    Delete
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
