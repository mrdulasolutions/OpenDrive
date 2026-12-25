import React, { useState } from "react";
import type { ApiKeyEntry, Drive, SandboxTokenEntry } from "../api";
import { IconKey, IconShield } from "../icons";
import { CopyButton } from "./CopyButton";

interface AccessPanelProps {
  embedded?: boolean;
  drives: Drive[];
  activeDriveId: string;
  apiKeys: ApiKeyEntry[];
  sandboxTokens: SandboxTokenEntry[];
  isApiKeyUser: boolean;
  isAdmin: boolean;
  canEdit: boolean;
  currentTokenId: string;
  onCreateSandboxToken: (body: {
    drive_id: string;
    folder_prefix: string;
    name: string;
    access: "read" | "read_write";
    ttl_seconds: number;
  }) => Promise<{id: string; token: string} | null>;
  onRevokeSandboxToken: (id: string) => Promise<void>;
  onCreateKey: (name: string, role: "read" | "read_write" | "admin") => Promise<string | null>;
  onRevokeKey: (id: string) => Promise<void>;
  onRotateKey: (id: string) => Promise<{ secret: string; name: string; replacedSession: boolean } | null>;
  onLockdownDrive: (driveId: string) => Promise<number | null>;
  onLockdownWorkspace: () => Promise<{
    newAdminSecret: string;
    revokedKeys: number;
    revokedPasses: number;
    rotatedProxySecret: string | null;
  } | null>;
}

const TTL_OPTIONS = [
  { label: "5 min", seconds: 300 },
  { label: "30 min", seconds: 1800 },
  { label: "1 hour", seconds: 3600 },
  { label: "6 hours", seconds: 21600 },
  { label: "12 hours", seconds: 43200 },
  { label: "No time limit", seconds: 0 },
];

const ROLE_LABELS: Record<string, string> = {
  read: "Viewer",
  read_write: "Editor",
  admin: "Admin",
};

export function AccessPanel({
  embedded = false,
  drives,
  activeDriveId,
  apiKeys,
  sandboxTokens,
  isApiKeyUser,
  isAdmin,
  canEdit,
  currentTokenId,
  onCreateSandboxToken,
  onRevokeSandboxToken,
  onCreateKey,
  onRevokeKey,
  onRotateKey,
  onLockdownDrive,
  onLockdownWorkspace,
}: AccessPanelProps) {
  const [passName, setPassName] = useState("ai-sandbox");
  const [passDrive, setPassDrive] = useState(activeDriveId);
  const [passFolder, setPassFolder] = useState("");
  const [creating, setCreating] = useState(false);
  const [passAccess, setPassAccess] = useState<"read" | "read_write">("read");
  const [passTtl, setPassTtl] = useState(3600);

  const [keyName, setKeyName] = useState("");
  const [keyRole, setKeyRole] = useState<"read" | "read_write" | "admin">("read_write");
  const [freshSecret, setFreshSecret] = useState<{
    title: string;
    note?: string;
    value: string;
    passId?: string;
    extraLabel?: string;
    extraValue?: string;
  } | null>(null);

  const [lockdownDriveId, setLockdownDriveId] = useState(activeDriveId);
  const [confirmWorkspaceLockdown, setConfirmWorkspaceLockdown] = useState(false);
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [lockingDown, setLockingDown] = useState(false);

  if (!isApiKeyUser) {
    return (
      <div className={embedded ? "settings-stack" : "page-container"}>
        <div className="surface-card">
          <h3>You are signed in with a drive pass</h3>
          <p className="muted">
            For safety, drive passes cannot view, rotate, or create other keys. Sign in with an Admin workspace key to manage security.
          </p>
        </div>
      </div>
    );
  }

  const active = (t: SandboxTokenEntry) => !t.revoked_at && (t.expires_at === null || Date.parse(t.expires_at) > Date.now());
  const activePassesOnSelectedDrive = sandboxTokens.filter(
    (t) => active(t) && t.drive_id === (lockdownDriveId || activeDriveId)
  ).length;
  const activeKeyCount = apiKeys.filter((k) => !k.revoked_at).length;
  const activePassCount = sandboxTokens.filter(active).length;

  return (
    <div className={embedded ? "settings-stack" : "page-container"}>
      <div>
        <h1>Security &amp; keys</h1>
        <p className="page-subtitle">
          Rotate keys in one click, lock down a drive or your whole workspace if a key leaks, and manage access for AI tools.
        </p>
      </div>

      {freshSecret && (
        <div className="secret-banner">
          <div style={{ minWidth: 0, flex: 1 }}>
            <strong>{freshSecret.title}</strong>
            <p className="muted">
              {freshSecret.note || "Copy this now — we only show it once for your safety."}
            </p>
            <code className="secret-code">{freshSecret.value}</code>
            {freshSecret.extraValue && (
              <div style={{ marginTop: "0.5rem" }}>
                <div className="muted" style={{ fontSize: "12px" }}>{freshSecret.extraLabel}</div>
                <code className="secret-code">{freshSecret.extraValue}</code>
              </div>
            )}
          </div>
          <div className="secret-actions">
            <CopyButton text={freshSecret.value} variant="primary" label="Copy secret" />
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setFreshSecret(null)}>
              Done
            </button>
          </div>
        </div>
      )}

      {/* Quick Re-Secure & Emergency Lockdown */}
      {isAdmin && (
        <section className="surface-card danger-zone">
          <div className="card-title-row">
            <IconShield size={18} className="accent-icon" />
            <h3>Quick re-secure &amp; emergency lockdown</h3>
          </div>
          <p className="muted">
            Think a key leaked or an AI agent went off-track? Shut down access in one click — you will stay signed in with a fresh Admin key.
          </p>

          <div className="resecure-grid">
            <div className="resecure-box">
              <strong>Re-secure one drive</strong>
              <p className="muted" style={{ fontSize: "12.5px" }}>
                Turns off AI passes and Finder mounts on this drive, including pending connections.
              </p>
              <div className="resecure-controls">
                <select
                  value={lockdownDriveId || activeDriveId}
                  onChange={(e) => setLockdownDriveId(e.target.value)}
                >
                  {drives.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={lockingDown}
                  onClick={async () => {
                    setLockingDown(true);
                    try {
                      const driveId = lockdownDriveId || activeDriveId;
                      const result = await onLockdownDrive(driveId);
                      if (result !== null && sandboxTokens.some((p) => p.id === freshSecret?.passId && p.drive_id === driveId)) {
                        setFreshSecret(null);
                      }
                    } finally {
                      setLockingDown(false);
                    }
                  }}
                >
                  Revoke passes ({activePassesOnSelectedDrive})
                </button>
              </div>
            </div>

            <div className="resecure-box resecure-box-danger">
              <strong>Re-secure entire workspace</strong>
              <p className="muted" style={{ fontSize: "12.5px" }}>
                Revokes all {activeKeyCount} active keys and {activePassCount} AI passes, rotates any Tailscale proxy secret, and gives you 1 fresh Admin key.
              </p>
              {!confirmWorkspaceLockdown ? (
                <div>
                  <button
                    type="button"
                    className="btn btn-danger-soft btn-sm"
                    disabled={lockingDown}
                    onClick={() => setConfirmWorkspaceLockdown(true)}
                  >
                    Lock down &amp; rotate all
                  </button>
                </div>
              ) : (
                <div className="resecure-controls">
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => setConfirmWorkspaceLockdown(false)}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={lockingDown}
                    onClick={async () => {
                      setLockingDown(true);
                      try {
                        const res = await onLockdownWorkspace();
                        if (res) {
                          setFreshSecret({
                            title: `Workspace locked down (${res.revokedKeys} keys & ${res.revokedPasses} passes revoked)`,
                            note: "Your browser is already switched to this new Admin key. Copy it now for your CLI and Finder mounts.",
                            value: res.newAdminSecret,
                            extraLabel: res.rotatedProxySecret
                              ? "New Tailscale proxy secret (X-OpenDrive-Proxy-Secret):"
                              : undefined,
                            extraValue: res.rotatedProxySecret || undefined,
                          });
                        }
                      } finally {
                        setLockingDown(false);
                        setConfirmWorkspaceLockdown(false);
                      }
                    }}
                  >
                    Yes, lock down workspace
                  </button>
                </div>
              )}
            </div>
          </div>
        </section>
      )}

      <div className="two-col-grid">
        {/* Drive passes (sandbox tokens) */}
        <section className="surface-card">
          <div className="card-title-row">
            <IconShield size={18} className="accent-icon" />
            <h3>AI and sandbox passes</h3>
          </div>
          <p className="muted">
            Choose a drive or folder and set a time limit. You can turn off any pass below.
          </p>

          <div className="info-note">
            <IconShield size={15} />
            <span>
              AI rule files (<code>CLAUDE.md</code>, <code>AGENTS.md</code>, <code>.cursorrules</code>) stay locked as read-only for these passes.
            </span>
          </div>

          <form
            className="stack-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (creating) return;
              setCreating(true);
              const issued = await onCreateSandboxToken({
                drive_id: passDrive || activeDriveId,
                folder_prefix: passFolder.trim(),
                name: passName.trim() || "ai-sandbox",
                access: passAccess,
                ttl_seconds: passTtl,
              }).finally(() => setCreating(false));
              if (issued) {
                setPassTtl(3600);
                setFreshSecret({
                  title: `Pass "${passName}" created`,
                  passId: issued.id,
                  value: `export OPENDRIVE_API_KEY="${issued.token}"`,
                });
              }
            }}
          >
            <div className="form-row-2">
              <label className="field">
                <span>Pass label</span>
                <input
                  value={passName}
                  onChange={(e) => setPassName(e.target.value)}
                  placeholder="e.g. research-bot"
                />
              </label>
              <label className="field">
                <span>Drive</span>
                <select value={passDrive || activeDriveId} onChange={(e) => setPassDrive(e.target.value)}>
                  {drives.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <label className="field">
              <span>Limit to one folder (optional)</span>
              <input
                value={passFolder}
                onChange={(e) => setPassFolder(e.target.value)}
                placeholder="Leave blank for whole drive, or type e.g. experiments/run1"
              />
            </label>

            <div className="field">
              <span>What can it do?</span>
              <div className="segmented">
                <button
                  type="button"
                  className={passAccess === "read" ? "active" : ""}
                  onClick={() => setPassAccess("read")}
                >
                  View only
                </button>
                <button
                  type="button"
                  className={passAccess === "read_write" ? "active" : ""}
                  disabled={!canEdit}
                  onClick={() => setPassAccess("read_write")}
                >
                  View &amp; edit
                </button>
              </div>
            </div>

            <div className="field">
              <span>Access duration</span>
              <div className="chip-group">
                {TTL_OPTIONS.map((opt) => (
                  <button
                    key={opt.seconds}
                    type="button"
                    className={`chip ${passTtl === opt.seconds ? "active" : ""}`}
                    aria-pressed={passTtl === opt.seconds}
                    onClick={() => setPassTtl(opt.seconds)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <button type="submit" className="btn btn-primary btn-md" disabled={creating}>
              {passTtl === 0 ? "Create pass with no time limit" : "Create timed pass"}
            </button>
          </form>

          {sandboxTokens.length > 0 && (
            <div className="item-list">
              <div className="list-label">Active &amp; past passes</div>
              {sandboxTokens.map((t) => (
                <div key={t.id} className="list-row">
                  <div>
                    <div className="row-title">
                      <strong>{t.name}</strong>
                      <span className="pill-soft">{t.access === "read" ? "View only" : "View & edit"}</span>
                    </div>
                    <div className="row-sub">
                      {drives.find((d) => d.id === t.drive_id)?.name} · <code>{t.folder_prefix || "All folders"}</code> ·{" "}
                      {t.expires_at ? (Date.parse(t.expires_at) > Date.now() ? "Expires " : "Ended ") + new Date(t.expires_at).toLocaleString() : "No time limit"}
                    </div>
                    <div className="row-sub">
                      Created by {t.created_by} · {new Date(t.created_at).toLocaleString()} · <code>{t.id.slice(-8)}</code>
                    </div>
                  </div>
                  {!active(t) ? (
                    <span className="pill-muted">{t.revoked_at ? "Turned off" : "Expired"}</span>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-danger-soft btn-sm"
                      onClick={() => {
                        if (freshSecret?.passId === t.id) setFreshSecret(null);
                        void onRevokeSandboxToken(t.id);
                      }}
                    >
                      Turn off
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </section>

        {/* Workspace Keys with 1-Click Rotate */}
        <section className="surface-card">
          <div className="card-title-row">
            <IconKey size={18} className="accent-icon" />
            <h3>Workspace keys</h3>
          </div>
          <p className="muted">
            Long-term keys for your computer mount, teammates, and scripts. Click <strong>Rotate</strong> anytime to swap a key instantly.
          </p>

          <form
            className="stack-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!keyName.trim()) return;
              const secret = await onCreateKey(keyName.trim(), keyRole);
              if (secret) {
                setFreshSecret({
                  title: `Workspace key "${keyName.trim()}" created`,
                  value: secret,
                });
                setKeyName("");
              }
            }}
          >
            <label className="field">
              <span>Key name</span>
              <input
                value={keyName}
                onChange={(e) => setKeyName(e.target.value)}
                placeholder="e.g. My Laptop"
                disabled={!isAdmin}
                required
              />
            </label>

            <div className="field">
              <span>Permission level</span>
              <div className="segmented">
                {(["read", "read_write", "admin"] as const).map((r) => (
                  <button
                    key={r}
                    type="button"
                    disabled={!isAdmin}
                    className={keyRole === r ? "active" : ""}
                    onClick={() => setKeyRole(r)}
                  >
                    {ROLE_LABELS[r]}
                  </button>
                ))}
              </div>
            </div>

            <button type="submit" className="btn btn-primary btn-md" disabled={!isAdmin}>
              Create workspace key
            </button>
          </form>

          <div className="item-list">
            <div className="list-label">Your workspace keys</div>
            {apiKeys.map((k) => {
              const isCurrent = k.id === currentTokenId;
              return (
                <div key={k.id} className="list-row">
                  <div>
                    <div className="row-title">
                      <strong>{k.name}</strong>
                      <span className="pill-soft">{ROLE_LABELS[k.role] || k.role}</span>
                      {isCurrent && !k.revoked_at && <span className="pill-ok">This session</span>}
                    </div>
                    <div className="row-sub">
                      <code>{k.prefix}…</code>
                    </div>
                  </div>
                  {k.revoked_at ? (
                    <span className="pill-muted">Revoked</span>
                  ) : (
                    <div style={{ display: "flex", gap: "0.35rem" }}>
                      {isAdmin && (
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={rotatingId === k.id}
                          onClick={async () => {
                            setRotatingId(k.id);
                            try {
                              const res = await onRotateKey(k.id);
                              if (res) {
                                setFreshSecret({
                                  title: `Rotated key "${res.name}"`,
                                  note: res.replacedSession
                                    ? "The old key is dead and your browser is already using this new key. Copy it now for your CLI."
                                    : "The old key is dead immediately. Copy this new key now — shown once.",
                                  value: res.secret,
                                });
                              }
                            } finally {
                              setRotatingId(null);
                            }
                          }}
                        >
                          {rotatingId === k.id ? "Rotating…" : "Rotate"}
                        </button>
                      )}
                      {isAdmin && !isCurrent && (
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-sm"
                          onClick={() => onRevokeKey(k.id)}
                        >
                          Revoke
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
