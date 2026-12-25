import {
  startAuthentication, startRegistration,
  type PublicKeyCredentialCreationOptionsJSON, type PublicKeyCredentialRequestOptionsJSON,
} from "@simplewebauthn/browser";

export interface Drive {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  is_default: boolean;
  created_at: string;
}

export interface FileEntry {
  document_id: string;
  drive_id: string;
  path: string;
  filename: string;
  folder_id: string;
  format: string;
  is_binary: boolean;
  size_bytes: number;
  revision: number;
  sha256: string;
  external_id: string | null;
  created_at: string;
  updated_at: string;
  deleted_at: string | null;
}

export interface RevisionEntry {
  id: string;
  document_id: string;
  revision: number;
  size_bytes: number;
  sha256: string;
  actor: string;
  summary: string;
  merged_from_revision: number | null;
  created_at: string;
}

export interface ApiKeyEntry {
  id: string;
  name: string;
  prefix: string;
  role: "read" | "read_write" | "admin";
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  secret?: string;
}

export interface SandboxTokenEntry {
  id: string;
  drive_id: string;
  folder_prefix: string;
  name: string;
  prefix: string;
  access: "read" | "read_write";
  ttl_seconds: number;
  expires_at: string | null;
  created_by: string;
  created_at: string;
  revoked_at: string | null;
  token?: string;
}

export interface DriveEvent {
  seq: number;
  type: string;
  drive_id: string;
  document_id: string;
  path: string;
  revision: number;
  actor: string;
  timestamp: string;
  meta?: Record<string, unknown>;
}

export interface GrepMatch {
  document_id: string;
  path: string;
  line_number: number;
  line: string;
}

export interface BrandingConfig {
  brand_name: string;
  tagline: string;
  accent_color: string;
  has_logo: boolean;
  logo_url: string | null;
}

export interface WorkspaceMember {
  id: string;
  user_id: string;
  email: string;
  display_name: string;
  role: "read" | "read_write" | "admin";
  auth_provider: string;
  invited_by: string;
  created_at: string;
  last_seen_at: string | null;
}

export interface NetworkAuthConfig {
  cf_access_enabled: boolean;
  cf_access_team_domain: string;
  cf_access_aud: string;
  cf_access_default_role: "read" | "read_write";
  cf_access_auto_provision: boolean;
  tailscale_enabled: boolean;
  tailscale_mode: "oidc" | "proxy_secret";
  tailscale_tailnet: string;
  tailscale_oidc_issuer: string;
  tailscale_oidc_aud: string;
  tailscale_has_proxy_secret: boolean;
  tailscale_default_role: "read" | "read_write";
  tailscale_auto_provision: boolean;
}

export interface OrgEntry {
  id: string;
  name: string;
  slug: string;
  workspace_count: number;
  created_at: string;
}

export interface UsageSummary {
  usage: {
    active_files: number;
    trashed_files: number;
    active_bytes: number;
    trashed_bytes: number;
    revision_count: number;
    total_r2_bytes: number;
    drives: Array<{
      drive_id: string;
      name: string;
      slug: string;
      active_files: number;
      trashed_files: number;
      active_bytes: number;
      trashed_bytes: number;
    }>;
  };
  limits: {
    direct_upload_max_bytes: number;
    multipart_chunk_bytes: number;
    multipart_max_file_bytes: number;
    grep_max_file_bytes: number;
    restore_window_seconds: number;
    bulk_delete_threshold: number;
    logo_max_bytes: number;
  };
}

export interface SnapshotEntry {
  id: string;
  drive_id: string;
  name: string;
  description: string;
  file_count: number;
  total_bytes: number;
  created_by: string;
  created_at: string;
}

export interface FileLeaseEntry {
  path: string;
  actor: string;
  intent: string;
  acquired_at: string;
  expires_at: string;
}

export interface WebhookEntry {
  id: string;
  drive_id: string;
  name: string;
  url: string;
  path_glob: string;
  events: string[];
  secret?: string;
  secret_preview?: string;
  enabled: boolean;
  last_status: number | null;
  last_error: string | null;
  last_fired_at: string | null;
  created_at: string;
}

export interface ShareLinkEntry {
  id: string;
  drive_id: string;
  kind: "read" | "dropbox";
  document_id: string | null;
  folder_prefix: string;
  label: string;
  token_prefix: string;
  has_password: boolean;
  allowed_email_domain: string;
  expires_at: string;
  max_uses: number | null;
  use_count: number;
  created_by: string;
  revoked_at: string | null;
  created_at: string;
  token?: string;
  url?: string;
}

export interface PublicShareInfo {
  kind: "read" | "dropbox";
  label: string;
  drive_name: string;
  brand_name: string;
  requires_password: boolean;
  allowed_email_domain: string;
  expires_at: string;
  file_name?: string;
  file_size?: number;
  folder_prefix?: string;
}

export interface PublicShareFileItem {
  document_id: string;
  path: string;
  filename: string;
  format: string;
  is_binary: boolean;
  size_bytes: number;
  updated_at?: string;
  text?: string | null;
  download_url?: string;
}

export interface PublicShareAccessResult {
  kind: "read" | "dropbox";
  verified?: boolean;
  file?: PublicShareFileItem;
  files?: PublicShareFileItem[];
  download_url?: string;
  text?: string | null;
}

export interface FolderAclEntry {
  id: string;
  drive_id: string;
  folder_prefix: string;
  subject_type: "email" | "actor" | "role";
  subject_value: string;
  permission: "deny" | "read" | "read_write" | "admin";
  created_by: string;
  created_at: string;
}

export interface ApprovalPolicyEntry {
  id: string;
  drive_id: string;
  folder_prefix: string;
  require_on_write: boolean;
  require_on_bulk_delete: boolean;
  applies_to: "sandbox" | "non_admin" | "all";
  enabled: boolean;
  created_at: string;
}

export interface PendingApprovalEntry {
  id: string;
  drive_id: string;
  document_id: string | null;
  path: string;
  action: "write" | "edit" | "delete" | "bulk_delete";
  actor: string;
  base_revision: number | null;
  summary: string;
  status: "pending" | "approved" | "rejected";
  reviewed_by: string | null;
  reviewed_at: string | null;
  created_at: string;
  current_text?: string | null;
  proposed_text?: string | null;
}

export interface DrivePolicyConfig {
  drive_id: string;
  max_revisions: number;
  retention_days: number;
  storage_quota_bytes: number;
  secrets_scan_mode: "off" | "warn" | "block";
}

export interface AuditEventEntry {
  id: string;
  drive_id: string | null;
  actor: string;
  token_type: string;
  action: string;
  resource_id: string | null;
  details_json: string;
  created_at: string;
}

export interface SemanticSearchHit {
  document_id: string;
  path: string;
  chunk_index: number;
  start_line: number;
  end_line: number;
  score: number;
  snippet: string;
  mode: string;
}

export interface NetworkDetectResult {
  cf_access_header_present: boolean;
  cf_access_email: string | null;
  tailscale_header_present: boolean;
  tailscale_login: string | null;
  host: string;
  is_local: boolean;
}

export interface FileDiffResult {
  document_id: string;
  path: string;
  from_revision: number;
  to_revision: number;
  from_text: string;
  to_text: string;
  from_actor?: string;
  to_actor?: string;
  from_summary?: string;
  to_summary?: string;
  added_lines?: number;
  removed_lines?: number;
}

export interface AuditLogFilters {
  actor?: string;
  action?: string;
  drive_id?: string;
  limit?: number;
  since?: string;
}

export interface ArtifactRepoEntry {
  id: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  createdAt: string;
  updatedAt: string;
  lastPushAt: string | null;
  source: string | null;
  readOnly: boolean;
  remote?: string;
  drive_id?: string | null;
  parent_repo_name?: string | null;
}

export interface ArtifactCommitEntry {
  hash: string;
  treeHash: string;
  message: string;
  author: { name: string; email: string };
  authoredAt: number;
  committedAt: number;
}

export interface ArtifactTreeEntry {
  name: string;
  mode: string;
  hash: string;
  type: "tree" | "blob" | "symlink" | "gitlink" | "exec";
}

export interface ArtifactTokenInfo {
  id: string;
  scope: "read" | "write";
  state: "active" | "expired" | "revoked";
  createdAt: string;
  expiresAt: string;
}

export interface ArtifactProposalEntry {
  id: string;
  drive_id: string | null;
  source_repo: string;
  fork_repo: string;
  title: string;
  description: string;
  status: "open" | "merged" | "closed";
  created_by: string;
  sandbox_status: "none" | "passed" | "failed";
  sandbox_output: string;
  comments: Array<{ id: string; actor: string; body: string; created_at: string }>;
  created_at: string;
  updated_at: string;
}

export interface PresenceEntry {
  actor: string;
  path: string;
  line: number;
  status: string;
  intent: string;
  updated_at_ms: number;
}

export interface CommentMessage {
  id: string;
  actor: string;
  body: string;
  suggested_diff?: string;
  created_at: string;
}

export interface CommentThreadEntry {
  id: string;
  drive_id: string;
  path: string;
  start_line: number;
  end_line: number;
  status: "open" | "resolved";
  messages: CommentMessage[];
  suggested_diff?: string | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface BlackboardEntry {
  key: string;
  category: string;
  value: unknown;
  updated_by: string;
  updated_at: string;
}

export interface OutlineSymbol {
  name: string;
  kind: string;
  line: number;
  depth: number;
}

export interface FileOutlineResult {
  document_id: string;
  path: string;
  kind: string;
  total_lines: number;
  symbols: OutlineSymbol[];
  schema?: string[];
  sample_rows?: Record<string, unknown>[];
}

export interface FuzzyFileHit {
  path: string;
  document_id: string;
  revision: number;
  size_bytes: number;
  score: number;
  frecency: number;
  is_dirty: boolean;
}

export interface OrientResult {
  hot_files: FuzzyFileHit[];
  fuzzy_matches: FuzzyFileHit[];
  active_leases: FileLeaseEntry[];
  live_presence: PresenceEntry[];
  blackboard: BlackboardEntry[];
  recent_events: DriveEvent[];
}

export class ApiError extends Error {
  status: number;
  code: string;
  payload: Record<string, unknown>;

  constructor(status: number, payload: Record<string, unknown>) {
    super(String(payload.message || payload.error || `HTTP ${status}`));
    this.status = status;
    this.code = String(payload.error || "api_error");
    this.payload = payload;
  }
}

export interface Passkey {
  id: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
}

export class OpenDriveApi {
  baseUrl: string;
  token: string;

  constructor(baseUrl: string, token: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.token = token;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers = new Headers(init.headers);
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    if (init.body && typeof init.body === "string" && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      if (res.status === 401 && this.token && data.error === "unauthorized") {
        window.dispatchEvent(new CustomEvent("opendrive:expired", { detail: this.token }));
      }
      throw new ApiError(res.status, data);
    }
    return data as T;
  }

  get isPasskeySession() {
    return this.token.startsWith("od_session_");
  }

  async signInWithPasskey(remember: boolean) {
    const optionsJSON = await this.request<PublicKeyCredentialRequestOptionsJSON>("/v1/auth/login/options", { method: "POST" });
    const response = await startAuthentication({ optionsJSON });
    const { marker } = await this.request<{ marker: string }>("/v1/auth/login/verify", {
      method: "POST", body: JSON.stringify({ response, remember }),
    });
    // Confirm the browser accepted the HttpOnly cookie before showing files.
    await new OpenDriveApi(this.baseUrl, marker).workspace();
    return marker;
  }

  async addPasskey(label: string) {
    const optionsJSON = await this.request<PublicKeyCredentialCreationOptionsJSON>("/v1/auth/register/options", { method: "POST" });
    const response = await startRegistration({ optionsJSON });
    return this.request<{ ok: true }>("/v1/auth/register/verify", {
      method: "POST", body: JSON.stringify({ response, label }),
    });
  }

  passkeys() {
    return this.request<{ passkeys: Passkey[]; current: string | null }>("/v1/auth/passkeys");
  }

  removePasskey(id: string) {
    return this.request<{ ok: true }>("/v1/auth/passkeys/" + encodeURIComponent(id), { method: "DELETE" });
  }

  signOut() {
    return this.request<{ ok: true }>("/v1/auth/logout", {
      method: "POST", signal: AbortSignal.timeout(8000), keepalive: true,
    });
  }

  status() {
    return this.request<{ service: string; version: string; bootstrapped: boolean }>("/v1/status");
  }

  requestFinder(driveId: string, readOnly: boolean, signal: AbortSignal, remember = false) {
    return this.request<{ id: string; ticket: string; remember?: boolean }>("/v1/finder", {
      method: "POST", signal, body: JSON.stringify({ drive_id: driveId, read_only: readOnly, remember }),
    });
  }

  finderStatus(id: string, signal: AbortSignal) {
    return this.request<{ state: string }>(`/v1/finder/${encodeURIComponent(id)}`, {
      signal, cache: "no-store",
    });
  }

  bootstrap(body: { org_name: string; workspace_name: string; drive_name: string }) {
    return this.request<{
      organization: { id: string; name: string };
      workspace: { id: string; name: string };
      drive: Drive;
      api_key: { id: string; name: string; role: string; secret: string };
    }>("/v1/bootstrap", { method: "POST", body: JSON.stringify(body) });
  }

  workspace() {
    return this.request<{
      workspace: { id: string; name: string; org_name: string; default_drive_id: string };
      auth: {
        token_type: "api_key" | "sandbox_token";
        token_id: string;
        actor: string;
        role: string;
        scoped_drive_id: string | null;
        scoped_folder_prefix: string | null;
      };
    }>("/v1/workspace");
  }

  listDrives() {
    return this.request<{ drives: Drive[] }>("/v1/drives");
  }

  createDrive(name: string, description: string) {
    return this.request<{ drive: Drive }>("/v1/drives", {
      method: "POST",
      body: JSON.stringify({ name, description }),
    });
  }

  deleteDrive(driveId: string) {
    return this.request<{ deleted: boolean; drive_id: string }>(
      `/v1/drives/${encodeURIComponent(driveId)}`,
      { method: "DELETE" }
    );
  }

  async listFiles(driveId: string, includeDeleted = false) {
    const qs = new URLSearchParams({ limit: "500", include_folders: "true" });
    if (includeDeleted) qs.set("include_deleted", "true");
    const files: FileEntry[] = [];
    const folders: string[] = [];
    for (;;) {
      const page = await this.request<{
        files: FileEntry[]; folders?: {path:string}[]; next_cursor?: string | null;
      }>(`/v1/drives/${encodeURIComponent(driveId)}/files?${qs}`);
      files.push(...page.files);
      folders.push(...(page.folders || []).map(f => f.path));
      if (!page.next_cursor || page.next_cursor === qs.get("cursor")) break;
      qs.set("cursor", page.next_cursor);
    }
    return {files, folders};
  }

  changeFolder(driveId: string, method: "POST" | "PATCH" | "DELETE", path: string, to?: string) {
    return this.request<{path: string}>(`/v1/drives/${encodeURIComponent(driveId)}/folders`, {
      method, body: JSON.stringify({path, to}),
    });
  }

  globFiles(driveId: string, pattern: string) {
    const qs = new URLSearchParams({ pattern, limit: "200" });
    return this.request<{ files: FileEntry[]; total_matches: number }>(
      `/v1/drives/${driveId}/files/glob?${qs}`
    );
  }

  grepFiles(driveId: string, pattern: string, glob?: string) {
    return this.request<{ matches: GrepMatch[]; files_scanned: number }>(
      `/v1/drives/${driveId}/files/grep`,
      {
        method: "POST",
        body: JSON.stringify({ pattern, glob: glob || undefined, regex: true }),
      }
    );
  }

  readFile(driveId: string, docId: string, revision?: number) {
    const qs = new URLSearchParams();
    if (revision) qs.set("revision", String(revision));
    return this.request<{
      document_id: string;
      path: string;
      revision: number;
      format: string;
      is_binary?: boolean;
      size_bytes: number;
      text?: string;
      total_lines?: number;
    }>(`/v1/drives/${driveId}/files/${encodeURIComponent(docId)}/content?${qs}`);
  }

  createOrWriteFile(
    driveId: string,
    body: { path: string; content: string; expected_revision?: number; summary?: string; create_only?: boolean }
  ) {
    return this.request<{ file: FileEntry; merged: boolean; merged_from_revision?: number }>(
      `/v1/drives/${driveId}/files`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  async uploadFile(
    driveId: string,
    path: string,
    file: File,
    onProgress?: (percent: number, info: string) => void
  ) {
    const MULTIPART_THRESHOLD = 12 * 1024 * 1024; // 12 MiB
    if (file.size <= MULTIPART_THRESHOLD) {
      onProgress?.(20, "Uploading…");
      const qs = new URLSearchParams({ path });
      const headers: Record<string, string> = {
        "Content-Type": file.type || "application/octet-stream",
      };
      if (this.token) {
        headers["Authorization"] = `Bearer ${this.token}`;
      }
      const res = await fetch(`${this.baseUrl}/v1/drives/${driveId}/files?${qs}`, {
        method: "POST",
        headers,
        body: file,
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new ApiError(res.status, data);
      }
      onProgress?.(100, "Done");
      return data as { file: FileEntry; merged: boolean };
    }

    // Large file (> 12 MiB): stream directly in 16 MiB chunks via R2 Multipart Upload
    const init = await this.request<{
      upload_id: string;
      r2_key: string;
      document_id: string;
      path: string;
      format: string;
      chunk_size_bytes: number;
    }>(`/v1/drives/${driveId}/uploads/init`, {
      method: "POST",
      body: JSON.stringify({
        path,
        content_type: file.type || "application/octet-stream",
      }),
    });

    const chunkSize = init.chunk_size_bytes || 16 * 1024 * 1024;
    const totalParts = Math.max(1, Math.ceil(file.size / chunkSize));
    const uploadedParts: Array<{ partNumber: number; etag: string }> = [];

    try {
      for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
        const start = (partNumber - 1) * chunkSize;
        const end = Math.min(file.size, start + chunkSize);
        const blob = file.slice(start, end);

        const headers: Record<string, string> = {};
        if (this.token) headers["Authorization"] = `Bearer ${this.token}`;

        const partRes = await fetch(
          `${this.baseUrl}/v1/drives/${driveId}/uploads/${encodeURIComponent(init.upload_id)}/parts/${partNumber}?key=${encodeURIComponent(init.r2_key)}`,
          {
            method: "PUT",
            headers,
            body: blob,
          }
        );
        const partJson = (await partRes.json().catch(() => ({}))) as Record<string, unknown>;
        if (!partRes.ok) {
          throw new ApiError(partRes.status, partJson);
        }
        uploadedParts.push({
          partNumber: Number(partJson.part_number),
          etag: String(partJson.etag),
        });
        const pct = Math.min(95, Math.round((partNumber / totalParts) * 95));
        onProgress?.(pct, `Part ${partNumber} of ${totalParts}`);
      }

      const completed = await this.request<{ file: FileEntry; merged: boolean }>(
        `/v1/drives/${driveId}/uploads/${encodeURIComponent(init.upload_id)}/complete`,
        {
          method: "POST",
          body: JSON.stringify({
            r2_key: init.r2_key,
            path: init.path,
            document_id: init.document_id,
            format: init.format,
            parts: uploadedParts,
            summary: `multipart upload (${totalParts} parts)`,
          }),
        }
      );
      onProgress?.(100, "Done");
      return completed;
    } catch (err) {
      // Abort incomplete R2 parts on failure
      await this.request(
        `/v1/drives/${driveId}/uploads/${encodeURIComponent(init.upload_id)}?key=${encodeURIComponent(init.r2_key)}`,
        { method: "DELETE" }
      ).catch(() => {});
      throw err;
    }
  }

  async downloadFile(driveId: string, file: FileEntry) {
    const { path, ticket } = await this.request<{path: string; ticket: string}>(
      "/v1/drives/" + encodeURIComponent(driveId) + "/browser-ticket",
      { method: "POST", body: JSON.stringify({kind: "download", document_id: file.document_id}) }
    );
    const link = document.createElement("a");
    link.href = this.baseUrl + path + "?raw=1&ticket=" + encodeURIComponent(ticket);
    link.download = file.filename;
    link.referrerPolicy = "no-referrer";
    document.body.appendChild(link);
    link.click();
    link.remove();
  }

  updateFile(
    driveId: string,
    docId: string,
    body: { content: string; expected_revision?: number; summary?: string; merge?: boolean }
  ) {
    return this.request<{ file: FileEntry; merged: boolean; merged_from_revision?: number }>(
      `/v1/drives/${driveId}/files/${encodeURIComponent(docId)}`,
      { method: "PUT", body: JSON.stringify(body) }
    );
  }

  deleteFile(driveId: string, docId: string) {
    return this.request<{ deleted: boolean; restore_until: string }>(
      `/v1/drives/${driveId}/files/${encodeURIComponent(docId)}`,
      { method: "DELETE" }
    );
  }

  restoreFile(driveId: string, docId: string) {
    return this.request<{ file: FileEntry; restored: boolean }>(
      `/v1/drives/${driveId}/files/${encodeURIComponent(docId)}/restore`,
      { method: "POST" }
    );
  }

  listRevisions(driveId: string, docId: string) {
    return this.request<{ revisions: RevisionEntry[]; current_revision: number }>(
      `/v1/drives/${driveId}/files/${encodeURIComponent(docId)}/revisions`
    );
  }

  listKeys() {
    return this.request<{ keys: ApiKeyEntry[] }>("/v1/keys");
  }

  createKey(name: string, role: "read" | "read_write" | "admin") {
    return this.request<{ key: ApiKeyEntry }>("/v1/keys", {
      method: "POST",
      body: JSON.stringify({ name, role }),
    });
  }

  revokeKey(id: string) {
    return this.request<{ revoked: boolean }>(`/v1/keys/${id}`, { method: "DELETE" });
  }

  rotateKey(id: string) {
    return this.request<{
      rotated: boolean;
      replaced_key_id: string;
      replaced_current_session: boolean;
      key: ApiKeyEntry;
    }>(`/v1/keys/${encodeURIComponent(id)}/rotate`, { method: "POST" });
  }

  lockdownDrive(driveId: string) {
    return this.request<{
      locked_down: boolean;
      drive_id: string;
      drive_name: string;
      revoked_sandbox_tokens: number;
    }>(`/v1/drives/${encodeURIComponent(driveId)}/lockdown`, { method: "POST" });
  }

  lockdownWorkspace() {
    return this.request<{
      locked_down: boolean;
      revoked_api_keys: number;
      revoked_sandbox_tokens: number;
      rotated_tailscale_proxy_secret: string | null;
      new_admin_key: ApiKeyEntry;
    }>("/v1/security/lockdown", { method: "POST" });
  }

  listSandboxTokens() {
    return this.request<{ sandbox_tokens: SandboxTokenEntry[] }>("/v1/sandbox-tokens");
  }

  decideWebAccess(body: {
    handle: string; approve: boolean; drive_id: string; folder_prefix: string;
    duration: number; access: "read" | "read_write";
  }) {
    return this.request<{ redirect: string }>("/oauth/decision", {
      method: "POST", body: JSON.stringify(body),
    });
  }

  createSandboxToken(body: {
    drive_id: string;
    folder_prefix: string;
    name: string;
    access: "read" | "read_write";
    ttl_seconds: number;
  }) {
    const { ttl_seconds, ...settings } = body;
    return this.request<{ sandbox_token: SandboxTokenEntry }>("/v1/sandbox-tokens", {
      method: "POST",
      body: JSON.stringify(ttl_seconds === 0 ? { ...settings, no_expiry: true } : body),
    });
  }

  revokeSandboxToken(id: string) {
    return this.request<{ revoked: boolean }>(`/v1/sandbox-tokens/${id}`, { method: "DELETE" });
  }

  listEvents(driveId: string, sinceSeq = 0) {
    return this.request<{ events: DriveEvent[]; latest_seq: number }>(
      `/v1/drives/${driveId}/events?since_seq=${sinceSeq}&limit=100`
    );
  }

  async wsEventsUrl(driveId: string) {
    const result = await this.request<{poll: true} | {path: string; ticket: string}>(
      "/v1/drives/" + encodeURIComponent(driveId) + "/browser-ticket",
      { method: "POST", body: JSON.stringify({kind: "events"}) }
    );
    if ("poll" in result) return null;
    const origin = this.baseUrl || window.location.origin;
    return origin.replace(/^http/, "ws") + result.path + "?ticket=" + encodeURIComponent(result.ticket);
  }

  getBranding() {
    if (this.token) {
      return this.request<{ branding: BrandingConfig }>("/v1/branding/current").catch(() =>
        this.request<{ branding: BrandingConfig }>("/v1/branding")
      );
    }
    return this.request<{ branding: BrandingConfig }>("/v1/branding");
  }

  updateBranding(body: { brand_name?: string; tagline?: string; accent_color?: string }) {
    return this.request<{ branding: BrandingConfig }>("/v1/branding", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }

  async uploadBrandingLogo(file: File) {
    const headers: Record<string, string> = {
      "Content-Type": file.type || "image/png",
    };
    if (this.token) headers["Authorization"] = `Bearer ${this.token}`;
    const res = await fetch(`${this.baseUrl}/v1/branding/logo`, {
      method: "POST",
      headers,
      body: file,
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new ApiError(res.status, data);
    return data as { branding: BrandingConfig };
  }

  removeBrandingLogo() {
    return this.request<{ removed: boolean }>("/v1/branding/logo", { method: "DELETE" });
  }

  listMembers() {
    return this.request<{
      members: WorkspaceMember[];
      email_service?: { binding_available: boolean; from_email: string };
    }>("/v1/members");
  }

  inviteMember(body: {
    email: string;
    display_name?: string;
    role: "read" | "read_write" | "admin";
    mint_personal_key?: boolean;
    send_email?: boolean;
    from_email?: string;
  }) {
    return this.request<{
      member: WorkspaceMember;
      personal_key: { id: string; secret: string; prefix: string } | null;
      invite_url: string;
      email_sent: boolean;
      email_error: string | null;
      from_email: string;
    }>("/v1/members/invite", { method: "POST", body: JSON.stringify(body) });
  }

  acceptInvite(token: string) {
    return this.request<{
      accepted: boolean;
      email: string;
      role: string;
      api_key: { id: string; prefix: string; secret: string; role: string };
    }>("/v1/invites/accept", { method: "POST", body: JSON.stringify({ token }) });
  }

  updateMemberRole(memberId: string, role: "read" | "read_write" | "admin") {
    return this.request<{ updated: boolean }>(`/v1/members/${encodeURIComponent(memberId)}`, {
      method: "PATCH",
      body: JSON.stringify({ role }),
    });
  }

  removeMember(memberId: string) {
    return this.request<{ removed: boolean }>(`/v1/members/${encodeURIComponent(memberId)}`, {
      method: "DELETE",
    });
  }

  listOrgs() {
    return this.request<{ organizations: OrgEntry[]; workspaces: Array<{ id: string; org_id: string; name: string }> }>(
      "/v1/orgs"
    );
  }

  createOrg(body: { org_name: string; workspace_name: string; drive_name: string }) {
    return this.request<{
      organization: { id: string; name: string };
      workspace: { id: string; name: string };
      api_key: { id: string; secret: string; prefix: string };
    }>("/v1/orgs", { method: "POST", body: JSON.stringify(body) });
  }

  getNetworkAuth() {
    return this.request<{ network_auth: NetworkAuthConfig }>("/v1/network-auth");
  }

  updateNetworkAuth(body: Partial<NetworkAuthConfig> & { tailscale_rotate_proxy_secret?: boolean }) {
    return this.request<{ saved: boolean; generated_proxy_secret: string | null }>("/v1/network-auth", {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }

  getUsage() {
    return this.request<UsageSummary>("/v1/usage");
  }

  // --- Semantic Search, Markdown View, Diff & Revert ---

  async semanticSearch(driveId: string, query: string, folderPrefix?: string, limit?: number) {
    const res = await this.request<{
      hits?: SemanticSearchHit[];
      results?: SemanticSearchHit[];
      mode?: string;
      query?: string;
    }>(`/v1/drives/${encodeURIComponent(driveId)}/files/semantic-search`, {
      method: "POST",
      body: JSON.stringify({
        query,
        folder_prefix: folderPrefix || undefined,
        limit: limit ?? 12,
      }),
    });
    return {
      hits: res.hits ?? res.results ?? [],
      mode: res.mode,
      query: res.query ?? query,
    };
  }

  async readMarkdownView(driveId: string, docId: string) {
    const res = await this.request<{
      document_id: string;
      path: string;
      revision: number;
      markdown?: string;
      text?: string;
      extractor?: string;
      cached?: boolean;
    }>(`/v1/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(docId)}/content?view=markdown`);
    return {
      document_id: res.document_id,
      path: res.path,
      revision: res.revision,
      markdown: res.markdown ?? res.text ?? "",
      extractor: res.extractor,
      cached: res.cached,
    };
  }

  getFileDiff(driveId: string, docId: string, fromRev: number, toRev: number) {
    const qs = new URLSearchParams({ from: String(fromRev), to: String(toRev) });
    return this.request<FileDiffResult>(
      `/v1/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(docId)}/diff?${qs}`
    );
  }

  revertFile(driveId: string, docId: string, revision: number, summary?: string) {
    return this.request<{ file: FileEntry; reverted_to: number }>(
      `/v1/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(docId)}/revert`,
      {
        method: "POST",
        body: JSON.stringify({ revision, summary: summary || undefined }),
      }
    );
  }

  /**
   * Fetches raw bytes into a blob: URL for in-page preview. The server serves
   * active types (e.g. SVG/HTML) as application/octet-stream for safety;
   * pass `previewMime` to re-type the blob when it is only rendered in a
   * script-inert context such as <img>.
   */
  async fetchRawBlobUrl(driveId: string, docId: string, revision?: number, previewMime?: string): Promise<string> {
    const qs = new URLSearchParams({ raw: "1" });
    if (revision !== undefined) qs.set("revision", String(revision));
    const headers = new Headers();
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    const res = await fetch(
      `${this.baseUrl}/v1/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(docId)}/content?${qs}`,
      { headers }
    );
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(res.status, data);
    }
    const fetched = await res.blob();
    const blob = previewMime ? new Blob([fetched], { type: previewMime }) : fetched;
    return URL.createObjectURL(blob);
  }

  // --- Drive Snapshots (Time-Travel) ---

  listSnapshots(driveId: string) {
    return this.request<{ snapshots: SnapshotEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/snapshots`
    );
  }

  createSnapshot(driveId: string, body: { name: string; description?: string }) {
    return this.request<{ snapshot: SnapshotEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/snapshots`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  restoreSnapshot(driveId: string, snapId: string) {
    return this.request<{ restored: boolean; restored_files?: number; snapshot?: SnapshotEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/snapshots/${encodeURIComponent(snapId)}/restore`,
      { method: "POST" }
    );
  }

  deleteSnapshot(driveId: string, snapId: string) {
    return this.request<{ deleted: boolean }>(
      `/v1/drives/${encodeURIComponent(driveId)}/snapshots/${encodeURIComponent(snapId)}`,
      { method: "DELETE" }
    );
  }

  // --- Cooperative File Leases ---

  listLeases(driveId: string) {
    return this.request<{ leases: FileLeaseEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/leases`
    );
  }

  acquireLease(driveId: string, body: { path: string; intent?: string; ttl_seconds?: number }) {
    return this.request<{ lease: FileLeaseEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/leases`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  releaseLease(driveId: string, path: string, force = false) {
    const qs = new URLSearchParams({ path });
    if (force) qs.set("force", "true");
    return this.request<{ released: boolean }>(
      `/v1/drives/${encodeURIComponent(driveId)}/leases?${qs}`,
      { method: "DELETE" }
    );
  }

  // --- Signed Folder Webhooks ---

  listWebhooks(driveId: string) {
    return this.request<{ webhooks: WebhookEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/webhooks`
    );
  }

  createWebhook(
    driveId: string,
    body: { name: string; url: string; path_glob?: string; events: string[] }
  ) {
    return this.request<{ webhook: WebhookEntry; secret?: string }>(
      `/v1/drives/${encodeURIComponent(driveId)}/webhooks`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  updateWebhook(
    driveId: string,
    hookId: string,
    body: Partial<{ name: string; url: string; path_glob: string; events: string[]; enabled: boolean }>
  ) {
    return this.request<{ webhook: WebhookEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/webhooks/${encodeURIComponent(hookId)}`,
      { method: "PATCH", body: JSON.stringify(body) }
    );
  }

  deleteWebhook(driveId: string, hookId: string) {
    return this.request<{ deleted: boolean }>(
      `/v1/drives/${encodeURIComponent(driveId)}/webhooks/${encodeURIComponent(hookId)}`,
      { method: "DELETE" }
    );
  }

  testWebhook(driveId: string, hookId: string) {
    return this.request<{ ok: boolean; status: number | null; error: string | null }>(
      `/v1/drives/${encodeURIComponent(driveId)}/webhooks/${encodeURIComponent(hookId)}/test`,
      { method: "POST" }
    );
  }

  // --- External Share Links & Public File Request Dropboxes ---

  listShares(driveId: string) {
    return this.request<{ shares: ShareLinkEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/shares`
    );
  }

  createShare(
    driveId: string,
    body: {
      kind: "read" | "dropbox";
      document_id?: string | null;
      folder_prefix?: string;
      label?: string;
      password?: string;
      allowed_email_domain?: string;
      ttl_seconds?: number;
      max_uses?: number | null;
    }
  ) {
    return this.request<{ share: ShareLinkEntry; token?: string; url?: string }>(
      `/v1/drives/${encodeURIComponent(driveId)}/shares`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  revokeShare(driveId: string, shareId: string) {
    return this.request<{ revoked: boolean }>(
      `/v1/drives/${encodeURIComponent(driveId)}/shares/${encodeURIComponent(shareId)}`,
      { method: "DELETE" }
    );
  }

  async getPublicShareInfo(token: string): Promise<PublicShareInfo> {
    const res = await fetch(`${this.baseUrl}/s/${encodeURIComponent(token)}/info`);
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiError(res.status, data);
    }
    const info = (data.share ?? data) as PublicShareInfo;
    return info;
  }

  async accessPublicShare(
    token: string,
    body: { password?: string; email?: string; document_id?: string } = {}
  ): Promise<PublicShareAccessResult> {
    const res = await fetch(`${this.baseUrl}/s/${encodeURIComponent(token)}/access`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiError(res.status, data);
    }
    return data as unknown as PublicShareAccessResult;
  }

  uploadToPublicDropbox(
    token: string,
    file: File,
    opts?: {
      password?: string;
      email?: string;
      filename?: string;
      uploader_name?: string;
      onProgress?: (percent: number) => void;
    }
  ): Promise<{ uploaded: boolean; file?: FileEntry; path?: string; size_bytes?: number }> {
    const filename = opts?.filename || file.name;
    const qs = new URLSearchParams({ filename });
    const url = `${this.baseUrl}/s/${encodeURIComponent(token)}/upload?${qs}`;

    if (typeof XMLHttpRequest !== "undefined" && opts?.onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open("POST", url, true);
        xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
        if (opts.password) xhr.setRequestHeader("X-Share-Password", opts.password);
        if (opts.email) xhr.setRequestHeader("X-Share-Email", opts.email);
        if (opts.uploader_name) xhr.setRequestHeader("X-Share-Uploader", opts.uploader_name);

        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable && ev.total > 0) {
            opts.onProgress?.(Math.min(99, Math.round((ev.loaded / ev.total) * 100)));
          }
        };
        xhr.onload = () => {
          let data: Record<string, unknown> = {};
          try {
            data = JSON.parse(xhr.responseText || "{}") as Record<string, unknown>;
          } catch {
            data = {};
          }
          if (xhr.status >= 200 && xhr.status < 300) {
            opts.onProgress?.(100);
            resolve({
              uploaded: true,
              file: data.file as FileEntry | undefined,
              path: (data.path as string | undefined) ?? (data.file as FileEntry | undefined)?.path,
              size_bytes: (data.size_bytes as number | undefined) ?? file.size,
            });
          } else {
            reject(new ApiError(xhr.status, data));
          }
        };
        xhr.onerror = () => {
          reject(new ApiError(0, { error: "network_error", message: "Upload failed due to a network error." }));
        };
        xhr.send(file);
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": file.type || "application/octet-stream",
    };
    if (opts?.password) headers["X-Share-Password"] = opts.password;
    if (opts?.email) headers["X-Share-Email"] = opts.email;
    if (opts?.uploader_name) headers["X-Share-Uploader"] = opts.uploader_name;

    return fetch(url, { method: "POST", headers, body: file }).then(async (res) => {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) throw new ApiError(res.status, data);
      opts?.onProgress?.(100);
      return {
        uploaded: true,
        file: data.file as FileEntry | undefined,
        path: (data.path as string | undefined) ?? (data.file as FileEntry | undefined)?.path,
        size_bytes: (data.size_bytes as number | undefined) ?? file.size,
      };
    });
  }

  // --- Per-Folder ACLs ---

  listAcls(driveId: string) {
    return this.request<{ acls: FolderAclEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/acls`
    );
  }

  createAcl(
    driveId: string,
    body: {
      folder_prefix: string;
      subject_type: "email" | "actor" | "role";
      subject_value: string;
      permission: "deny" | "read" | "read_write" | "admin";
    }
  ) {
    return this.request<{ acl: FolderAclEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/acls`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  deleteAcl(driveId: string, aclId: string) {
    return this.request<{ deleted: boolean }>(
      `/v1/drives/${encodeURIComponent(driveId)}/acls/${encodeURIComponent(aclId)}`,
      { method: "DELETE" }
    );
  }

  // --- Approval Policies & Pending Approvals ---

  listApprovalPolicies(driveId: string) {
    return this.request<{ policies: ApprovalPolicyEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/approval-policies`
    );
  }

  createApprovalPolicy(
    driveId: string,
    body: {
      folder_prefix: string;
      require_on_write?: boolean;
      require_on_bulk_delete?: boolean;
      applies_to?: "sandbox" | "non_admin" | "all";
      enabled?: boolean;
    }
  ) {
    return this.request<{ policy: ApprovalPolicyEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/approval-policies`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  deleteApprovalPolicy(driveId: string, policyId: string) {
    return this.request<{ deleted: boolean }>(
      `/v1/drives/${encodeURIComponent(driveId)}/approval-policies/${encodeURIComponent(policyId)}`,
      { method: "DELETE" }
    );
  }

  listApprovals(status?: "pending" | "approved" | "rejected" | "all", driveId?: string) {
    const qs = new URLSearchParams();
    if (status && status !== "all") qs.set("status", status);
    if (driveId) qs.set("drive_id", driveId);
    const suffix = qs.toString() ? `?${qs}` : "";
    return this.request<{ approvals: PendingApprovalEntry[] }>(`/v1/approvals${suffix}`);
  }

  approveChange(id: string) {
    return this.request<{ approved: boolean; approval?: PendingApprovalEntry; file?: FileEntry }>(
      `/v1/approvals/${encodeURIComponent(id)}/approve`,
      { method: "POST" }
    );
  }

  rejectChange(id: string, reason?: string) {
    return this.request<{ rejected: boolean; approval?: PendingApprovalEntry }>(
      `/v1/approvals/${encodeURIComponent(id)}/reject`,
      { method: "POST", body: JSON.stringify(reason ? { reason } : {}) }
    );
  }

  // --- Drive Retention, Quota & Secrets Guardrail Policy ---

  getDrivePolicy(driveId: string) {
    return this.request<{ policy: DrivePolicyConfig }>(
      `/v1/drives/${encodeURIComponent(driveId)}/policy`
    );
  }

  updateDrivePolicy(driveId: string, body: Partial<Omit<DrivePolicyConfig, "drive_id">>) {
    return this.request<{ policy: DrivePolicyConfig }>(
      `/v1/drives/${encodeURIComponent(driveId)}/policy`,
      { method: "PUT", body: JSON.stringify(body) }
    );
  }

  // --- Audit Logs & Compliance Export ---

  async listAuditLogs(filters?: AuditLogFilters) {
    const qs = new URLSearchParams();
    if (filters?.actor) qs.set("actor", filters.actor);
    if (filters?.action) qs.set("action", filters.action);
    if (filters?.drive_id) qs.set("drive_id", filters.drive_id);
    if (filters?.limit) qs.set("limit", String(filters.limit));
    if (filters?.since) qs.set("since", filters.since);
    const suffix = qs.toString() ? `?${qs}` : "";
    const res = await this.request<{
      events?: AuditEventEntry[];
      audit_logs?: AuditEventEntry[];
      logs?: AuditEventEntry[];
      total?: number;
    }>(`/v1/audit-logs${suffix}`);
    return {
      events: res.events ?? res.audit_logs ?? res.logs ?? [],
      total: res.total,
    };
  }

  exportAuditLogsUrl(format: "csv" | "json", filters?: AuditLogFilters): string {
    const qs = new URLSearchParams({ format });
    if (filters?.actor) qs.set("actor", filters.actor);
    if (filters?.action) qs.set("action", filters.action);
    if (filters?.drive_id) qs.set("drive_id", filters.drive_id);
    if (filters?.limit) qs.set("limit", String(filters.limit));
    if (filters?.since) qs.set("since", filters.since);
    return `${this.baseUrl}/v1/audit-logs/export?${qs}`;
  }

  async downloadAuditLogs(format: "csv" | "json", filters?: AuditLogFilters): Promise<void> {
    const url = this.exportAuditLogsUrl(format, filters);
    const headers = new Headers();
    if (this.token) {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    const res = await fetch(url, { headers });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      throw new ApiError(res.status, data);
    }
    const blob = await res.blob();
    const objUrl = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().slice(0, 10);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = `opendrive-audit-log-${stamp}.${format}`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(objUrl), 2000);
  }

  // --- Network / Zero Trust Auto-Detect ---

  detectNetworkAuth() {
    return this.request<NetworkDetectResult>("/v1/network-auth/detect");
  }

  // --- Cloudflare Artifacts (Git-Native Drives & Agent Forks) ---

  async listArtifactRepos() {
    const res = await this.request<{
      repos?: ArtifactRepoEntry[];
      repositories?: ArtifactRepoEntry[];
      binding_available?: boolean;
    }>("/v1/artifacts/repos");
    return {
      repos: res.repos ?? res.repositories ?? [],
      binding_available: res.binding_available,
    };
  }

  createArtifactRepo(body: {
    name: string;
    description?: string;
    default_branch?: string;
    drive_id?: string | null;
  }) {
    return this.request<{
      repo: ArtifactRepoEntry;
      remote?: string;
      token?: string;
      expires_at?: string;
    }>("/v1/artifacts/repos", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  importArtifactRepo(body: {
    name: string;
    url: string;
    description?: string;
    drive_id?: string | null;
    token?: string;
  }) {
    return this.request<{
      repo: ArtifactRepoEntry;
      remote?: string;
    }>("/v1/artifacts/repos/import", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  getArtifactRepo(name: string) {
    return this.request<{
      repo: ArtifactRepoEntry;
      remote?: string;
      commits?: ArtifactCommitEntry[];
      tokens?: ArtifactTokenInfo[];
      branches?: string[];
    }>(`/v1/artifacts/repos/${encodeURIComponent(name)}`);
  }

  async getArtifactTree(name: string, ref?: string, path?: string) {
    const qs = new URLSearchParams();
    if (ref) qs.set("ref", ref);
    if (path) qs.set("path", path);
    const suffix = qs.toString() ? `?${qs}` : "";
    const res = await this.request<{
      entries?: ArtifactTreeEntry[];
      tree?: ArtifactTreeEntry[];
      ref?: string;
      path?: string;
    }>(`/v1/artifacts/repos/${encodeURIComponent(name)}/tree${suffix}`);
    return {
      entries: res.entries ?? res.tree ?? [],
      ref: res.ref ?? ref,
      path: res.path ?? path ?? "",
    };
  }

  async getArtifactFile(name: string, path: string, ref?: string) {
    const qs = new URLSearchParams({ path });
    if (ref) qs.set("ref", ref);
    const res = await this.request<{
      path?: string;
      ref?: string;
      content?: string;
      text?: string;
      size?: number;
      binary?: boolean;
    }>(`/v1/artifacts/repos/${encodeURIComponent(name)}/file?${qs}`);
    return {
      path: res.path ?? path,
      ref: res.ref ?? ref,
      content: res.content ?? res.text ?? "",
      size: res.size,
      binary: res.binary,
    };
  }

  createArtifactToken(
    name: string,
    body: { scope?: "read" | "write"; ttl_seconds?: number } = {}
  ) {
    return this.request<{
      token: string;
      token_info?: ArtifactTokenInfo;
      id?: string;
      scope?: "read" | "write";
      expiresAt?: string;
      expires_at?: string;
      remote?: string;
      clone_url?: string;
    }>(`/v1/artifacts/repos/${encodeURIComponent(name)}/tokens`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  revokeArtifactToken(name: string, tokenId: string) {
    return this.request<{ revoked: boolean }>(
      `/v1/artifacts/repos/${encodeURIComponent(name)}/tokens/${encodeURIComponent(tokenId)}`,
      { method: "DELETE" }
    );
  }

  forkArtifactRepo(
    name: string,
    body: {
      fork_name?: string;
      title?: string;
      description?: string;
      drive_id?: string | null;
      ttl_seconds?: number;
      create_proposal?: boolean;
    } = {}
  ) {
    return this.request<{
      fork: ArtifactRepoEntry;
      proposal?: ArtifactProposalEntry;
      token?: string;
      expires_at?: string;
      remote?: string;
      clone_url?: string;
    }>(`/v1/artifacts/repos/${encodeURIComponent(name)}/fork`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  deleteArtifactRepo(name: string) {
    return this.request<{ deleted: boolean }>(
      `/v1/artifacts/repos/${encodeURIComponent(name)}`,
      { method: "DELETE" }
    );
  }

  // --- Agent PRs & Fork Proposals ---

  async listArtifactProposals(status?: "open" | "merged" | "closed" | "all") {
    const qs = new URLSearchParams();
    if (status && status !== "all") qs.set("status", status);
    const suffix = qs.toString() ? `?${qs}` : "";
    const res = await this.request<{ proposals?: ArtifactProposalEntry[] }>(
      `/v1/artifacts/proposals${suffix}`
    );
    return { proposals: res.proposals ?? [] };
  }

  commentArtifactProposal(id: string, body: { body: string }) {
    return this.request<{
      proposal: ArtifactProposalEntry;
      comment?: { id: string; actor: string; body: string; created_at: string };
    }>(`/v1/artifacts/proposals/${encodeURIComponent(id)}/comments`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  runProposalSandboxCheck(id: string) {
    return this.request<{
      proposal: ArtifactProposalEntry;
      sandbox_status: "passed" | "failed";
      sandbox_output: string;
    }>(`/v1/artifacts/proposals/${encodeURIComponent(id)}/sandbox-check`, {
      method: "POST",
    });
  }

  mergeArtifactProposal(id: string) {
    return this.request<{
      merged: boolean;
      proposal: ArtifactProposalEntry;
      synced_files?: number;
    }>(`/v1/artifacts/proposals/${encodeURIComponent(id)}/merge`, {
      method: "POST",
    });
  }

  closeArtifactProposal(id: string) {
    return this.request<{
      closed: boolean;
      proposal: ArtifactProposalEntry;
    }>(`/v1/artifacts/proposals/${encodeURIComponent(id)}/close`, {
      method: "POST",
    });
  }

  // --- Agent Orientation, Fuzzy Find, Multi-Grep & File Outline ---

  orientDrive(driveId: string, body: { query?: string; limit?: number } = {}) {
    return this.request<OrientResult>(
      `/v1/drives/${encodeURIComponent(driveId)}/orient`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  async fuzzyFindFiles(driveId: string, query: string, limit = 20) {
    const res = await this.request<{ files: FuzzyFileHit[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/find-files`,
      { method: "POST", body: JSON.stringify({query, limit}) }
    );
    return { hits: res.files };
  }

  multiGrep(driveId: string, body: { queries: string[]; path_glob?: string; limit?: number }) {
    return this.request<{
      matches: Array<GrepMatch & {matched_query: string}>;
      files_searched: number;
      truncated: boolean;
    }>(`/v1/drives/${encodeURIComponent(driveId)}/multi-grep`, {
      method: "POST", body: JSON.stringify(body),
    });
  }

  async getFileOutline(driveId: string, docId: string): Promise<FileOutlineResult> {
    const result = await this.request<{
      document_id: string; path: string; outline: Omit<FileOutlineResult, "document_id" | "path">;
    }>(`/v1/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(docId)}/outline`);
    return { document_id: result.document_id, path: result.path, ...result.outline };
  }

  // --- Multiplayer Presence ---

  async listPresence(driveId: string) {
    const res = await this.request<{ presence?: PresenceEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/presence`
    );
    return { presence: res.presence ?? [] };
  }

  updatePresence(
    driveId: string,
    body: { path?: string; line?: number; status?: string; intent?: string }
  ) {
    return this.request<{ presence: PresenceEntry; all?: PresenceEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/presence`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  // --- Line-Anchored Inline Comments ---

  async listComments(driveId: string, path?: string) {
    const qs = new URLSearchParams();
    if (path) qs.set("path", path);
    const suffix = qs.toString() ? `?${qs}` : "";
    const res = await this.request<{
      threads?: CommentThreadEntry[];
      comments?: CommentThreadEntry[];
    }>(`/v1/drives/${encodeURIComponent(driveId)}/comments${suffix}`);
    return { threads: res.threads ?? res.comments ?? [] };
  }

  createCommentThread(
    driveId: string,
    body: {
      path: string;
      start_line: number;
      end_line: number;
      body: string;
      suggested_diff?: string;
    }
  ) {
    return this.request<{ thread: CommentThreadEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/comments`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  replyCommentThread(
    driveId: string,
    threadId: string,
    body: { body: string; suggested_diff?: string }
  ) {
    return this.request<{ thread: CommentThreadEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/comments/${encodeURIComponent(threadId)}/replies`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }

  updateCommentThreadStatus(
    driveId: string,
    threadId: string,
    status: "open" | "resolved"
  ) {
    return this.request<{ thread: CommentThreadEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/comments/${encodeURIComponent(threadId)}`,
      { method: "PATCH", body: JSON.stringify({ status }) }
    );
  }

  // --- Shared Swarm Blackboard ---

  async listBlackboard(driveId: string) {
    const res = await this.request<{ entries?: BlackboardEntry[] }>(
      `/v1/drives/${encodeURIComponent(driveId)}/blackboard`
    );
    return { entries: res.entries ?? [] };
  }

  setBlackboardEntry(
    driveId: string,
    key: string,
    body: { category?: string; value: unknown }
  ) {
    return this.request<{ entry: BlackboardEntry }>(
      `/v1/drives/${encodeURIComponent(driveId)}/blackboard/${encodeURIComponent(key)}`,
      { method: "PUT", body: JSON.stringify(body) }
    );
  }

  deleteBlackboardEntry(driveId: string, key: string) {
    return this.request<{ deleted: boolean }>(
      `/v1/drives/${encodeURIComponent(driveId)}/blackboard/${encodeURIComponent(key)}`,
      { method: "DELETE" }
    );
  }

  // --- Artifacts Git Commits & Drive Sync ---

  syncDriveToArtifact(
    repoName: string,
    body?: { drive_id?: string; message?: string }
  ) {
    return this.request<{
      synced?: boolean;
      commit_sha?: string;
      commit?: string;
      sha?: string;
      hash?: string;
      branch?: string;
      files_synced?: number;
      files_committed?: number;
      file_count?: number;
      skipped_binary?: number;
      message?: string;
      drive_id?: string;
    }>(
      `/v1/artifacts/repos/${encodeURIComponent(repoName)}/sync-drive`,
      { method: "POST", body: JSON.stringify(body ?? {}) }
    );
  }

  commitToArtifact(
    repoName: string,
    body: { message: string; files: Array<{ path: string; content: string }> }
  ) {
    return this.request<{
      committed?: boolean;
      commit_sha?: string;
      commit?: string;
      sha?: string;
      hash?: string;
      branch?: string;
      files_committed?: number;
      file_count?: number;
      message?: string;
    }>(
      `/v1/artifacts/repos/${encodeURIComponent(repoName)}/commit`,
      { method: "POST", body: JSON.stringify(body) }
    );
  }
}
