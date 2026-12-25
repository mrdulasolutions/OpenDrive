# OpenDrive

**A free, private cloud drive where your team and AI tools can work on the same files together.**

OpenDrive is like Google Drive or Dropbox — except **you own it**, it runs on your own Cloudflare account for **\$0/month to start**, and your AI helpers can read, search, and edit files right beside you without overwriting your work.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/mrdulasolutions/OpenDrive)

---

## Start in 3 easy steps (no coding needed)

1. **Click "Deploy to Cloudflare" above.**
   Cloudflare sets up your private drive for you in about a minute. *(Tip: make sure R2 storage is turned on once in your Cloudflare dashboard — it includes 10 GB free.)*
2. **Open your new link and click "Create my drive."**
   Give your team and your first folder a name, then click **Save recovery card** so you can sign back in on any device in 1 click. *(Click **Sign out** in the lower-left sidebar anytime to wipe your key cleanly from a browser; uncheck "Keep me signed in" on shared computers.)*
3. **Drop in a file — or click "Connect AI."**
   Drag files straight into your browser, pin your drive to Mac Finder or Windows File Explorer, or hook up your favorite AI tool in one click.

## How updates work after 1-click deploy

When you click **Deploy to Cloudflare**, Cloudflare creates a fork (your own copy) of `mrdulasolutions/OpenDrive` in your GitHub account and connects **Cloudflare Workers Builds** to your fork.

- **No surprise changes:** Updates we push to `mrdulasolutions/OpenDrive` do **not** automatically overwrite your live drive. You decide when to update.
- **Update in 2 clicks whenever you want:**
  1. Open your forked `OpenDrive` repository in your GitHub account.
  2. Click **Sync fork** → **Update branch**.
  3. Cloudflare Workers Builds automatically rebuilds and deploys the latest version to your live URL in about 60 seconds.
- **Your files and keys stay safe:** Updating only replaces the app code — all of your files (R2), folders, users, keys, and settings (D1) stay untouched, and any new database tables are added automatically on the next load.

---

## What you can do with OpenDrive

### Work side by side with your AI tools
Connect **Claude Code**, **Grok Build**, **Hermes**, **OpenClaw**, **OpenCode**, **OpenWork**, **OpenAI Codex**, **Antigravity**, or **Python** in seconds — right from the **Connect AI** page.
- **No complicated setup:** Click **Mint pass & fill setup** to make a temporary pass that expires on its own (1h, 4h, or 12h), or paste one message so your AI sets itself up for you.
- **Safe by default:** You can lock an AI to **Read only** or **one folder**, and important instruction files (`CLAUDE.md`, `AGENTS.md`, `.grok/`, etc.) are always protected.
- **Reads Word, Excel, PowerPoint & PDFs for free:** Drop in `.docx`, `.xlsx`, `.pptx`, or `.pdf` files and OpenDrive automatically turns them into clean **AI Markdown** right inside your Cloudflare Worker — zero extra API keys or paid add-ons required.
- **Watch it live:** See which AI is editing a file right now, click **Follow** to jump along with it, or leave `@claude` / `@grok` comments on specific lines.

### Open your drive on Mac or Windows
- **Mac** · [Download OpenDrive for Mac](https://github.com/mrdulasolutions/OpenDrive/releases/latest/download/OpenDrive-Mac.zip) and open the app once. Click **Open in Finder** beside your drive name in the web console. Eject the drive under **Locations** to disconnect. Version 1.1 and later update automatically after you eject all drives.
- **Windows** · Choose **Mount drive → Windows** for File Explorer setup.
- **Doesn't fill up your hard drive:** Files only download when you open them.

### Never lose your work
- **Automatic combining:** If you and an AI edit different parts of the same note at the same time, OpenDrive blends both edits cleanly. If you touch the exact same line, it saves a backup copy so nothing disappears.
- **1-hour Trash:** Accidentally delete a file? Open **Recently deleted** and bring it back in one click.
- **Whole-drive Snapshots:** Before letting an AI make big edits, click **Create Snapshot**. If you don't like what it changed, one click puts the whole drive back the way it was.
- **Visual Diffs & Approvals:** See exactly what changed line by line, or turn on **Approval Gates** so an AI has to ask before editing important folders.

### Built-in Git folders (Artifacts) for code & projects
Open the **Artifacts** tab in the left sidebar to turn your drive into real Git repositories:
- Sync your drive files into a Git commit in **1 click** (no terminal needed).
- Give each AI its own safe copy (**Fork for Agent**) so it can experiment without touching your main files.
- Review its changes in **Agent PRs**, run a safety check, leave comments, and click **Merge to Drive** when it looks good.

### Share files & customize your drive
- **Expiring links & upload dropboxes:** Send a 7-day link (with an optional password) so someone can view a file — or make an upload link so a friend or contractor can drop files into one folder without seeing the rest of your drive.
- **Invite friends in 1 click:** Share a 48-hour invite link in iMessage, Slack, or Discord (zero email setup required — or turn on automatic invite emails later if you own a domain).
- **Make it look like yours:** Upload your own logo, rename the app, and pick your favorite color under **Settings → Branding & logo**.
- **Preview files right in the browser:** Read formatted Markdown, search and sort CSV spreadsheets and JSON tables, view PDFs and photos, and play audio or video without downloading first.

---

## How much does it cost?

| Usage | Cost on Cloudflare |
| :--- | :--- |
| **Up to 10 GB of files** (most solo users & small teams) | **\$0 / month** |
| **Downloading & streaming files** (even huge videos) | **\$0 forever** (zero bandwidth fees) |
| **More than 10 GB** (e.g., 50 GB team drive) | About **\$5–\$6 / month** total |

You can upload **any file type** — documents, code, PDFs, photos, audio, videos, ZIPs, and huge datasets up to **5 TB** per file.

---

## Deep-dive guides (for developers & admins)

Want all the technical details, API endpoints, CLI commands, and security controls? Check out the guides in `docs/`:

- **[Architecture & Tech Stack](docs/ARCHITECTURE.md)** — How Cloudflare Workers, D1, R2, Durable Objects, Artifacts, and Email Service fit together.
- **[AI Agents, MCP & Fast Search](docs/AI-AGENTS.md)** — All 33 MCP tools, live MCP Resources, `fff`-style edge search, hybrid semantic search, automatic PDF/Office-to-Markdown, multiplayer presence, and the zero-dependency Python SDK.
- **[Desktop Mounting, Tray App & CLI](docs/DESKTOP-AND-CLI.md)** — macOS/Linux NFSv3 & Windows WebDAV mounting (no kernel drivers), Menu-Bar/Tray Companion, offline write queue, and Go CLI reference.
- **[Security, Team Controls & Zero Trust](docs/SECURITY-AND-ADMIN.md)** — Scoped passes, Cloudflare Access, Tailscale, folder ACLs, approval gates, secrets/PII scanning, storage quotas, webhooks, and audit log exports.
- **[Self-Hosting, Limits & Cost Breakdown](docs/SELF-HOSTING.md)** — Running locally, optional Workers AI & Vectorize bindings, rate/size limits, and full Cloudflare pricing tables.

## License

Copyright 2026 MR Dula Enterprise, LLC d/b/a Carolina SI/AI

Licensed under the [Apache License, Version 2.0](LICENSE). See [NOTICE](NOTICE) for attribution.
