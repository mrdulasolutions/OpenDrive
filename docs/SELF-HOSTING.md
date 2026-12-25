# Self-Hosting, Local Development, Limits & Costs

## 1. One-Click Deploy to Cloudflare (Recommended)

Click **Deploy to Cloudflare** in the root [README.md](../README.md).
- Cloudflare forks `mrdulasolutions/OpenDrive` into your GitHub account, connects **Workers Builds** to that fork, and provisions **D1**, **Workers KV** for OAuth, **R2**, **Durable Objects**, **Workers Static Assets**, **Email Service**, and **Artifacts** (`namespace: "default"`).
- On the very first request to your deployed Worker, `worker/src/schema-init.ts` automatically creates all D1 tables (`0001`–`0010`) if they don't exist yet — zero CLI commands required.
- Keep the `OAUTH_KV` and `OAUTH_LIMIT` bindings in your deployment. The limiter allows 60 requests per minute for each IP and endpoint at each Cloudflare location for registration and authorization. The Worker stores a hash of each consent decision in D1 for one hour so only one decision can succeed. It removes expired entries on the next decision.
- **Prerequisites**:
  1. Enable **R2** once in the Cloudflare Dashboard (includes 10 GB free/month with \$0 egress).
  2. If your account does not yet have Cloudflare Artifacts enabled, remove the 6-line `"artifacts"` block from root `wrangler.jsonc` in your fork — all other features run normally.
  3. Optional automatic invite emails: turn on **Email → Email Sending** for your domain in the Cloudflare Dashboard (or share 1-click invite links in chat with zero email setup).

## 2. Getting Updates After a 1-Click Deploy

Because Cloudflare connects Workers Builds to **your GitHub fork**, upstream commits pushed to `mrdulasolutions/OpenDrive` will **never** overwrite your live instance unexpectedly.

### Option A: 2-Click Update in GitHub (Recommended)
1. Open your forked `OpenDrive` repository on GitHub.
2. Click **Sync fork** → **Update branch**.
3. Cloudflare Workers Builds detects the new commit on `main` and automatically builds and deploys the update in ~60 seconds.

### Option B: Update via Git CLI
```bash
git remote add upstream https://github.com/mrdulasolutions/OpenDrive.git
git fetch upstream
git merge upstream/main
git push origin main
```

> **Data safety:** Updating only redeploys the Worker and Web Console assets. All files in R2 and metadata/users/keys in D1 remain intact, and `worker/src/schema-init.ts` applies any new idempotent schema additions automatically on boot.

### Web AI connectors

The `OAUTH_KV` binding holds client registrations, approval requests and OAuth grants. [Wrangler can create this namespace](https://developers.cloudflare.com/workers/wrangler/configuration/#automatic-provisioning) on deploy. Keep the same namespace across updates. Each deployment needs its own namespace.

Expose the public HTTPS routes `/mcp/web`, `/oauth/*` and `/.well-known/oauth-*` to web clients. If you use a proxy, preserve the original host and protocol. An extra login page in front of the server can block remote clients. Use [the setup guide](AI-AGENTS.md#web-apps) to connect a chat.

## 3. Local Development

```bash
# 1. Install & build the Web Console
cd web && npm install && npm run build

# 2. Install Worker dependencies, generate types, apply local D1 migrations & start dev server
cd ../worker && npm install && npm run typegen && npm run db:migrate:local
npm run dev
```

Open **http://127.0.0.1:8787** in your browser. Local development runs the full Cloudflare stack locally (D1, R2, SQLite Durable Objects, Email stub, and local Artifacts simulator via `remote: false`).

### Check a release locally

Use Node.js 24. These commands run the API and browser tests in separate local databases. They leave your normal development drive alone. The browser uses simulated security keys and a local OAuth client. The test intercepts the web app callback locally. It uses no external AI account and sends no email.

```bash
# From the repository root
npm --prefix worker ci
npm --prefix web ci
npm --prefix web run build
npm --prefix scripts install --no-save --package-lock=false playwright@1.66.1 wrangler@4.158.0
scripts/node_modules/.bin/playwright install chromium
bash scripts/check-local.sh
```

## 4. Manual Production Deploy

```bash
npm run deploy
```

Runs `npm run build && npx wrangler d1 migrations apply DB --remote && npx wrangler deploy`.

## 5. Optional Workers AI & Vectorize Upgrades

OpenDrive works out of the box on Cloudflare's Free plan using built-in Markdown extractors and D1 BM25 + DO FTS5 hybrid search. To upgrade to GPU-powered OCR/PDF extraction (`toMarkdown`) and dense vector retrieval (`@cf/baai/bge-base-en-v1.5` + Vectorize RRF), add these optional bindings to `wrangler.jsonc`:

```jsonc
"ai": { "binding": "AI" },
"vectorize": [{ "binding": "VECTORIZE", "index_name": "opendrive-search" }]
```

## 6. Supported File Types & Limits

- **Store, Download & Stream Anything**: Any binary or text format stored as raw bytes in R2.
- **Smart Text & Code Editing**: 35+ text/code formats support in-browser editing, line-range reads, outline skeletons, `fff` edge search, and automatic 3-way line merge.
- **Limits & Safeguards**:

| Limit | Default Value | Notes |
| :--- | :--- | :--- |
| **Max single file size** | **Up to 5 TiB** (R2 max) | Files > 12 MB stream automatically in 16 MB chunks via R2 Multipart Uploads (`/v1/drives/:id/uploads/*`). |
| **Max file count** | **100k+ (Free) / Millions (Paid)** | Bounded only by D1 metadata size (500 MB Free / 10 GB Paid). |
| **In-Worker Git sync limit** | **5 MB per file** | Larger files automatically commit as `*.r2-pointer.json` hybrid stubs. |
| **Inline grep file size** | **2 MB per text file** | Configurable via `MAX_INLINE_GREP_BYTES`. |
| **Trash restore window** | **1 hour (3600s)** | Configurable via `RESTORE_WINDOW_SECONDS`. |
| **Bulk delete safeguard** | **10+ files** | Configurable via `BULK_DELETE_SAFEGUARD_THRESHOLD`. |
| **White-label logo upload** | **2 MB** | PNG, JPEG, WebP, or sanitized SVG. |

## 7. Estimated Cloudflare Costs (`$0` Egress)

| Resource | Free Tier (`$0/mo`) | Workers Paid (`$5/mo` base) |
| :--- | :--- | :--- |
| **R2 Storage** | 10 GB/mo, 1M writes, 10M reads, **\$0 egress** | Beyond 10 GB: **\$0.015–\$0.0185/GB-mo**, **\$0 egress** |
| **D1 Metadata** | 500 MB/DB, 5M reads/day, 100k writes/day | 10 GB/DB (5 GB incl., then \$0.75/GB-mo) |
| **Durable Objects (SQLite)** | 100k reqs/day, 5 GB storage | 1M reqs + 400k GB-s/mo incl. |

## 8. Running Tests & Live E2E Smoke Suite

```bash
# Worker unit tests & typecheck
cd worker && npm run typecheck && npm test

# Web Console build
cd web && npm run build

# Go CLI vet & race tests
cd cli && go vet ./... && go test -race ./...

# Python SDK unit tests
PYTHONPATH=sdk/python python3 -m unittest discover -s sdk/python/tests -v

# Live end-to-end smoke test against http://127.0.0.1:8787
OPENDRIVE_API_KEY="od_key_..." node scripts/e2e-smoke.mjs
```
