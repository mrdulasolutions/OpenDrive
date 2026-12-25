# Security, Governance & Zero Trust

OpenDrive includes defense-in-depth security controls designed for teams sharing live files with both humans and autonomous AI agents.

## 1. Scoped AI passes (`od_sbx_...`) & Protected Agent Paths
- A pass covers one drive or folder with `read` or `read_write` access. Timed passes last 5 minutes to 12 hours. The Connect AI screen starts at 4 hours.
- **No time limit** is opt-in. Sign in with a workspace key or passkey to use it. It stays active after browser sign-out. Turn it off under **Settings → Security & keys**. Revoking or rotating the issuing key also ends new AI passes tied to that key.
- For the API, send `no_expiry: true` without `ttl_seconds` in `POST /v1/sandbox-tokens`. An unlimited pass returns `expires_at: null` and `ttl_seconds: 0`. Omitting both fields still creates a one-hour pass. The MCP tool issues timed passes. Finder uses a 12-hour pass by default. If you select **Reconnect at login on this Mac**, the app stores a drive-only pass in Keychain. After the drive mounts and Keychain and login setup succeed, the server can extend that pass until revoked. Use **Forget** after ejecting, or revoke the **Finder · Saved Mac** pass from the web app.
- Members can list and turn off passes issued by their own key or single sign-on identity. Admins can manage all passes, including older passes with no recorded issuer. Two keys with the same name still have separate access.
- Web apps use OAuth with PKCE. OpenDrive checks the drive pass on each file request and refresh. Apps must request `files` to use file tools. With `files` alone, access lasts up to 15 minutes. Adding `offline_access` lets the app renew while the pass is active. If the app omits the scope field, the approval screen offers both. Older apps with an empty grant may need to reconnect. Dynamic client registrations expire after 90 days of inactivity.
- Each approval creates a separate pass. Review earlier passes for the same site and turn off any you no longer need. Signing out or choosing a narrower folder on a new pass leaves earlier passes active.
- If you ever pasted a key or setup command into chat, rotate that key or turn off the pass. Keep recovery cards and downloaded configs private.
- **Protected Agent Instruction Paths**: Sandboxed passes are strictly blocked from modifying agent rules or CI workflows at **any** directory depth:
  - `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CODEX.md`, `.cursorrules`, `.windsurfrules`, `.clinerules`, `.aider.conf.yml`
  - `.grok/`, `.cursor/`, `.claude/`, `.gemini/`, `.codex/`, `.hermes/`, `.openclaw/`, `.opencode/`, `.github/workflows/`, `.github/copilot-instructions.md`

A folder pass uses the filtered event journal instead of the full live feed. It cannot manage drive snapshots, share links, or the drive-wide blackboard. Drives with folder access rules also use the filtered journal for the web app. The app checks it every five seconds. Live draft sharing is off in that mode.

## 2. 1-Click Key Rotation & Emergency Lockdown
- **Rotate any key**: `POST /v1/keys/:id/rotate` revokes the old key and mints a fresh replacement with the same role atomically (and swaps the active browser session if you rotate your own key).
- **Drive lockdown** with `POST /v1/drives/:id/lockdown` turns off active passes and cancels pending Finder requests. New Finder mounts also end when the key used to connect is revoked or rotated.
- **Workspace emergency lockdown**: `POST /v1/security/lockdown` revokes every API key and drive pass across the workspace, rotates any Tailscale proxy secret, and issues one brand-new Admin key.

Changing a member’s role updates their personal keys and passkeys. New invitations replace old pending links. Membership changes retire passes issued by that member, including Finder passes. Sign in again and reconnect any drives you still need. Separately issued workspace keys have their own lifetime.

### Browser access

- Use a passkey for daily sign-in. Add or remove passkeys after signing in with your recovery card or workspace key. Protect the card like a password.
- Sign-out ends the passkey session on the server and clears this browser’s open tabs. A passkey session lasts up to 12 hours, or 30 days if you select **Keep me signed in**. Sign-out leaves a separate Finder mount connected.
- Send API credentials in the Authorization header. The server no longer accepts a workspace key in a URL. Native downloads and live connections use a single-use ticket that expires in 30 seconds. Reload open consoles after an upgrade.
- Review your hosting provider’s request logs and retention settings. The Worker logs route names. Hosting or proxy logs may separately record URLs containing private links.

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
- **Expiring share links and upload folders** can have a password and a use limit. The optional email field checks the domain someone types. It does not verify mailbox ownership. For sensitive files, invite the person as a member or send a strong link password through a separate channel.
