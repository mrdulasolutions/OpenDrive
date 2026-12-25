# AI Agents, MCP Server, Fast Search & Python SDK

OpenDrive gives your agents a shared drive. An agent on your laptop can write a plan, a cloud agent can use it to draft a report, and you can edit that report in your usual app. The files stay on the drive when a chat ends or a cloud job stops.

[Try a handoff between two agents](../README.md#try-a-handoff) · [Mount a drive on your computer](DESKTOP-AND-CLI.md)

## Web apps

Open **Connect AI → Web apps** in OpenDrive. Pick your app, a drive and an optional folder. Start with **Read only**. Choose **Read & edit** if the app needs to change or delete files. Pick **1h**, **4h**, **12h** or **No time limit**.

Click **Copy URL**. Add a connector named OpenDrive in your AI app. Paste the server URL there and choose OAuth. The URL ends in `/mcp/web`. It contains no key. Keep your recovery card, keys and passes out of chat.

| Web app | Where to add the URL |
| --- | --- |
| [ChatGPT](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) | **Plugins → + → Add custom MCP server**. Create the plugin, install it and select it with **@** in a chat. Older layouts use **Settings → Apps → Create**. |
| [Claude](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) | **Connectors → Add → Custom → Web**. Choose OAuth and connect. |
| [Grok](https://docs.grok.com/grok/connectors) | **Connectors → New Connector → Custom**. Add the server and connect. |
| Other web apps | Look for a custom remote MCP server with Streamable HTTP, OAuth and an HTTPS callback. |

When OpenDrive opens, sign in if needed. Review the site, drive, folder and time limit before you click **Allow access**. If the settings did not carry over from your first tab, choose them here. Ask your AI to list the files you shared. Some plans require an admin to add a connector.

Each approval makes a new pass. To give the same app less access, turn off the old pass as well. Check the folder, date and name of the person who shared it. If the app asks for file access without renewal, the connection lasts 15 minutes.

Web apps need a public HTTPS address. They can use the file tools their pass allows. They cannot issue passes, manage the workspace or use the whole drive as a resource. To disconnect, open **Settings → Security & keys** in OpenDrive. Find the site under **AI and sandbox passes** and click **Turn off**. The app may still have copies of files it already read.

## Developer tools

Open **Connect AI → Developer tools**. Clients that accept a bearer token can connect over HTTPS to `POST <your-url>/mcp` (with discovery at `GET <your-url>/mcp`), or locally via `opendrive mcp`:

- **Claude Code** (`claude mcp add --transport http opendrive ...`)
- **Grok Build** (`mcp.json` or `grok mcp add`)
- **OpenAI Codex** (`codex mcp add ... --bearer-token-env-var OPENDRIVE_API_KEY` or `~/.codex/config.toml`)
- **Antigravity** (`mcp_config.json` with `serverUrl`)
- **Hermes Agent** (`~/.hermes/config.yaml` + `/reload-mcp` or `hermes mcp add`)
- **OpenClaw** (`openclaw mcp add ... --transport streamable-http` or `mcp.servers` JSON)
- **OpenCode & OpenWork** (`opencode mcp add` or `opencode.json` with `"type": "remote", "oauth": false`)
- **Any MCP Client** (VS Code Copilot, Windsurf, Cline, Zed, Claude Desktop)

Use a pass for just the folder you need. **Copy** and **Download** include the hidden key in the setup file or command. Keep that file private. Once you finish setup, use **Copy check prompt** to test your connection in a chat. This prompt has no key.

## MCP Tools (33 Tools) & Live MCP Resources

### Live MCP Resources (`resources/list`, `resources/read`)
- `opendrive://drive/map` — Live folder tree, hot frecency files, active leases, and presence.
- `opendrive://drive/agents-guide` — Automatic `AGENTS.md` conventions plus shared Swarm Blackboard entries.

### Speed & `fff`-Style Edge Search Tools (Zero R2 Subrequests)
- `orient` — 1-shot workspace orientation combining fuzzy file matches, `multi_grep`, hot frecency files, active leases, live presence, blackboard memory, and recent events.
- `find_files` — Typo-tolerant fuzzy file finder ranked by frecency and dirty status (e.g. `netAuth` → `network-auth.ts`).
- `multi_grep` — Multi-pattern OR-search over DO SQLite FTS5 + `<64 KB` hot text cache with enclosing section/function context and `max_tokens` budgeting.
- `outline` — Structural skeleton (Markdown headings, TS/JS/Python/Go symbols with exact line numbers, or CSV/JSON schema + sample rows).
- `read_batch` — Read up to 20 file/line-range slices in one call with shared `max_tokens` budgeting.
- `apply_changeset` checks up to 20 changes before it starts. Send one change per file. If another writer changes a file during the save, check `applied` and `results` before retrying. Earlier changes may already be saved.

### Core File, Semantic & Markdown Tools
- `list_drives`, `list_files`, `glob_files`, `grep_files` (with `max_tokens`)
- `read_file` — Supports line ranges (`start_line`, `line_count`), `max_tokens`, and `view: "markdown"` (built-in zero-API-key native ZIP/OOXML `.docx`/`.xlsx`/`.pptx` + PDF `/FlateDecode` + HTML/CSV/JSON Markdown extraction right in the Worker, with optional Workers AI `toMarkdown` upgrade for OCR/scans)
- `write_file`, `edit_file`, `delete_file`, `restore_file`, `list_revisions`
- `semantic_search` — Hybrid BM25 + optional Cloudflare Workers AI (`@cf/baai/bge-base-en-v1.5`) & Vectorize Reciprocal Rank Fusion (RRF)

### Snapshots, Multiplayer & Artifacts Tools
- `create_snapshot`, `list_snapshots`, `restore_snapshot`
- `acquire_lease`, `release_lease`, `list_leases`, `update_presence`
- `list_comments`, `reply_comment`
- `blackboard_get`, `blackboard_set`
- `artifact_list_repos`, `artifact_fork`, `artifact_commit`, `artifact_sync_drive`
- `create_sandbox_token`

## Zero-Dependency Python SDK (Sync & Async)

Install or add `sdk/python` to `PYTHONPATH` (pure Python stdlib, zero third-party runtime dependencies):

```python
from opendrive import OpenDrive

with OpenDrive(base_url="https://your-opendrive.workers.dev", api_key="od_key_...") as client:
    # 1-shot orientation
    info = client.files.orient(query="refund", symbols=["SLA", "pricing"])

    # Fuzzy find, outline, semantic search & PDF/CSV Markdown view
    hits = client.files.find_files("rfndPol")
    sem = client.files.semantic_search("where is our refund policy?")
    md = client.files.read_markdown("reports/q4.pdf")

    # Drive snapshot before autonomous edits
    snap = client.snapshots.create("Before refactor")

    # Advisory lease + shared blackboard
    client.leases.acquire("docs/spec.md", intent="Updating SLA", ttl_seconds=120)
    client.blackboard.set("pricing_decision", {"tier": "pro"}, category="decision")

    # Cloudflare Artifacts fork & Agent PR
    fork = client.artifacts.fork("main-repo", title="Refactor pricing module")
    client.artifacts.run_sandbox_check(fork.proposal.id)
```

Every resource (`files`, `drives`, `sandbox_tokens`, `snapshots`, `leases`, `artifacts`, `blackboard`, `comments`, `shares`, `audit`) is also available asynchronously via `AsyncOpenDrive`.
