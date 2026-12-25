import React, { useEffect, useRef, useState } from "react";
import type {
  ApiKeyEntry,
  BrandingConfig,
  Drive,
  NetworkAuthConfig,
  NetworkDetectResult,
  OpenDriveApi,
  OrgEntry,
  SandboxTokenEntry,
  UsageSummary,
  WorkspaceMember,
} from "../api";
import {
  BrandLogo,
  IconActivity,
  IconCheck,
  IconHardDrive,
  IconKey,
  IconMoon,
  IconPalette,
  IconSettings,
  IconShield,
  IconSparkles,
  IconSun,
  IconTrash,
  IconUpload,
  IconUsers,
} from "../icons";
import { AccessPanel } from "./AccessPanel";
import { LogoCloudflare, LogoTailscale } from "./BrandLogos";
import { CopyButton } from "./CopyButton";
import { AuditLogPanel, PoliciesAndAclsPanel, WebhooksPanel } from "./GovernancePanels";
import { StoragePanel } from "./StoragePanel";
import { Passkeys } from "./Passkeys";

export type SettingsTab =
  | "general"
  | "passkeys"
  | "storage"
  | "branding"
  | "team"
  | "access"
  | "policies"
  | "webhooks"
  | "audit"
  | "cloudflare"
  | "appearance";

interface SettingsPanelProps {
  api: OpenDriveApi;
  activeDrive: Drive | undefined;
  onNotify: (kind: "info" | "success" | "warn" | "error", text: string) => void;
  initialTab?: SettingsTab;
  workspaceName: string;
  orgName: string;
  actor: string;
  role: string;
  currentTokenId: string;
  drives: Drive[];
  activeDriveId: string;
  apiKeys: ApiKeyEntry[];
  sandboxTokens: SandboxTokenEntry[];
  branding: BrandingConfig;
  usage: UsageSummary | null;
  members: WorkspaceMember[];
  emailService: { binding_available: boolean; from_email: string } | null;
  orgs: OrgEntry[];
  networkAuth: NetworkAuthConfig | null;
  isApiKeyUser: boolean;
  theme: "light" | "dark";
  editorFontSize: "sm" | "md" | "lg";
  wsConnected: boolean;
  origin: string;
  onChangeTheme: (t: "light" | "dark") => void;
  onChangeEditorFontSize: (s: "sm" | "md" | "lg") => void;
  onDeleteDrive: (driveId: string) => Promise<void>;
  onSaveBranding: (body: {
    brand_name: string;
    tagline: string;
    accent_color: string;
  }) => Promise<void>;
  onUploadLogo: (file: File) => Promise<void>;
  onRemoveLogo: () => Promise<void>;
  onInviteMember: (body: {
    email: string;
    display_name: string;
    role: "read" | "read_write" | "admin";
    mint_personal_key: boolean;
    send_email: boolean;
    from_email: string;
  }) => Promise<{
    inviteUrl: string;
    emailSent: boolean;
    emailError: string | null;
    personalKey: string | null;
  } | null>;
  onUpdateMemberRole: (memberId: string, role: "read" | "read_write" | "admin") => Promise<void>;
  onRemoveMember: (memberId: string) => Promise<void>;
  onCreateOrg: (body: {
    org_name: string;
    workspace_name: string;
    drive_name: string;
  }) => Promise<string | null>;
  onSwitchWithKey: (secret: string) => void;
  onSaveNetworkAuth: (
    body: Partial<NetworkAuthConfig> & { tailscale_rotate_proxy_secret?: boolean }
  ) => Promise<string | null>;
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
  onDownloadRecoveryCard?: () => void;
  onSignOut: () => void;
}

const ACCENT_PRESETS = [
  { name: "Burnt Orange", hex: "#c84b11" },
  { name: "Gunmetal", hex: "#3f4756" },
  { name: "Copper", hex: "#b45309" },
  { name: "Pine", hex: "#0f766e" },
  { name: "Crimson", hex: "#be123c" },
  { name: "Cobalt", hex: "#2563eb" },
];

const ROLE_LABELS: Record<string, string> = {
  read: "Viewer",
  read_write: "Editor",
  admin: "Admin",
};

export function SettingsPanel(props: SettingsPanelProps) {
  const {
    initialTab = "general",
    workspaceName,
    orgName,
    actor,
    role,
    drives,
    activeDriveId,
    apiKeys,
    sandboxTokens,
    branding,
    members,
    orgs,
    networkAuth,
    isApiKeyUser,
    theme,
    editorFontSize,
    wsConnected,
    origin,
  } = props;

  const canManageLogin = isApiKeyUser && !props.currentTokenId.startsWith("sso_");
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const logoInputRef = useRef<HTMLInputElement | null>(null);

  // Branding local form state
  const [brandName, setBrandName] = useState(branding.brand_name);
  const [tagline, setTagline] = useState(branding.tagline);
  const [accentColor, setAccentColor] = useState(branding.accent_color);
  const [savingBrand, setSavingBrand] = useState(false);

  // Team & Org state (KISS default: 1-click invite link with zero email/DNS setup required!)
  const [inviteEmail, setInviteEmail] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [inviteRole, setInviteRole] = useState<"read" | "read_write" | "admin">("read_write");
  const [inviteSendEmail, setInviteSendEmail] = useState(false);
  const [inviteFromEmail, setInviteFromEmail] = useState(
    props.emailService?.from_email || ""
  );
  const [inviteMintKey, setInviteMintKey] = useState(false);
  const [detectResult, setDetectResult] = useState<NetworkDetectResult | null>(null);
  const [detectingNet, setDetectingNet] = useState(false);
  const [netChoice, setNetChoice] = useState<"keys" | "cloudflare" | "tailscale">(() =>
    networkAuth?.cf_access_enabled
      ? "cloudflare"
      : networkAuth?.tailscale_enabled
        ? "tailscale"
        : "keys"
  );
  const [mintedBanner, setMintedBanner] = useState<{
    title: string;
    note?: string;
    value: string;
    canSwitch?: boolean;
  } | null>(null);

  const [newOrgName, setNewOrgName] = useState("");
  const [newOrgWs, setNewOrgWs] = useState("Main Workspace");
  const [newOrgDrive, setNewOrgDrive] = useState("Shared Files");

  // Network / Zero Trust form state
  const [netForm, setNetForm] = useState<NetworkAuthConfig>(
    networkAuth || {
      cf_access_enabled: false,
      cf_access_team_domain: "",
      cf_access_aud: "",
      cf_access_default_role: "read",
      cf_access_auto_provision: false,
      tailscale_enabled: false,
      tailscale_mode: "oidc",
      tailscale_tailnet: "",
      tailscale_oidc_issuer: "",
      tailscale_oidc_aud: "",
      tailscale_has_proxy_secret: false,
      tailscale_default_role: "read",
      tailscale_auto_provision: false,
    }
  );
  const [savingNet, setSavingNet] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    setBrandName(branding.brand_name);
    setTagline(branding.tagline);
    setAccentColor(branding.accent_color);
  }, [branding]);

  useEffect(() => {
    if (networkAuth) setNetForm(networkAuth);
  }, [networkAuth]);

  useEffect(() => {
    if (props.emailService?.from_email) {
      setInviteFromEmail(props.emailService.from_email);
    }
  }, [props.emailService?.from_email]);

  const isAdmin = isApiKeyUser && role === "admin";
  const isLocal = origin.includes("127.0.0.1") || origin.includes("localhost");

  const cfServiceTokenSnippet = `export CF_ACCESS_CLIENT_ID="<your-client-id>"
export CF_ACCESS_CLIENT_SECRET="<your-client-secret>"
export OPENDRIVE_URL="${origin}"
export OPENDRIVE_API_KEY="<your-key-or-pass>"
opendrive file list`;

  const tailscaleServeSnippet = `# Run a local reverse proxy on your Tailnet forwarding to OpenDrive with the shared proxy secret
tailscale serve --bg https+insecure://127.0.0.1:8787`;

  return (
    <div className="settings-layout">
      <aside className="settings-subnav">
        <div className="settings-subnav-title">Settings</div>
        <button
          type="button"
          className={`subnav-item ${tab === "general" ? "active" : ""}`}
          onClick={() => setTab("general")}
        >
          <IconSettings size={15} />
          <span>General</span>
        </button>
        {canManageLogin && (
          <button type="button" className={`subnav-item ${tab === "passkeys" ? "active" : ""}`}
            onClick={() => setTab("passkeys")}>
            <IconKey size={15} /> <span>Passkeys</span>
          </button>
        )}
        <button
          type="button"
          className={`subnav-item ${tab === "storage" ? "active" : ""}`}
          onClick={() => setTab("storage")}
        >
          <IconHardDrive size={15} />
          <span>Storage &amp; limits</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "branding" ? "active" : ""}`}
          onClick={() => setTab("branding")}
        >
          <IconPalette size={15} />
          <span>Branding &amp; logo</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "team" ? "active" : ""}`}
          onClick={() => setTab("team")}
        >
          <IconUsers size={15} />
          <span>Team &amp; orgs</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "access" ? "active" : ""}`}
          onClick={() => setTab("access")}
        >
          <IconShield size={15} />
          <span>Security &amp; keys</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "policies" ? "active" : ""}`}
          onClick={() => setTab("policies")}
        >
          <IconKey size={15} />
          <span>Policies &amp; ACLs</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "webhooks" ? "active" : ""}`}
          onClick={() => setTab("webhooks")}
        >
          <IconSparkles size={15} />
          <span>Webhooks</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "audit" ? "active" : ""}`}
          onClick={() => setTab("audit")}
        >
          <IconActivity size={15} />
          <span>Audit log</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "cloudflare" ? "active" : ""}`}
          onClick={() => setTab("cloudflare")}
        >
          <LogoCloudflare size={15} />
          <span>Network &amp; Zero Trust</span>
        </button>
        <button
          type="button"
          className={`subnav-item ${tab === "appearance" ? "active" : ""}`}
          onClick={() => setTab("appearance")}
        >
          {theme === "light" ? <IconSun size={15} /> : <IconMoon size={15} />}
          <span>Appearance &amp; account</span>
        </button>
      </aside>

      <div className="settings-content">
        {mintedBanner && (
          <div className="secret-banner" style={{ marginBottom: "1.25rem" }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <strong>{mintedBanner.title}</strong>
              <p className="muted">{mintedBanner.note || "Copy this now — we only show it once."}</p>
              <code className="secret-code">{mintedBanner.value}</code>
            </div>
            <div className="secret-actions">
              <CopyButton text={mintedBanner.value} variant="primary" label="Copy" />
              {mintedBanner.canSwitch && (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => {
                    const key = mintedBanner.value;
                    setMintedBanner(null);
                    props.onSwitchWithKey(key);
                  }}
                >
                  Switch to org
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setMintedBanner(null)}
              >
                Done
              </button>
            </div>
          </div>
        )}

        {tab === "passkeys" && canManageLogin && (
          <Passkeys key={props.currentTokenId} api={props.api} downloadCard={props.onDownloadRecoveryCard} />
        )}

        {/* 1. GENERAL */}
        {tab === "general" && (
          <div className="settings-stack">
            <div>
              <h1>General</h1>
              <p className="page-subtitle">Your workspace details and shared drives.</p>
            </div>

            <div className="surface-card">
              <h3>Workspace info</h3>
              <div className="kv-grid">
                <div className="kv-row">
                  <span className="muted">Team</span>
                  <strong>{orgName}</strong>
                </div>
                <div className="kv-row">
                  <span className="muted">Workspace</span>
                  <strong>{workspaceName}</strong>
                </div>
                <div className="kv-row">
                  <span className="muted">Signed in as</span>
                  <span>
                    <code>{actor}</code> ({ROLE_LABELS[role] || role})
                    {canManageLogin && (
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTab("passkeys")}>
                        <IconKey size={14} /> {props.api.isPasskeySession ? "View passkeys" : "Set up a passkey"}
                      </button>
                    )}
                  </span>
                </div>
                <div className="kv-row">
                  <span className="muted">Deleted file safety</span>
                  <span>Kept in Recently Deleted for 1 hour</span>
                </div>
              </div>
            </div>

            <div className="surface-card danger-zone">
              <h3>Danger zone — Manage drives</h3>
              <p className="muted">
                Deleting a drive permanently removes all of its files and version history. Your default drive stays protected.
              </p>
              <div className="item-list" style={{ marginTop: 0 }}>
                {drives.map((d) => (
                  <div key={d.id} className="list-row">
                    <div>
                      <div className="row-title">
                        <strong>{d.name}</strong>
                        {d.is_default && <span className="pill-soft">Default drive</span>}
                      </div>
                      <div className="row-sub">
                        <code>{d.slug}</code>
                      </div>
                    </div>
                    {d.is_default ? (
                      <span className="pill-muted">Protected</span>
                    ) : confirmDeleteId === d.id ? (
                      <div style={{ display: "flex", gap: "0.4rem" }}>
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
                          onClick={async () => {
                            await props.onDeleteDrive(d.id);
                            setConfirmDeleteId(null);
                          }}
                        >
                          Yes, delete
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-danger-soft btn-sm"
                        disabled={!isAdmin}
                        onClick={() => setConfirmDeleteId(d.id)}
                      >
                        <IconTrash size={14} />
                        <span>Delete</span>
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* 1B. STORAGE, LIMITS & COSTS */}
        {tab === "storage" && <StoragePanel summary={props.usage} />}

        {/* 2. BRANDING & WHITE-LABEL */}
        {tab === "branding" && (
          <div className="settings-stack">
            <div>
              <h1>Branding &amp; white-label</h1>
              <p className="page-subtitle">
                Make this drive yours. Upload your own logo, change the app name, and pick your brand color.
              </p>
            </div>

            <div className="surface-card">
              <h3>Custom logo</h3>
              <p className="muted">
                Shown in the top-left sidebar and on the sign-in screen. Accepts PNG, JPG, WebP, or safe SVG up to 2 MB.
              </p>

              <input
                ref={logoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/svg+xml"
                style={{ display: "none" }}
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (file) await props.onUploadLogo(file);
                  e.target.value = "";
                }}
              />

              <div className="logo-upload-row">
                <div className="logo-preview-box">
                  <BrandLogo size={44} logoUrl={branding.logo_url} accentColor={accentColor} />
                  <div>
                    <strong>{brandName || "OpenDrive"}</strong>
                    <div className="muted" style={{ fontSize: "12.5px" }}>
                      {tagline || "Shared files for humans & AI"}
                    </div>
                  </div>
                </div>
                <div style={{ display: "flex", gap: "0.45rem" }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={!isAdmin}
                    onClick={() => logoInputRef.current?.click()}
                  >
                    <IconUpload size={14} />
                    <span>Upload logo</span>
                  </button>
                  {branding.has_logo && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={!isAdmin}
                      onClick={() => props.onRemoveLogo()}
                    >
                      Reset logo
                    </button>
                  )}
                </div>
              </div>
            </div>

            <div className="surface-card">
              <h3>Name &amp; brand color</h3>
              <form
                className="stack-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  setSavingBrand(true);
                  try {
                    await props.onSaveBranding({
                      brand_name: brandName,
                      tagline,
                      accent_color: accentColor,
                    });
                  } finally {
                    setSavingBrand(false);
                  }
                }}
              >
                <div className="form-row-2">
                  <label className="field">
                    <span>App name</span>
                    <input
                      value={brandName}
                      onChange={(e) => setBrandName(e.target.value)}
                      placeholder="OpenDrive"
                      disabled={!isAdmin}
                    />
                  </label>
                  <label className="field">
                    <span>Short tagline</span>
                    <input
                      value={tagline}
                      onChange={(e) => setTagline(e.target.value)}
                      placeholder="Shared files for humans & AI"
                      disabled={!isAdmin}
                    />
                  </label>
                </div>

                <div className="field">
                  <span>Accent color</span>
                  <div className="swatch-row">
                    {ACCENT_PRESETS.map((p) => (
                      <button
                        key={p.hex}
                        type="button"
                        disabled={!isAdmin}
                        className={`swatch-btn ${accentColor.toLowerCase() === p.hex ? "active" : ""}`}
                        onClick={() => setAccentColor(p.hex)}
                      >
                        <span className="swatch-dot" style={{ background: p.hex }} />
                        <span>{p.name}</span>
                      </button>
                    ))}
                    <label className="swatch-picker" title="Pick any custom hex color">
                      <input
                        type="color"
                        value={accentColor}
                        disabled={!isAdmin}
                        onChange={(e) => setAccentColor(e.target.value)}
                      />
                      <code>{accentColor}</code>
                    </label>
                  </div>
                </div>

                <div>
                  <button type="submit" className="btn btn-primary btn-md" disabled={!isAdmin || savingBrand}>
                    {savingBrand ? "Saving…" : "Save branding"}
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* 3. TEAM & ORGS */}
        {tab === "team" && (
          <div className="settings-stack">
            <div>
              <h1>Team &amp; organizations</h1>
              <p className="page-subtitle">
                Invite teammates to this workspace or spin up separate isolated organizations.
              </p>
            </div>

            <div className="surface-card">
              <div className="card-head">
                <div className="card-head-with-logo">
                  <div className="logo-badge"><IconUsers size={20} /></div>
                  <div>
                    <h3>Invite a teammate (no email setup needed)</h3>
                    <p className="muted">
                      Creates a safe 48-hour 1-click invite link you can paste into iMessage, Slack, or Discord.
                    </p>
                  </div>
                </div>
                <span className="pill-ok">Works instantly</span>
              </div>

              <form
                className="stack-form"
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!inviteEmail.trim()) return;
                  const res = await props.onInviteMember({
                    email: inviteEmail.trim(),
                    display_name: inviteName.trim(),
                    role: inviteRole,
                    mint_personal_key: inviteMintKey,
                    send_email: inviteSendEmail,
                    from_email: inviteFromEmail.trim(),
                  });
                  if (res) {
                    setMintedBanner({
                      title: res.emailSent
                        ? `Invite email sent to ${inviteEmail.trim()} via Cloudflare Email Service`
                        : `One-time invite link ready for ${inviteEmail.trim()}`,
                      note: res.emailSent
                        ? "You can also copy and share this one-time 48-hour link directly:"
                        : res.emailError
                          ? `Email delivery skipped (${res.emailError}). Share this one-time 48-hour link directly:`
                          : "Share this one-time 48-hour link — clicking it signs your teammate right in:",
                      value: res.personalKey || res.inviteUrl,
                    });
                  }
                  setInviteEmail("");
                  setInviteName("");
                }}
              >
                <div className="form-row-2">
                  <label className="field">
                    <span>Email address</span>
                    <input
                      type="email"
                      value={inviteEmail}
                      onChange={(e) => setInviteEmail(e.target.value)}
                      placeholder="alex@company.com"
                      disabled={!isAdmin}
                      required
                    />
                  </label>
                  <label className="field">
                    <span>Name (optional)</span>
                    <input
                      value={inviteName}
                      onChange={(e) => setInviteName(e.target.value)}
                      placeholder="Alex Rivera"
                      disabled={!isAdmin}
                    />
                  </label>
                </div>

                <div className="field">
                  <span>Permission level</span>
                  <div className="segmented" style={{ maxWidth: 340 }}>
                    {(["read", "read_write", "admin"] as const).map((r) => (
                      <button
                        key={r}
                        type="button"
                        disabled={!isAdmin}
                        className={inviteRole === r ? "active" : ""}
                        onClick={() => setInviteRole(r)}
                      >
                        {ROLE_LABELS[r]}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={inviteSendEmail}
                    disabled={!isAdmin}
                    onChange={(e) => setInviteSendEmail(e.target.checked)}
                  />
                  <span>Optional: Also send an automatic invite email (requires your own domain in Cloudflare)</span>
                </label>

                {inviteSendEmail && (
                  <div className="sub-command-box">
                    <label className="field">
                      <span>Sender email on your Cloudflare domain</span>
                      <input
                        type="email"
                        value={inviteFromEmail}
                        disabled={!isAdmin}
                        placeholder="invites@yourdomain.com"
                        onChange={(e) => setInviteFromEmail(e.target.value)}
                      />
                    </label>
                    <div className="inline-tip-row">
                      <span className="helper-text">
                        No terminal needed — turn on Email Sending in your Cloudflare Dashboard under <strong>Email → Email Sending</strong>.
                      </span>
                      <a
                        className="btn-link"
                        href="https://dash.cloudflare.com/?to=/:account/email/routing"
                        target="_blank"
                        rel="noreferrer"
                      >
                        Open Cloudflare Email →
                      </a>
                    </div>
                  </div>
                )}

                <label className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={inviteMintKey}
                    disabled={!isAdmin}
                    onChange={(e) => setInviteMintKey(e.target.checked)}
                  />
                  <span>Also show a raw personal API key right now (optional)</span>
                </label>

                <div>
                  <button type="submit" className="btn btn-primary btn-md" disabled={!isAdmin}>
                    {inviteSendEmail ? "Send invite email" : "Create invite link"}
                  </button>
                </div>
              </form>

              <div className="item-list">
                <div className="list-label">Workspace members ({members.length})</div>
                {members.length === 0 ? (
                  <div className="muted" style={{ fontSize: "13px" }}>
                    No invited teammates yet — invite someone above or turn on Cloudflare Access / Tailscale.
                  </div>
                ) : (
                  members.map((m) => (
                    <div key={m.id} className="list-row">
                      <div>
                        <div className="row-title">
                          <strong>{m.display_name}</strong>
                          <span className="muted">{m.email}</span>
                          <span className="pill-soft">{m.auth_provider}</span>
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: "0.4rem", alignItems: "center" }}>
                        <select
                          value={m.role}
                          disabled={!isAdmin}
                          onChange={(e) =>
                            props.onUpdateMemberRole(
                              m.id,
                              e.target.value as "read" | "read_write" | "admin"
                            )
                          }
                          style={{ padding: "0.28rem 0.5rem", fontSize: "12.5px" }}
                        >
                          <option value="read">Viewer</option>
                          <option value="read_write">Editor</option>
                          <option value="admin">Admin</option>
                        </select>
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-sm"
                          disabled={!isAdmin}
                          onClick={() => props.onRemoveMember(m.id)}
                        >
                          Remove
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>

            <details className="surface-card connect-details">
              <summary><strong>Advanced: Multi-organization isolation ({orgs.length})</strong> — click to expand</summary>
              <div className="connect-details-body">
              <p className="muted">
                Each organization has completely separate workspaces, drives, and API keys. Keys from one workspace can never touch another.
              </p>

              <div className="item-list" style={{ marginTop: 0 }}>
                {orgs.map((o) => (
                  <div key={o.id} className="list-row">
                    <div>
                      <div className="row-title">
                        <strong>{o.name}</strong>
                        <span className="pill-soft">
                          {o.workspace_count} {o.workspace_count === 1 ? "workspace" : "workspaces"}
                        </span>
                      </div>
                      <div className="row-sub">
                        <code>{o.slug}</code>
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <form
                className="stack-form"
                style={{ marginTop: "0.5rem" }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!newOrgName.trim()) return;
                  const secret = await props.onCreateOrg({
                    org_name: newOrgName.trim(),
                    workspace_name: newOrgWs.trim() || "Main Workspace",
                    drive_name: newOrgDrive.trim() || "Shared Files",
                  });
                  if (secret) {
                    setMintedBanner({
                      title: `New organization "${newOrgName.trim()}" admin key`,
                      value: secret,
                      canSwitch: true,
                    });
                    setNewOrgName("");
                  }
                }}
              >
                <div className="form-row-2">
                  <label className="field">
                    <span>New organization name</span>
                    <input
                      value={newOrgName}
                      onChange={(e) => setNewOrgName(e.target.value)}
                      placeholder="e.g. Client Studio"
                      disabled={!isAdmin}
                    />
                  </label>
                  <label className="field">
                    <span>First workspace name</span>
                    <input
                      value={newOrgWs}
                      onChange={(e) => setNewOrgWs(e.target.value)}
                      disabled={!isAdmin}
                    />
                  </label>
                </div>
                <div>
                  <button type="submit" className="btn btn-secondary btn-md" disabled={!isAdmin || !newOrgName.trim()}>
                    Create organization
                  </button>
                </div>
              </form>
              </div>
            </details>
          </div>
        )}

        {/* 4B. POLICIES, QUOTAS, SECRETS GUARD & FOLDER ACLS */}
        {tab === "policies" && activeDriveId && (
          <PoliciesAndAclsPanel
            api={props.api}
            driveId={activeDriveId}
            driveName={props.activeDrive?.name || "Shared"}
            isAdmin={isAdmin}
            onNotify={(msg, kind = "info") => props.onNotify(kind, msg)}
          />
        )}

        {/* 4C. FOLDER WEBHOOKS / AGENT TRIGGERS */}
        {tab === "webhooks" && activeDriveId && (
          <WebhooksPanel
            api={props.api}
            driveId={activeDriveId}
            driveName={props.activeDrive?.name || "Shared"}
            onNotify={(msg, kind = "info") => props.onNotify(kind, msg)}
          />
        )}

        {/* 4D. AUDIT LOG EXPLORER & EXPORT */}
        {tab === "audit" && (
          <AuditLogPanel
            api={props.api}
            drives={drives}
            defaultDriveId={activeDriveId}
            onNotify={(msg, kind = "info") => props.onNotify(kind, msg)}
          />
        )}

        {/* 4. SECURITY & KEYS */}
        {tab === "access" && (
          <AccessPanel
            embedded
            drives={drives}
            activeDriveId={activeDriveId}
            apiKeys={apiKeys}
            sandboxTokens={sandboxTokens}
            canEdit={role !== "read"}
            isApiKeyUser={isApiKeyUser}
            isAdmin={isAdmin}
            currentTokenId={props.currentTokenId}
            onCreateSandboxToken={props.onCreateSandboxToken}
            onRevokeSandboxToken={props.onRevokeSandboxToken}
            onCreateKey={props.onCreateKey}
            onRevokeKey={props.onRevokeKey}
            onRotateKey={props.onRotateKey}
            onLockdownDrive={props.onLockdownDrive}
            onLockdownWorkspace={props.onLockdownWorkspace}
          />
        )}

        {/* 5. NETWORK & ZERO TRUST (KISS 3-Card Chooser + Auto-Detect + Cloudflare Access + Tailscale) */}
        {tab === "cloudflare" && (
          <div className="settings-stack">
            <div className="page-header" style={{ marginBottom: 0 }}>
              <div>
                <h1>Network &amp; Zero Trust</h1>
                <p className="page-subtitle">
                  Choose who is allowed to open this drive. Invite links &amp; keys already keep strangers out by default.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                disabled={detectingNet}
                onClick={async () => {
                  setDetectingNet(true);
                  try {
                    const res = await props.api.detectNetworkAuth();
                    setDetectResult(res);
                  } catch (err) {
                    props.onNotify("error", err instanceof Error ? err.message : "Could not check headers.");
                  } finally {
                    setDetectingNet(false);
                  }
                }}
              >
                <IconShield size={14} /> {detectingNet ? "Checking…" : "Check my lock"}
              </button>
            </div>

            {detectResult && (
              <div className={`mcp-probe-card ${detectResult.cf_access_header_present || detectResult.tailscale_header_present ? "ok" : ""}`}>
                {detectResult.cf_access_header_present ? (
                  <div>
                    <strong>Cloudflare Access detected!</strong> Signed in as{" "}
                    <code>{detectResult.cf_access_email || "verified user"}</code>. Paste your Team Domain &amp; AUD tag below and save to lock it in.
                  </div>
                ) : detectResult.tailscale_header_present ? (
                  <div>
                    <strong>Tailscale header detected!</strong> Connected as{" "}
                    <code>{detectResult.tailscale_login}</code>.
                  </div>
                ) : (
                  <div>
                    <strong>Already protected by OpenDrive keys &amp; invite links</strong> ({detectResult.host}).
                    No Cloudflare Access or Tailscale proxy headers detected yet — you only need to add them if you want an extra login screen in front.
                  </div>
                )}
              </div>
            )}

            {/* KISS 3-Card Protection Mode Chooser */}
            <div className="kiss-lock-grid">
              <button
                type="button"
                className={`kiss-lock-card ${netChoice === "keys" ? "active" : ""}`}
                onClick={() => setNetChoice("keys")}
              >
                <div className="kiss-lock-top">
                  <IconKey size={18} />
                  <span className="pill-ok">Default</span>
                </div>
                <strong>Just me &amp; invite links</strong>
                <span className="muted">Already locked! Nobody gets in without a secret key or link you make. Zero setup.</span>
              </button>

              <button
                type="button"
                className={`kiss-lock-card ${netChoice === "cloudflare" ? "active" : ""}`}
                onClick={() => setNetChoice("cloudflare")}
              >
                <div className="kiss-lock-top">
                  <LogoCloudflare size={19} />
                  <span className="pill-soft">Free up to 50</span>
                </div>
                <strong>Team email login</strong>
                <span className="muted">Put a Cloudflare Access login screen in front of this URL (click-by-click guide).</span>
              </button>

              <button
                type="button"
                className={`kiss-lock-card ${netChoice === "tailscale" ? "active" : ""}`}
                onClick={() => setNetChoice("tailscale")}
              >
                <div className="kiss-lock-top">
                  <LogoTailscale size={18} />
                  <span className="pill-soft">Private VPN</span>
                </div>
                <strong>My private devices</strong>
                <span className="muted">Allow teammates signed into your Tailscale Tailnet automatically.</span>
              </button>
            </div>

            {netChoice === "cloudflare" && (
              <div className="surface-card">
                <div className="card-head">
                  <div>
                    <h3>3-step Cloudflare Access setup (no terminal!)</h3>
                    <p className="muted">Follow these 3 clicks in the Cloudflare Zero Trust Dashboard, then paste the two values below.</p>
                  </div>
                  <a
                    className="btn btn-primary btn-sm"
                    href="https://one.dash.cloudflare.com/"
                    target="_blank"
                    rel="noreferrer"
                  >
                    Open Cloudflare Zero Trust →
                  </a>
                </div>
                <ol className="plain-list">
                  <li>In Cloudflare Zero Trust, click <strong>Access → Applications → Add an application → Self-hosted</strong>.</li>
                  <li>
                    Paste your OpenDrive address: <code>{origin}</code>{" "}
                    <CopyButton text={origin} label="Copy URL" /> and list the emails allowed in.
                  </li>
                  <li>Copy the <strong>Team domain</strong> and <strong>Application Audience (AUD) tag</strong> Cloudflare shows you into the two boxes below, toggle <strong>Enabled</strong>, and click Save!</li>
                </ol>
              </div>
            )}

            {/* Live Edge Stack */}
            <div className="surface-card">
              <div className="card-head">
                <div className="card-head-with-logo">
                  <div className="logo-badge"><LogoCloudflare size={22} /></div>
                  <div>
                    <h3>{isLocal ? "Local Cloudflare dev server" : "Cloudflare Workers production"}</h3>
                    <p className="muted">Connected at <code>{origin}</code></p>
                  </div>
                </div>
                <CopyButton text={origin} label="Copy URL" />
              </div>

              <div className="cf-services-grid">
                <div className="cf-service-tile">
                  <div className="cf-tile-top">
                    <strong>Workers API</strong>
                    <span className="pill-ok"><IconCheck size={12} /> Active</span>
                  </div>
                  <span className="muted">REST API + remote MCP</span>
                </div>
                <div className="cf-service-tile">
                  <div className="cf-tile-top">
                    <strong>D1 Database</strong>
                    <span className="pill-ok"><IconCheck size={12} /> Active</span>
                  </div>
                  <span className="muted">Folders, members &amp; keys</span>
                </div>
                <div className="cf-service-tile">
                  <div className="cf-tile-top">
                    <strong>R2 Storage</strong>
                    <span className="pill-ok"><IconCheck size={12} /> Active</span>
                  </div>
                  <span className="muted">Files, logos &amp; range stream</span>
                </div>
                <div className="cf-service-tile">
                  <div className="cf-tile-top">
                    <strong>Durable Objects</strong>
                    <span className={wsConnected ? "pill-ok" : "pill-warn"}>
                      {wsConnected ? <><IconCheck size={12} /> Live</> : "Reconnecting"}
                    </span>
                  </div>
                  <span className="muted">Merge lock &amp; live feed</span>
                </div>
              </div>
            </div>

            {/* Cloudflare Zero Trust (Access) */}
            <div className="surface-card">
              <div className="card-head">
                <div className="card-head-with-logo">
                  <div className="logo-badge"><LogoCloudflare size={22} /></div>
                  <div>
                    <h3>Cloudflare Zero Trust (Access)</h3>
                    <p className="muted">
                      Cryptographically verifies <code>Cf-Access-Jwt-Assertion</code> against your team&apos;s public keys before letting anyone in.
                    </p>
                  </div>
                </div>
                <label className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={netForm.cf_access_enabled}
                    disabled={!isAdmin}
                    onChange={(e) => setNetForm({ ...netForm, cf_access_enabled: e.target.checked })}
                  />
                  <span><strong>{netForm.cf_access_enabled ? "Enabled" : "Off"}</strong></span>
                </label>
              </div>

              <div className="form-row-2">
                <label className="field">
                  <span>Cloudflare team domain</span>
                  <input
                    value={netForm.cf_access_team_domain}
                    disabled={!isAdmin}
                    placeholder="myteam.cloudflareaccess.com"
                    onChange={(e) => setNetForm({ ...netForm, cf_access_team_domain: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Application Audience (AUD) tag</span>
                  <input
                    value={netForm.cf_access_aud}
                    disabled={!isAdmin}
                    placeholder="64-char hex AUD tag from Zero Trust dashboard"
                    onChange={(e) => setNetForm({ ...netForm, cf_access_aud: e.target.value })}
                  />
                </label>
              </div>

              <div className="form-row-2" style={{ alignItems: "center" }}>
                <label className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={netForm.cf_access_auto_provision}
                    disabled={!isAdmin}
                    onChange={(e) => setNetForm({ ...netForm, cf_access_auto_provision: e.target.checked })}
                  />
                  <span>Auto-add approved teammates on first sign-in</span>
                </label>
                <label className="field">
                  <span>Default role for new teammates (never Admin)</span>
                  <select
                    value={netForm.cf_access_default_role}
                    disabled={!isAdmin}
                    onChange={(e) =>
                      setNetForm({ ...netForm, cf_access_default_role: e.target.value as "read" | "read_write" })
                    }
                  >
                    <option value="read">Viewer (read-only)</option>
                    <option value="read_write">Editor (read &amp; edit)</option>
                  </select>
                </label>
              </div>

              <div className="command-label">For CLI, Finder mounts &amp; AI agents behind Cloudflare Access (Service Auth policy):</div>
              <div className="command-bar">
                <code>export CF_ACCESS_CLIENT_ID=&quot;…&quot; CF_ACCESS_CLIENT_SECRET=&quot;…&quot;</code>
                <CopyButton text={cfServiceTokenSnippet} label="Copy snippet" />
              </div>
            </div>

            {/* Tailscale Support */}
            <div className="surface-card">
              <div className="card-head">
                <div className="card-head-with-logo">
                  <div className="logo-badge"><LogoTailscale size={20} /></div>
                  <div>
                    <h3>Tailscale</h3>
                    <p className="muted">
                      Verify teammates from your Tailnet using signed <strong>Tailscale OIDC (tsidp)</strong> tokens or a secret-locked reverse proxy.
                    </p>
                  </div>
                </div>
                <label className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={netForm.tailscale_enabled}
                    disabled={!isAdmin}
                    onChange={(e) => setNetForm({ ...netForm, tailscale_enabled: e.target.checked })}
                  />
                  <span><strong>{netForm.tailscale_enabled ? "Enabled" : "Off"}</strong></span>
                </label>
              </div>

              <div className="field">
                <span>How Tailscale verifies users</span>
                <div className="segmented" style={{ maxWidth: 460 }}>
                  <button
                    type="button"
                    disabled={!isAdmin}
                    className={netForm.tailscale_mode === "oidc" ? "active" : ""}
                    onClick={() => setNetForm({ ...netForm, tailscale_mode: "oidc" })}
                  >
                    Tailscale OIDC (tsidp) — Best for Workers
                  </button>
                  <button
                    type="button"
                    disabled={!isAdmin}
                    className={netForm.tailscale_mode === "proxy_secret" ? "active" : ""}
                    onClick={() => setNetForm({ ...netForm, tailscale_mode: "proxy_secret" })}
                  >
                    Tailscale Proxy + Secret
                  </button>
                </div>
              </div>

              {netForm.tailscale_mode === "oidc" ? (
                <div className="form-row-2">
                  <label className="field">
                    <span>Tailscale OIDC issuer URL (tsidp)</span>
                    <input
                      value={netForm.tailscale_oidc_issuer}
                      disabled={!isAdmin}
                      placeholder="https://idp.tail1234.ts.net"
                      onChange={(e) => setNetForm({ ...netForm, tailscale_oidc_issuer: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>OIDC Audience (optional)</span>
                    <input
                      value={netForm.tailscale_oidc_aud}
                      disabled={!isAdmin}
                      placeholder="opendrive"
                      onChange={(e) => setNetForm({ ...netForm, tailscale_oidc_aud: e.target.value })}
                    />
                  </label>
                </div>
              ) : (
                <div className="stack-form">
                  <div className="info-note">
                    <IconShield size={15} />
                    <span>
                      For security, OpenDrive <strong>never</strong> trusts raw <code>Tailscale-User-Login</code> headers from the open internet. Your proxy must also send <code>X-OpenDrive-Proxy-Secret</code>.
                    </span>
                  </div>
                  <div className="command-bar">
                    <code>{tailscaleServeSnippet}</code>
                    <CopyButton text={tailscaleServeSnippet} />
                  </div>
                  <div>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={!isAdmin}
                      onClick={async () => {
                        const sec = await props.onSaveNetworkAuth({
                          ...netForm,
                          tailscale_enabled: true,
                          tailscale_mode: "proxy_secret",
                          tailscale_rotate_proxy_secret: true,
                        });
                        if (sec) {
                          setMintedBanner({
                            title: "Tailscale proxy shared secret (X-OpenDrive-Proxy-Secret)",
                            value: sec,
                          });
                        }
                      }}
                    >
                      {netForm.tailscale_has_proxy_secret ? "Rotate proxy secret" : "Generate proxy secret"}
                    </button>
                  </div>
                </div>
              )}

              <div className="form-row-2" style={{ alignItems: "center" }}>
                <label className="toggle-inline">
                  <input
                    type="checkbox"
                    checked={netForm.tailscale_auto_provision}
                    disabled={!isAdmin}
                    onChange={(e) => setNetForm({ ...netForm, tailscale_auto_provision: e.target.checked })}
                  />
                  <span>Auto-add Tailnet members on first sign-in</span>
                </label>
                <label className="field">
                  <span>Default role (never Admin)</span>
                  <select
                    value={netForm.tailscale_default_role}
                    disabled={!isAdmin}
                    onChange={(e) =>
                      setNetForm({ ...netForm, tailscale_default_role: e.target.value as "read" | "read_write" })
                    }
                  >
                    <option value="read">Viewer (read-only)</option>
                    <option value="read_write">Editor (read &amp; edit)</option>
                  </select>
                </label>
              </div>

              <div>
                <button
                  type="button"
                  className="btn btn-primary btn-md"
                  disabled={!isAdmin || savingNet}
                  onClick={async () => {
                    setSavingNet(true);
                    try {
                      const sec = await props.onSaveNetworkAuth(netForm);
                      if (sec) {
                        setMintedBanner({
                          title: "Tailscale proxy shared secret (X-OpenDrive-Proxy-Secret)",
                          value: sec,
                        });
                      }
                    } finally {
                      setSavingNet(false);
                    }
                  }}
                >
                  {savingNet ? "Saving…" : "Save Zero Trust & Tailscale settings"}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* 6. APPEARANCE & ACCOUNT */}
        {tab === "appearance" && (
          <div className="settings-stack">
            <div>
              <h1>Appearance &amp; account</h1>
              <p className="page-subtitle">Personalize how this drive looks on your device.</p>
            </div>

            <div className="surface-card">
              <h3>Theme</h3>
              <div className="theme-cards">
                <button
                  type="button"
                  className={`theme-choice ${theme === "light" ? "active" : ""}`}
                  onClick={() => props.onChangeTheme("light")}
                >
                  <div className="theme-preview theme-preview-light" />
                  <div className="theme-choice-label">
                    <IconSun size={14} /> <strong>Steel Light</strong>
                  </div>
                </button>
                <button
                  type="button"
                  className={`theme-choice ${theme === "dark" ? "active" : ""}`}
                  onClick={() => props.onChangeTheme("dark")}
                >
                  <div className="theme-preview theme-preview-dark" />
                  <div className="theme-choice-label">
                    <IconMoon size={14} /> <strong>Gunmetal Dark</strong>
                  </div>
                </button>
              </div>

              <div className="field" style={{ marginTop: "0.75rem", maxWidth: "320px" }}>
                <span>Editor text size</span>
                <div className="segmented">
                  {(
                    [
                      { id: "sm", label: "Compact" },
                      { id: "md", label: "Normal" },
                      { id: "lg", label: "Large" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      className={editorFontSize === opt.id ? "active" : ""}
                      onClick={() => props.onChangeEditorFontSize(opt.id)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="surface-card">
              <div className="card-head" style={{ flexWrap: "wrap", gap: "0.75rem" }}>
                <div>
                  <h3>Sign out of this browser</h3>
                  <p className="muted">
                    This signs you out in all OpenDrive tabs in this browser. Use a passkey, recovery card, or workspace key to sign back in. Your Finder connection stays open.
                  </p>
                </div>
                <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap", alignItems: "center" }}>
                  {props.onDownloadRecoveryCard && (
                    <button
                      type="button"
                      className="btn btn-secondary btn-md"
                      onClick={props.onDownloadRecoveryCard}
                    >
                      Save recovery card (.txt)
                    </button>
                  )}
                  <button type="button" className="btn btn-danger-soft btn-md" onClick={props.onSignOut}>
                    Sign out
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
