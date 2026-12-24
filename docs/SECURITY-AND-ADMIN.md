# Security, Governance & Zero Trust

OpenDrive includes defense-in-depth security controls designed for teams sharing live files with both humans and autonomous AI agents.

## 1. Scoped Temporary Passes (`od_sbx_...`) & Protected Agent Paths
- Temporary passes expire automatically (5 minutes to 12 hours), lock to one drive + optional folder prefix, and restrict to `read` or `read_write`.
- **Protected Agent Instruction Paths**: Sandboxed passes are strictly blocked from modifying agent rules or CI workflows at **any** directory depth:
  - `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CODEX.md`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `.aider.conf.yml`
  - `.grok/`, `.cursor/`, `.claude/`, `.gemini/`, `.codex/`, `.hermes/`, `.openclaw/`, `.opencode/`, `.github/workflows/`, `.github/copilot-instructions.md`

## 2. 1-Click Key Rotation & Emergency Lockdown
- **Rotate any key**: `POST /v1/keys/:id/rotate` revokes the old key and mints a fresh replacement with the same role atomically (and swaps the active browser session if you rotate your own key).
- **Drive lockdown**: `POST /v1/drives/:id/lockdown` immediately revokes all active temporary passes on a drive.
- **Workspace emergency lockdown**: `POST /v1/security/lockdown` revokes every API key and temporary pass across the workspace, rotates any Tailscale proxy secret, and issues one brand-new Admin key.

## 3. Cloudflare Zero Trust (Access) & Tailscale
Configure under **Settings → Network & Zero Trust** (includes a live **Check my lock** header detector via `GET /v1/network-auth/detect`):
- **Cloudflare Access**: Cryptographically verifies `Cf-Access-Jwt-Assertion` / `CF_Authorization` JWTs using Web Crypto against `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` with strict `alg` pinning (`RS256`, `ES256`, `ES384`), required `exp`, and SSRF-validated team domains.
  - For CLI, mounts, and headless agents behind Service Auth policies, export `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`.
- **Tailscale**:
  - **OIDC (`tsidp`)** *(recommended for Workers)*: Verifies signed JWTs from your Tailscale HTTPS OIDC issuer (SSRF-validated).
  - **Proxy + Shared Secret**: Never trusts raw `Tailscale-User-Login` headers from the open internet — requires constant-time verified `X-OpenDrive-Proxy-Secret`.

## 4. Per-Folder ACLs, Approval Gates & Secrets Guardrails
Configure under **Settings → Policies & ACLs**:
- **Per-Folder ACLs**: Longest-prefix rules per drive (`deny`, `read`, `read_write`, `admin`) targeting a specific email, actor, or role.
- **Human-in-the-Loop Approval Gates**: Require approval when sandboxed agents (or non-admins) write or bulk-delete inside protected folders like `policies/`. Proposed changes stage safely in R2 (`202 pending_approval`) and appear in **Reviews & diffs** with a side-by-side visual diff and 1-click **Approve** / **Reject**.
- **Secrets & PII Guardrails**: Scans text writes for AWS keys, GitHub tokens, OpenAI/Anthropic keys, Stripe live keys, Slack tokens, OpenDrive keys, PEM private keys, hardcoded `.env` secrets, and SSNs (`off`, `warn`, or `block` per drive).

## 5. Revision Retention, Storage Quotas, Webhooks & Audit Log
- **Revision Retention & Quotas**: Cap per-drive `storage_quota_bytes` (`413 quota_exceeded`) and auto-prune revisions older than `retention_days` or beyond `max_revisions` while preserving revisions pinned by `drive_snapshots`.
- **Signed Folder Webhooks**: `HMAC-SHA256` (`X-OpenDrive-Signature: sha256=...`) with glob path filters and SSRF URL blocking (HTTPS only, blocks localhost/private/metadata IPs).
- **Audit Log Explorer & Export**: Filter `GET /v1/audit-logs` by actor, action, or drive, and export to CSV or JSON under **Settings → Audit log**.
- **Expiring Share Links & Upload Dropboxes**: Single-purpose `/s/:token` links with expiration, optional password, email-domain restriction, and max-use cap.
