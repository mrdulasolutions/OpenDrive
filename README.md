# OpenDrive

**OpenDrive** is an open-source shared cloud drive built for **humans and AI tools** to work on the same files together — without overwriting each other, without paying bandwidth fees, and without needing a terminal to get started.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mrdulasolutions/OpenDrive)

### Start in 60 seconds (no coding or terminal needed)
1. Click **Deploy to Cloudflare** above (a free Cloudflare account gives you **10 GB free with \$0 download fees**).
2. Open your new OpenDrive web link and click **Create my drive**.
3. Save your **Recovery Card**, drag in a file, or click **Connect AI** to hook up **Claude Code, Grok Build, Hermes, OpenClaw, OpenCode, OpenWork, OpenAI Codex, or Antigravity** in one click!

> **Zero-CLI setup:** Cloudflare provisions your database (D1), file storage (R2), Git-native storage (Artifacts), live sync engine (Durable Object), and email binding automatically — and OpenDrive self-initializes all D1 tables on the very first visit!
> **Before clicking Deploy:** Make sure **R2** is enabled once in your Cloudflare Dashboard (free 10 GB/mo). If your Cloudflare account does not have the Artifacts beta enabled yet, remove the 6-line `"artifacts"` block from `wrangler.jsonc` in your fork.

---

## What OpenDrive Can Do

### For AI Agents (Active Agent Workspace)
- **Semantic & Hybrid Search (`POST /files/semantic-search`, MCP `semantic_search`)**: Ask natural-language questions like *"where is our refund policy?"* or *"find experiments about latency"*. Automatically chunks & indexes text on write using built-in hybrid BM25 (works everywhere on Free tier) and automatically upgrades to **Cloudflare Workers AI + Vectorize** RRF fusion when bound.
- **Automatic PDF / Office / Image-to-Markdown (`?view=markdown`)**: Drop PDFs, `.docx`, `.xlsx`, `.pptx`, CSVs, HTML, or screenshots into Finder/Explorer — OpenDrive caches a clean Markdown view (via Workers AI `toMarkdown` when bound, with built-in fallback extractors) so agents can read, search, and cite them instantly.
- **Drive-Level Snapshots & 1-Click Rollback**: Record a point-in-time snapshot of an entire drive with **zero extra R2 storage** before letting an autonomous agent loose. If anything goes sideways, roll the whole drive back in one click.
- **Advisory File Leases & Live Presence**: Short-lived leases inside the `DriveCoordinator` Durable Object (`lease(path, ttl, intent)`) let multi-agent swarms coordinate without thrashing while humans see live *"Claude Code is editing spec.md"* presence pills in the Web Console.
- **Folder Webhooks & Agent Triggers**: Fire HMAC-SHA256 signed webhooks (`X-OpenDrive-Signature`) whenever files change matching a glob like `inbox/**` or `drafts/*.md`.
- **Zero-Install Cloud MCP (`POST /mcp` & `GET /mcp`)**: Works straight over HTTPS with **Claude Code**, **Grok Build** (native 1-click deeplink + `grok mcp add`), **OpenAI Codex**, **Antigravity**, **Hermes Agent**, **OpenClaw**, **OpenCode**, **OpenWork**, any standard MCP client, and a zero-dependency sync/async Python SDK.

### For Humans (Trust, Visibility & Zero-Terminal UX)
- **Visual Diffs & "Review Agent Changes"**: Side-by-side and unified line diffs for any file revision, plus a dedicated feed of recent agent edits with 1-click **View diff** and **Revert**.
- **Rich In-Browser Previews**: Rendered Markdown (with Mermaid diagram preview), searchable & sortable CSV/JSON tables, inline PDF/image/audio/video streaming, plus an **AI Markdown View** tab.
- **Recently Deleted (1-Hour Restore Window)**: Every soft-deleted file stays restorable for 1 hour before automatic Durable Object alarm cleanup (never touching blobs pinned by a drive snapshot).
- **Expiring Share Links & Upload Dropboxes**: Share a 7-day read-only link (optional password or email-domain lock) or create a **File Request Dropbox** so external contractors can upload into one folder without workspace access.
- **No-Terminal Mac & Windows Mounting + Tray Companion**: Download a 1-click double-clickable `.command` (macOS Finder) or `.bat` (Windows `O:` File Explorer) launcher right from the app, or run `opendrive tray` for an auto-mounting menu-bar/system-tray companion with an offline write queue that reconciles via 3-way merge on reconnect.

### For Organizations & Security
- **Audit Log Explorer & Export**: Filter every read, write, share, key rotation, and approval by user, AI token, drive, or action — and export to **CSV** or **JSON** in one click.
- **Per-Drive / Per-Folder ACLs & Approval Gates**: Set folder-level permissions (`deny`, `read`, `read_write`, `admin`) and require human approval before AI agents can land edits in sensitive folders like `policies/`.
- **Secrets & PII Guardrails on Write**: Scans uploads and edits for leaked AWS, GitHub, OpenAI/Anthropic, Stripe, Slack, OpenDrive, or PEM private keys (`off`, `warn`, or `block` per drive).
- **Revision Retention & Storage Quotas**: Cap per-drive storage quotas and prune old revisions automatically (while always preserving revisions pinned by snapshots).
- **KISS Invites, White-Labeling & Zero Trust**: Share 1-click 48-hour invite links in chat with zero DNS setup (or enable optional Cloudflare Email Service), upload your own logo & brand color, and enable Cloudflare Access or Tailscale with live header auto-detection.

---

## Supported File Types, Limits & Cloudflare Costs

### File Types
- **Store, Download & Stream Anything**: Every file is stored as raw bytes in Cloudflare R2 — code, Markdown, images, PDFs, MP4/WebM videos, audio, ZIPs, Parquet datasets, SQLite databases, and more.
- **Smart Text & Code Editing**: 35+ text and code formats support in-browser editing, line-range reads, full-text `grep`, hybrid semantic search, and automatic **3-way line merging** on concurrent edits.
- **Large Files (Up to 5 TiB)**: Files over 12 MB stream automatically in 16 MB chunks via native R2 Multipart Uploads (`/v1/drives/:id/uploads/*`), bypassing Cloudflare Workers' 100 MB request cap.

### Estimated Cloudflare Costs (`$0` Download / Egress)
| Resource | Free Tier (`$0/mo`) | Workers Paid (`$5/mo` base) |
| :--- | :--- | :--- |
| **R2 Storage** | 10 GB/mo, 1M writes, 10M reads, **$0 egress** | Beyond 10 GB free: **$0.015–$0.0185/GB-mo**, **$0 egress** |
| **D1 Metadata** | 500 MB/DB, 5M row reads/day, 100k writes/day | 10 GB/DB (5 GB incl.), 25B reads/mo |
| **Durable Objects (SQLite)** | 100k reqs/day, 5 GB storage | 1M reqs + 400k GB-s/mo incl. |

---

<details>
<summary><strong>For Developers: Local Development, Go CLI, Tray Companion & Python SDK</strong></summary>

### 1. Run Locally
```bash
cd web && npm install && npm run build
cd ../worker && npm install && npm run typegen && npm run db:migrate:local
npm run dev
```
Open **http://127.0.0.1:8787** in your browser.

### 2. Build & Use the Go CLI + Tray Companion
```bash
cd cli && go build -o ./bin/opendrive ./cmd/opendrive

# Bootstrap & save credentials
./bin/opendrive bootstrap --url http://127.0.0.1:8787

# Search semantically, snapshot, lease, and edit
./bin/opendrive search "refund policy"
./bin/opendrive snapshot create --name "Before agent refactor"
./bin/opendrive lease acquire docs/spec.md --intent "Updating pricing" --ttl 120

# Mount natively (macOS/Linux loopback NFSv3; Windows loopback WebDAV — no kernel drivers)
./bin/opendrive mount default --at ~/OpenDrive/Shared --open
# Or start the menu-bar/tray companion with offline write queue & auto-mount on login:
./bin/opendrive tray --drive default --open
./bin/opendrive tray install-autostart --drive default
```

### 3. Optional Workers AI + Vectorize Bindings
Uncomment/add `ai` and `vectorize` bindings in `wrangler.jsonc` to automatically upgrade `?view=markdown` to Workers AI `toMarkdown` OCR and semantic search to `@cf/baai/bge-base-en-v1.5` + Vectorize dense fusion. Without them, OpenDrive automatically uses built-in Markdown extractors and D1 BM25 hybrid search.

### 4. Python SDK (Zero Dependencies)
```python
from opendrive import OpenDrive

with OpenDrive(base_url="http://127.0.0.1:8787", api_key="od_key_...") as client:
    files = client.files.glob("docs/**/*.md").files
    doc = client.files.read(files[0].document_id, start_line=1, line_count=40)
    print(doc.text)
```

</details>

## License

MIT
