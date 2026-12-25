import React, { useMemo, useState } from "react";
import {
  IconCheck,
  IconClock,
  IconDownload,
  IconFolder,
  IconKey,
  IconShield,
  IconSparkles,
} from "../icons";
import type { Drive, DriveEvent, FileEntry, OpenDriveApi, SandboxTokenEntry } from "../api";
import {
  LogoAntigravity,
  LogoClaude,
  LogoCloudflare,
  LogoGrokBuild,
  LogoHermes,
  LogoMcpGeneric,
  LogoOpenAI,
  LogoOpenClaw,
  LogoOpenCode,
  LogoOpenWork,
  LogoPython,
} from "./BrandLogos";
import { CopyButton } from "./CopyButton";
import { aiDurations, WebConnect } from "./WebConnect";

interface ConnectAIProps {
  api: OpenDriveApi;
  canEdit: boolean;
  drives: Drive[];
  activeDrive: Drive | undefined;
  files: FileEntry[];
  events: DriveEvent[];
  wsConnected: boolean;
  origin: string;
  apiKey: string;
  brandName: string;
  onSelectDrive: (driveId: string) => void;
  onOpenFileByPath: (path: string) => void;
  onOpenKeysSettings: () => void;
  onNotify: (kind: "success" | "error", msg: string) => void;
}

type ToolId =
  | "claude"
  | "grok"
  | "codex"
  | "antigravity"
  | "hermes"
  | "openclaw"
  | "opencode"
  | "openwork"
  | "mcp"
  | "python";

type SetupMode = "remote" | "cli";
type CredMode = "pass" | "workspace";

interface LiveTestState {
  status: "idle" | "running" | "ok" | "error";
  latencyMs?: number;
  serverName?: string;
  tools?: Array<{ name: string; description: string }>;
  fileCount?: number;
  error?: string;
}


function toBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function downloadTextFile(filename: string, content: string, mime = "application/json") {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function ConnectAI(props: ConnectAIProps) {
  const [web, selectWeb] = useState(true);
  return (
    <div className="page-container connect-ai-page">
      <div className="page-header">
        <div>
          <h1>Connect AI</h1>
          <p className="page-subtitle">Share files with an AI in your browser, editor or terminal.</p>
        </div>
        <div className="segmented-mini" role="group" aria-label="Where you use AI">
          <button type="button" aria-pressed={web} className={web ? "active" : ""} onClick={() => selectWeb(true)}>Web apps</button>
          <button type="button" aria-pressed={!web} className={web ? "" : "active"} onClick={() => selectWeb(false)}>Developer tools</button>
        </div>
      </div>
      {web ? <WebConnect drives={props.drives} activeDrive={props.activeDrive} canEdit={props.canEdit} manage={props.onOpenKeysSettings} />
        : <DeveloperConnect {...props} />}
    </div>
  );
}

function DeveloperConnect({
  api,
  canEdit,
  drives,
  activeDrive,
  files,
  events,
  wsConnected,
  origin,
  apiKey,
  brandName,
  onSelectDrive,
  onOpenFileByPath,
  onOpenKeysSettings,
  onNotify,
}: ConnectAIProps) {
  const [tool, setTool] = useState<ToolId>("claude");
  const [setupMode, setSetupMode] = useState<SetupMode>("remote");
  const [credMode, setCredMode] = useState<CredMode>("pass");
  const [accessLevel, setAccessLevel] = useState<"read" | "read_write">(canEdit ? "read_write" : "read");
  const [ttlSeconds, setTtlSeconds] = useState<number>(14400);
  const [folderPrefix, setFolderPrefix] = useState<string>("");
  const [minting, setMinting] = useState(false);
  const [mintedPass, setMintedPass] = useState<SandboxTokenEntry | null>(null);
  const [revealKey, setRevealKey] = useState(false);
  const [pythonMode, setPythonMode] = useState<"sync" | "async">("sync");
  const [showAgentRules, setShowAgentRules] = useState(false);
  const [showAllTools, setShowAllTools] = useState(false);
  const [liveTest, setLiveTest] = useState<LiveTestState>({ status: "idle" });
  const [openedAt] = useState<number>(() => Date.now());

  const driveSlug = activeDrive?.slug || "default";
  const driveId = activeDrive?.id || "default";
  const driveName = activeDrive?.name || "Shared";
  const appLabel = brandName || "OpenDrive";

  // Derive top-level & nested folders from existing files so users can pick a folder in 1 click
  const existingFolders = useMemo(() => {
    const set = new Set<string>();
    for (const f of files) {
      if (f.deleted_at) continue;
      const parts = f.path.split("/");
      if (parts.length > 1) {
        let cur = "";
        for (let i = 0; i < parts.length - 1; i++) {
          cur = cur ? `${cur}/${parts[i]}` : parts[i];
          set.add(cur);
        }
      }
    }
    return Array.from(set).sort();
  }, [files]);

  const rawActiveSecret =
    credMode === "pass"
      ? mintedPass?.token || ""
      : revealKey
      ? apiKey
      : "";
  const shownSecret = rawActiveSecret || (credMode === "pass" ? "<MINT_OR_PASTE_PASS>" : "<YOUR_WORKSPACE_KEY>");
  const hasRealSecret = Boolean(rawActiveSecret);

  const tools: Array<{
    id: ToolId;
    label: string;
    sub: string;
    badge: string;
    logo: React.ReactNode;
  }> = [
    { id: "claude", label: "Claude Code", sub: "Anthropic CLI", badge: "1-line setup", logo: <LogoClaude size={19} /> },
    { id: "grok", label: "Grok Build", sub: "xAI IDE & CLI", badge: "1-click install", logo: <LogoGrokBuild size={18} /> },
    { id: "codex", label: "Codex", sub: "OpenAI CLI", badge: "1-line setup", logo: <LogoOpenAI size={18} /> },
    { id: "antigravity", label: "Antigravity", sub: "Google agent", badge: "Cloud MCP", logo: <LogoAntigravity size={19} /> },
    { id: "hermes", label: "Hermes", sub: "Nous Research", badge: "YAML / CLI", logo: <LogoHermes size={19} /> },
    { id: "openclaw", label: "OpenClaw", sub: "Agent runtime", badge: "1-line setup", logo: <LogoOpenClaw size={18} /> },
    { id: "opencode", label: "OpenCode", sub: "Open terminal AI", badge: "1-line setup", logo: <LogoOpenCode size={18} /> },
    { id: "openwork", label: "OpenWork", sub: "Team workspace", badge: "Cloud MCP", logo: <LogoOpenWork size={18} /> },
    { id: "mcp", label: "Any MCP", sub: "VS Code, Windsurf…", badge: "Universal", logo: <LogoMcpGeneric size={18} /> },
    { id: "python", label: "Python", sub: "Zero-dep SDK", badge: "Sync + Async", logo: <LogoPython size={19} /> },
  ];

  const activeMeta = tools.find((t) => t.id === tool)!;

  const latestAiEvent = useMemo(() => {
    for (const ev of events) {
      const ts = Date.parse(ev.timestamp);
      if (Number.isFinite(ts) && ts >= openedAt - 2000) {
        if (
          ev.actor.startsWith("sandbox:") ||
          ev.path.toLowerCase().includes("hello-from-ai") ||
          ev.type === "file.created" ||
          ev.type === "file.updated" ||
          ev.type === "file.merged"
        ) {
          return ev;
        }
      }
    }
    return null;
  }, [events, openedAt]);

  async function handleMintPass() {
    setMinting(true);
    try {
      const passName = `${tool}-${driveSlug}`;
      const res = await api.createSandboxToken({
        drive_id: driveId,
        folder_prefix: folderPrefix.trim(),
        name: passName,
        access: accessLevel,
        ttl_seconds: ttlSeconds,
      });
      setMintedPass(res.sandbox_token);
      setCredMode("pass");
      onNotify(
        "success",
        `Ready! Minted a ${accessLevel === "read" ? "read-only" : "read & edit"} pass for ${activeMeta.label}.`
      );
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "Could not create a drive pass.");
    } finally {
      setMinting(false);
    }
  }

  async function handleRevokeMintedPass() {
    if (!mintedPass) return;
    try {
      await api.revokeSandboxToken(mintedPass.id);
      setMintedPass(null);
      onNotify("success", "Drive pass revoked.");
    } catch (err) {
      onNotify("error", err instanceof Error ? err.message : "Could not revoke pass.");
    }
  }

  async function runLiveMcpTest() {
    const testSecret = rawActiveSecret || apiKey;
    if (!testSecret) {
      setLiveTest({ status: "error", error: "No key available to run the check." });
      return;
    }
    setLiveTest({ status: "running" });
    const started = performance.now();
    try {
      const headers = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${testSecret}`,
      };
      const initRes = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "opendrive-console-probe", version: "1.0.0" },
          },
        }),
      });
      if (!initRes.ok) throw new Error(`MCP initialize returned HTTP ${initRes.status}`);
      const initData = (await initRes.json()) as {
        result?: { serverInfo?: { name?: string } };
        error?: { message?: string };
      };
      if (initData.error) throw new Error(initData.error.message || "MCP initialize error");

      const listRes = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      const listData = (await listRes.json()) as {
        result?: { tools?: Array<{ name: string; description: string }> };
      };

      const filesRes = await fetch(`${origin}/mcp`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "list_files", arguments: { drive_id: driveSlug, limit: 100 } },
        }),
      });
      const filesRpc = (await filesRes.json()) as {
        result?: { content?: Array<{ text?: string }>; isError?: boolean };
      };
      let fileCount = 0;
      if (filesRpc.result?.isError) {
        const msg = filesRpc.result.content?.[0]?.text || "Token denied access to this drive.";
        throw new Error(msg);
      }
      const textPayload = filesRpc.result?.content?.[0]?.text;
      if (textPayload) {
        try {
          const parsed = JSON.parse(textPayload) as { files?: unknown[] };
          fileCount = Array.isArray(parsed.files) ? parsed.files.length : 0;
        } catch {
          // ignore
        }
      }

      const latencyMs = Math.max(1, Math.round(performance.now() - started));
      setLiveTest({
        status: "ok",
        latencyMs,
        serverName: initData.result?.serverInfo?.name || "opendrive-remote-mcp",
        tools: listData.result?.tools || [],
        fileCount,
      });
    } catch (err) {
      setLiveTest({
        status: "error",
        error: err instanceof Error ? err.message : "Could not reach /mcp endpoint.",
      });
    }
  }

  // Exact, verified configs per tool & transport mode
  const mcpUrl = `${origin}/mcp`;

  const remoteServerObj = {
    url: mcpUrl,
    headers: {
      Authorization: `Bearer ${shownSecret}`,
    },
  };

  const cliServerObj = {
    command: "opendrive",
    args: ["mcp"],
    env: {
      OPENDRIVE_URL: origin,
      OPENDRIVE_API_KEY: shownSecret,
      OPENDRIVE_DRIVE: driveSlug,
    },
  };

  // Grok Build (IDE deeplink + mcp.json + CLI)
  const grokInnerObj = setupMode === "remote" ? remoteServerObj : cliServerObj;
  const grokDeeplink = `cursor://anysphere.cursor-deeplink/mcp/install?name=opendrive&config=${encodeURIComponent(
    toBase64Utf8(JSON.stringify(grokInnerObj))
  )}`;
  const grokMcpJson = JSON.stringify({ mcpServers: { opendrive: grokInnerObj } }, null, 2);
  const grokCliCmd =
    setupMode === "remote"
      ? `grok mcp add --transport http opendrive ${mcpUrl} \\\n  --header "Authorization: Bearer ${shownSecret}"`
      : `grok mcp add --transport stdio opendrive -- opendrive mcp`;

  // Claude Code
  const claudeCmd =
    setupMode === "remote"
      ? `claude mcp add --transport http opendrive ${mcpUrl} \\\n  --header "Authorization: Bearer ${shownSecret}"`
      : `claude mcp add opendrive \\\n  -e OPENDRIVE_URL=${origin} \\\n  -e OPENDRIVE_API_KEY=${shownSecret} \\\n  -e OPENDRIVE_DRIVE=${driveSlug} \\\n  -- opendrive mcp`;

  // OpenAI Codex
  const codexCmd =
    setupMode === "remote"
      ? `export OPENDRIVE_API_KEY="${shownSecret}"\ncodex mcp add opendrive \\\n  --url ${mcpUrl} \\\n  --bearer-token-env-var OPENDRIVE_API_KEY`
      : `codex mcp add opendrive \\\n  --env OPENDRIVE_URL=${origin} \\\n  --env OPENDRIVE_API_KEY=${shownSecret} \\\n  --env OPENDRIVE_DRIVE=${driveSlug} \\\n  -- opendrive mcp`;
  const codexToml = `[mcp_servers.opendrive]\nurl = "${mcpUrl}"\nbearer_token_env_var = "OPENDRIVE_API_KEY"`;

  // Antigravity
  const antigravityMcpJson = JSON.stringify(
    {
      mcpServers: {
        opendrive:
          setupMode === "remote"
            ? {
                serverUrl: mcpUrl,
                headers: {
                  Authorization: `Bearer ${shownSecret}`,
                },
              }
            : cliServerObj,
      },
    },
    null,
    2
  );

  // Hermes Agent (~/.hermes/config.yaml + CLI)
  const hermesYaml =
    setupMode === "remote"
      ? `# ~/.hermes/config.yaml\nmcp_servers:\n  opendrive:\n    url: "${mcpUrl}"\n    headers:\n      Authorization: "Bearer ${shownSecret}"`
      : `# ~/.hermes/config.yaml\nmcp_servers:\n  opendrive:\n    command: "opendrive"\n    args: ["mcp"]\n    env:\n      OPENDRIVE_URL: "${origin}"\n      OPENDRIVE_API_KEY: "${shownSecret}"\n      OPENDRIVE_DRIVE: "${driveSlug}"`;
  const hermesCliCmd =
    setupMode === "remote"
      ? `hermes mcp add opendrive --url "${mcpUrl}" --header "Authorization: Bearer ${shownSecret}"`
      : `hermes mcp add opendrive -- opendrive mcp`;

  // OpenClaw (CLI + openclaw.json)
  const openclawCmd =
    setupMode === "remote"
      ? `openclaw mcp add opendrive \\\n  --url "${mcpUrl}" \\\n  --transport streamable-http \\\n  --header "Authorization=Bearer ${shownSecret}"`
      : `openclaw mcp add opendrive -- opendrive mcp`;
  const openclawJson = JSON.stringify(
    {
      mcp: {
        servers: {
          opendrive:
            setupMode === "remote"
              ? {
                  url: mcpUrl,
                  transport: "streamable-http",
                  requestTimeoutMs: 20000,
                  headers: {
                    Authorization: `Bearer ${shownSecret}`,
                  },
                }
              : cliServerObj,
        },
      },
    },
    null,
    2
  );

  // OpenCode (CLI + opencode.json)
  const opencodeCmd =
    setupMode === "remote"
      ? `opencode mcp add opendrive \\\n  --url "${mcpUrl}" \\\n  --header "Authorization=Bearer ${shownSecret}"`
      : `opencode mcp add opendrive -- opendrive mcp`;
  const opencodeJson = JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          opendrive:
            setupMode === "remote"
              ? {
                  type: "remote",
                  url: mcpUrl,
                  enabled: true,
                  oauth: false,
                  headers: {
                    Authorization: `Bearer ${shownSecret}`,
                  },
                }
              : {
                  type: "local",
                  command: ["opendrive", "mcp"],
                  environment: {
                    OPENDRIVE_URL: origin,
                    OPENDRIVE_API_KEY: shownSecret,
                    OPENDRIVE_DRIVE: driveSlug,
                  },
                },
        },
      },
    },
    null,
    2
  );

  // OpenWork (OpenWork workspace / OpenCode-compatible config)
  const openworkJson = JSON.stringify(
    {
      $schema: "https://opencode.ai/config.json",
      mcp: {
        servers: {
          opendrive:
            setupMode === "remote"
              ? {
                  type: "remote",
                  url: mcpUrl,
                  enabled: true,
                  oauth: false,
                  headers: {
                    Authorization: `Bearer ${shownSecret}`,
                  },
                }
              : cliServerObj,
        },
      },
    },
    null,
    2
  );
  const openworkCliCmd = `opencode mcp add opendrive --global --url "${mcpUrl}" --header "Authorization=Bearer ${shownSecret}"`;

  // Universal / Generic MCP (VS Code, Windsurf, Cline, Zed, etc.)
  const genericMcpJson = JSON.stringify(
    {
      mcpServers: {
        opendrive: setupMode === "remote" ? remoteServerObj : cliServerObj,
      },
    },
    null,
    2
  );

  // Python SDK
  const pythonSyncSnippet = `from opendrive import OpenDrive

with OpenDrive(base_url="${origin}", api_key="${shownSecret}") as drive:
    # 1. Find files without downloading them all
    files = drive.files.glob("**/*.md", drive_id="${driveSlug}").files
    print("Found:", [f.path for f in files])

    # 2. Read only the lines you need
    if files:
        doc = drive.files.read(files[0].document_id, start_line=1, line_count=40)
        print(doc.text)`;

  const pythonAsyncSnippet = `import asyncio
from opendrive import AsyncOpenDrive

async def main():
    async with AsyncOpenDrive(base_url="${origin}", api_key="${shownSecret}") as drive:
        hits = await drive.files.grep("TODO", drive_id="${driveSlug}")
        for m in hits.matches:
            print(f"{m.path}:{m.line_number} -> {m.line}")

asyncio.run(main())`;

  const scopeHint = folderPrefix.trim()
    ? `folder "${folderPrefix.trim()}" in the "${driveName}" drive`
    : `the "${driveName}" drive (slug: "${driveSlug}")`;

  const magicSetupPrompt = `Connect yourself to my ${appLabel} workspace so we can share files together.

- Remote MCP endpoint (Streamable HTTP): ${mcpUrl}
- Auth header: Authorization: Bearer ${shownSecret}
- Default drive: ${driveSlug} (${scopeHint})

Please do these 3 quick steps:
1. Add this MCP server as "opendrive" in your MCP config (or run the setup command for ${activeMeta.label}).
2. Call orient or list_files on drive "${driveSlug}" to verify you can see my files.
3. ${
    accessLevel === "read"
      ? `Tell me how many files you see and summarize what's in "${driveName}".`
      : `Create a tiny file called "${
          folderPrefix.trim() ? `${folderPrefix.trim().replace(/^\/+|\/+$/g, "")}/` : ""
        }hello-from-ai.md" with a short hello note so my ${appLabel} dashboard lights up green, then tell me what's in "${driveName}".`
  }`;

  const agentPlaybookRule = `## ${appLabel} Shared Files (MCP: \`opendrive\`)
- Default drive: \`${driveSlug}\`${folderPrefix.trim() ? ` (scoped to \`${folderPrefix.trim()}/\`)` : ""}
- Start every task with \`orient\` (or \`find_files\` + \`multi_grep\`) instead of reading every file one by one.
- Use \`outline\` before reading large code/Markdown/CSV files, and pass \`max_tokens\` on reads.
- Acquire an advisory lease (\`acquire_lease\`) when editing shared docs, and prefer \`apply_changeset\` or \`edit_file\` with \`expected_revision\` for safe 3-way merges.
- For big refactors, call \`artifact_fork\` to work on an isolated Cloudflare Artifacts Git fork and submit an Agent PR.`;

  const starterPrompts = [
    {
      title: "Orient & say hello",
      desc: "Orients the AI in 1 call and drops a test note so this page lights up live.",
      prompt:
        accessLevel === "read"
          ? `Call orient on my OpenDrive "${driveSlug}" drive and give me a 3-bullet summary of what's in there.`
          : `Use OpenDrive to create "${
              folderPrefix.trim() ? `${folderPrefix.trim().replace(/^\/+|\/+$/g, "")}/` : ""
            }hello-from-ai.md" in drive "${driveSlug}" saying hi, then call orient and tell me what's in the drive.`,
    },
    {
      title: "Multi-search across files",
      desc: "Uses zero-R2 edge multi_grep and semantic search in one shot.",
      prompt: `Search my OpenDrive "${driveSlug}" drive with multi_grep or semantic_search for open TODOs, policies, or decisions and list what needs attention.`,
    },
    {
      title: "Fork an Artifacts repo safely",
      desc: "Creates an isolated zero-copy Git fork & Agent PR without touching main.",
      prompt: `List my OpenDrive Cloudflare Artifacts repos with artifact_list_repos, fork the main repo with artifact_fork, and summarize the open Agent PRs.`,
    },
  ];

  const primarySnippet =
    tool === "claude"
      ? claudeCmd
      : tool === "grok"
      ? grokMcpJson
      : tool === "codex"
      ? codexCmd
      : tool === "antigravity"
      ? antigravityMcpJson
      : tool === "hermes"
      ? hermesYaml
      : tool === "openclaw"
      ? openclawCmd
      : tool === "opencode"
      ? opencodeCmd
      : tool === "openwork"
      ? openworkJson
      : tool === "mcp"
      ? genericMcpJson
      : pythonMode === "sync"
      ? pythonSyncSnippet
      : pythonAsyncSnippet;

  const primaryFilename =
    tool === "claude"
      ? "Terminal"
      : tool === "grok"
      ? "mcp.json (Grok Build)"
      : tool === "codex"
      ? "Terminal"
      : tool === "antigravity"
      ? "mcp_config.json"
      : tool === "hermes"
      ? "~/.hermes/config.yaml"
      : tool === "openclaw"
      ? "Terminal (OpenClaw CLI)"
      : tool === "opencode"
      ? "Terminal (OpenCode CLI)"
      : tool === "openwork"
      ? "~/.config/opencode/opencode.json"
      : tool === "mcp"
      ? "mcp.json (Streamable HTTP)"
      : pythonMode === "sync"
      ? "example.py"
      : "example_async.py";

  const downloadableConfig: { filename: string; content: string; mime?: string } | null =
    tool === "grok"
      ? { filename: "mcp.json", content: grokMcpJson }
      : tool === "antigravity"
      ? { filename: "opendrive-mcp.json", content: antigravityMcpJson }
      : tool === "hermes"
      ? { filename: "config.yaml", content: hermesYaml, mime: "text/yaml" }
      : tool === "openclaw"
      ? { filename: "openclaw-mcp.json", content: openclawJson }
      : tool === "opencode"
      ? { filename: "opencode.json", content: opencodeJson }
      : tool === "openwork"
      ? { filename: "opencode.json", content: openworkJson }
      : tool === "mcp"
      ? { filename: "mcp.json", content: genericMcpJson }
      : null;

  return (
    <>
      <div className="page-header">
        <strong>Developer tools</strong>
        <div className="connect-header-actions">
          {drives.length > 1 && (
            <select
              className="drive-inline-select"
              value={driveId}
              onChange={(e) => onSelectDrive(e.target.value)}
              aria-label="Choose drive"
            >
              {drives.map((d) => (
                <option key={d.id} value={d.id}>
                  Drive: {d.name}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className={`btn btn-secondary btn-sm btn-test-mcp ${liveTest.status === "ok" ? "is-ok" : ""}`}
            onClick={runLiveMcpTest}
            disabled={liveTest.status === "running" || (!apiKey && !hasRealSecret)}
          >
            <IconSparkles size={14} />
            {liveTest.status === "running"
              ? "Testing MCP…"
              : liveTest.status === "ok"
              ? `MCP Live · ${liveTest.latencyMs}ms`
              : "Test MCP live"}
          </button>
        </div>
      </div>

      {/* Real-time Celebration Banner when an AI writes/connects */}
      {latestAiEvent && (
        <div className="ai-live-banner is-connected">
          <div className="ai-live-left">
            <span className="ai-live-dot ok" />
            <div>
              <strong>Your AI is connected!</strong>
              <span>
                Just saw <code>{latestAiEvent.actor}</code> update <code>{latestAiEvent.path}</code> (v
                {latestAiEvent.revision}).
              </span>
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => onOpenFileByPath(latestAiEvent.path)}
          >
            Open file →
          </button>
        </div>
      )}

      {/* Live MCP Diagnostic Result Drawer */}
      {liveTest.status === "ok" && (
        <div className="mcp-probe-card ok">
          <div className="mcp-probe-top">
            <div className="mcp-probe-title">
              <span className="status-check-badge"><IconCheck size={13} /></span>
              <strong>Cloudflare MCP endpoint is healthy</strong>
              <span className="pill-soft">{liveTest.latencyMs} ms</span>
              <span className="pill-soft">{liveTest.tools?.length || 31} tools ready</span>
              <span className="pill-soft">
                {liveTest.fileCount ?? 0} {(liveTest.fileCount ?? 0) === 1 ? "file" : "files"} visible in {driveName}
              </span>
            </div>
            <button
              type="button"
              className="btn-link"
              onClick={() => setShowAllTools((v) => !v)}
            >
              {showAllTools ? "Hide tools" : `See all ${liveTest.tools?.length || 31} tools`}
            </button>
          </div>
          {showAllTools && liveTest.tools && (
            <div className="mcp-tools-chips">
              {liveTest.tools.map((t) => (
                <span key={t.name} className="mcp-tool-chip" title={t.description}>
                  <code>{t.name}</code>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      {liveTest.status === "error" && (
        <div className="mcp-probe-card err">
          <strong>MCP check failed:</strong> <span>{liveTest.error}</span>
        </div>
      )}

      {/* STEP 1: Pick your AI tool (10 first-class connections) */}
      <section className="connect-step-section">
        <div className="connect-step-label">
          <span className="step-num">1</span>
          <div>
            <strong>Pick your AI tool</strong>
            <span className="muted"> Works straight over HTTPS with your Cloudflare Worker — zero extra installs.</span>
          </div>
        </div>

        <div className="tool-cards-grid">
          {tools.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`tool-card tool-card-rich ${tool === t.id ? "active" : ""}`}
              aria-pressed={tool === t.id}
              onClick={() => {
                if (tool === t.id) return;
                setMintedPass(null);
                setCredMode("pass");
                setRevealKey(false);
                setLiveTest({ status: "idle" });
                setTtlSeconds(14400);
                setTool(t.id);
              }}
              disabled={minting}
            >
              <div className="tool-card-top">
                <div className="tool-card-logo">{t.logo}</div>
              </div>
              <div className="tool-card-text">
                <strong>{t.label}</strong>
                <span>{t.sub}</span>
              </div>
              <span className="tool-card-badge">{t.badge}</span>
            </button>
          ))}
        </div>
      </section>

      {/* STEP 2: Limit the pass to the permissions the tool needs. */}
      <section className="surface-card connect-safety-card">
        <div className="connect-step-head">
          <div className="connect-step-label">
            <span className="step-num">2</span>
            <div>
              <strong>Choose what {activeMeta.label} can touch</strong>
              <span className="muted"> Limit access to one drive or folder.</span>
            </div>
          </div>

          {apiKey && <div className="segmented-mini" role="tablist" aria-label="Credential type">
            <button
              type="button"
              className={credMode === "pass" ? "active" : ""}
              onClick={() => setCredMode("pass")}
            >
              <IconShield size={13} /> Safe pass
            </button>
            <button
              type="button"
              className={credMode === "workspace" ? "active" : ""}
              onClick={() => setCredMode("workspace")}
            >
              <IconKey size={13} /> Workspace key
            </button>
          </div>}
        </div>

        {credMode === "pass" ? (
          <>
            <fieldset className="pass-builder-grid ai-pass-options" disabled={minting || !!mintedPass}>
              <div className="pass-field">
                <label>Permission</label>
                <div className="pill-choice-row">
                  <button
                    type="button"
                    className={`pill-choice ${accessLevel === "read_write" ? "active" : ""}`}
                    disabled={!canEdit}
                    onClick={() => setAccessLevel("read_write")}
                  >
                    Read &amp; edit
                  </button>
                  <button
                    type="button"
                    className={`pill-choice ${accessLevel === "read" ? "active" : ""}`}
                    onClick={() => setAccessLevel("read")}
                  >
                    Read only
                  </button>
                </div>
              </div>

              <div className="pass-field">
                <label>Access duration</label>
                <div className="pill-choice-row">
                  {aiDurations.map((opt) => (
                    <button
                      key={opt.seconds}
                      type="button"
                      className={`pill-choice ${ttlSeconds === opt.seconds ? "active" : ""}`}
                      aria-pressed={ttlSeconds === opt.seconds}
                      onClick={() => setTtlSeconds(opt.seconds)}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="pass-field">
                <label htmlFor="ai-folder-scope">
                  <IconFolder size={13} /> Limit to one folder (optional)
                </label>
                <input
                  id="ai-folder-scope"
                  type="text"
                  list="opendrive-folders-list"
                  placeholder="Whole drive (leave blank)"
                  value={folderPrefix}
                  onChange={(e) => setFolderPrefix(e.target.value)}
                />
                <datalist id="opendrive-folders-list">
                  {existingFolders.map((f) => (
                    <option key={f} value={f} />
                  ))}
                </datalist>
              </div>
            </fieldset>
            {ttlSeconds === 0 && <div className="info-note">Access stays on until revoked. Turn it off in Settings → Security &amp; keys.</div>}

            <div className="pass-action-bar">
              {mintedPass ? (
                <div className="minted-pass-status">
                  <span className="status-check-badge"><IconCheck size={13} /></span>
                  <div>
                    <strong>Pass filled in below</strong>
                    <span className="muted">
                      <code>{mintedPass.prefix}…</code> · {mintedPass.access === "read" ? "Read-only" : "Read & edit"} ·{" "}
                      {mintedPass.folder_prefix ? `Folder: ${mintedPass.folder_prefix}/` : `Drive: ${driveName}`} ·{" "}
                      <IconClock size={12} /> {mintedPass.expires_at ? "Expires " + new Date(mintedPass.expires_at).toLocaleString() : "No time limit"}
                    </span>
                  </div>
                  <div className="minted-pass-btns">
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => { setMintedPass(null); setLiveTest({status: "idle"}); setTtlSeconds(14400); }}>
                      Set up another pass
                    </button>
                    <button type="button" className="btn btn-danger-soft btn-sm" onClick={handleRevokeMintedPass}>
                      Revoke
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mint-cta-row">
                  <div className="safety-note-inline">
                    <IconShield size={15} />
                    <span>
                      Agent instruction files (<code>CLAUDE.md</code>, <code>AGENTS.md</code>, <code>.grok/</code>,{" "}
                      <code>.hermes/</code>, <code>.openclaw/</code>, <code>.opencode/</code>, <code>.github/workflows/</code>) are always locked against accidental AI edits.
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-md"
                    onClick={handleMintPass}
                    disabled={minting}
                  >
                    <IconSparkles size={14} />
                    {minting ? "Minting pass…" : "Mint pass & fill setup"}
                  </button>
                </div>
              )}
            </div>
          </>
        ) : (
          <div className="workspace-key-row">
            <div className="safety-note-inline">
              <IconKey size={15} />
              <span>
                Uses your long-lived workspace key (never expires until rotated in Security &amp; keys).
              </span>
            </div>
            <label className="toggle-inline">
              <input
                type="checkbox"
                checked={revealKey}
                onChange={(e) => setRevealKey(e.target.checked)}
              />
              <span>Fill in my workspace key</span>
            </label>
          </div>
        )}
      </section>

      {/* STEP 3: Connect in 1 click (Tool-specific magical card) */}
      <section className="surface-card connect-install-card">
        <div className="card-head">
          <div className="card-head-with-logo">
            <div className="logo-badge">{activeMeta.logo}</div>
            <div>
              <div className="connect-step-inline-title">
                <span className="step-num">3</span>
                <h3>Connect {activeMeta.label}</h3>
                {tool !== "python" && setupMode === "remote" && (
                  <span className="pill-accent">
                    <LogoCloudflare size={13} /> Zero-install Cloud MCP
                  </span>
                )}
              </div>
              <p className="muted">
                {tool === "claude" &&
                  (setupMode === "remote"
                    ? "Run this one line in your terminal. Claude Code connects straight to your Cloudflare Worker."
                    : "Connects Claude Code through the local opendrive CLI binary.")}
                {tool === "grok" &&
                  "Click Install in Grok Build for automatic setup, run grok mcp add, or drop mcp.json into your project."}
                {tool === "codex" &&
                  (setupMode === "remote"
                    ? "Run this in your terminal — Codex stores the server in ~/.codex/config.toml safely via env var."
                    : "Connects Codex CLI via the local opendrive binary.")}
                {tool === "antigravity" &&
                  (setupMode === "remote"
                    ? "Paste this into your Antigravity MCP config to connect directly over HTTPS."
                    : "Paste this into your Antigravity MCP config to connect via the local CLI.")}
                {tool === "hermes" &&
                  "Add this under mcp_servers in ~/.hermes/config.yaml (then run /reload-mcp in an active Hermes session) or use the Hermes CLI."}
                {tool === "openclaw" &&
                  "Run openclaw mcp add with streamable-http transport, or paste the JSON block into your OpenClaw config."}
                {tool === "opencode" &&
                  "Run opencode mcp add or drop this into ~/.config/opencode/opencode.json (or project opencode.jsonc)."}
                {tool === "openwork" &&
                  "OpenWork runs on OpenCode's MCP config — add this remote server block to your workspace's opencode.json or add it globally via CLI."}
                {tool === "mcp" &&
                  "Works with VS Code Copilot, Windsurf, Cline, Zed, Claude Desktop, and any Streamable HTTP MCP client."}
                {tool === "python" &&
                  "Zero external dependencies — works in notebooks, agents, scripts, and async workers."}
              </p>
            </div>
          </div>

          <div className="install-head-actions">
            {tool !== "python" && (
              <div className="segmented-mini" role="tablist" aria-label="Connection mode">
                <button
                  type="button"
                  className={setupMode === "remote" ? "active" : ""}
                  onClick={() => setSetupMode("remote")}
                >
                  Cloud HTTPS
                </button>
                <button
                  type="button"
                  className={setupMode === "cli" ? "active" : ""}
                  onClick={() => setSetupMode("cli")}
                >
                  Local CLI
                </button>
              </div>
            )}
            {tool === "python" && (
              <div className="segmented-mini" role="tablist" aria-label="Python style">
                <button
                  type="button"
                  className={pythonMode === "sync" ? "active" : ""}
                  onClick={() => setPythonMode("sync")}
                >
                  Sync
                </button>
                <button
                  type="button"
                  className={pythonMode === "async" ? "active" : ""}
                  onClick={() => setPythonMode("async")}
                >
                  Async
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Guard banner if user hasn't minted/filled a real key yet so commands never fail with placeholders */}
        {!hasRealSecret && (
          <div className="placeholder-key-guard">
            <div>
              <strong>One quick click before copying!</strong>{" "}
              <span className="muted">
                Create a pass first to replace the placeholder in this command.
              </span>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleMintPass}
              disabled={minting}
            >
              <IconSparkles size={13} />
              {minting ? "Minting…" : "Mint pass & fill now"}
            </button>
          </div>
        )}

        {/* Special 1-Click Native Grok Build Deeplink Hero Bar */}
        {tool === "grok" && (
          <div className="cursor-deeplink-bar">
            <div>
              <strong>One-click install</strong>
              <p className="muted">
                Opens Grok Build and pre-fills OpenDrive in your MCP settings automatically
                {!hasRealSecret ? " (mint a pass in Step 2 first so your key is pre-filled!)" : "."}
              </p>
            </div>
            <div className="cursor-deeplink-btns">
              <a href={grokDeeplink} className="btn btn-primary btn-sm">
                <LogoGrokBuild size={14} /> Install in Grok Build
              </a>
              <button
                type="button"
                className="btn btn-secondary btn-sm"
                onClick={() => downloadTextFile("mcp.json", grokMcpJson)}
              >
                <IconDownload size={14} /> Download mcp.json
              </button>
            </div>
          </div>
        )}

        <div className="code-block-shell">
          <div className="code-block-bar">
            <span className="code-block-filename">{primaryFilename}</span>
            <div className="code-block-bar-actions">
              {downloadableConfig && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() =>
                    downloadTextFile(
                      downloadableConfig.filename,
                      downloadableConfig.content,
                      downloadableConfig.mime || "application/json"
                    )
                  }
                >
                  <IconDownload size={13} /> Download
                </button>
              )}
              <CopyButton text={primarySnippet} variant="primary" />
            </div>
          </div>
          <pre className="code-surface code-surface-attached">{primarySnippet}</pre>
        </div>

        {/* Alternate CLI / Config drawers per tool */}
        {tool === "grok" && (
          <details className="connect-details">
            <summary>Or add via Grok Build CLI (grok mcp add)</summary>
            <div className="connect-details-body">
              <div className="inline-tip-row">
                <span className="helper-text">Run in your terminal:</span>
                <CopyButton text={grokCliCmd} />
              </div>
              <pre className="code-surface">{grokCliCmd}</pre>
            </div>
          </details>
        )}

        {tool === "codex" && setupMode === "remote" && (
          <details className="connect-details">
            <summary>Or paste straight into ~/.codex/config.toml</summary>
            <div className="connect-details-body">
              <div className="inline-tip-row">
                <span className="helper-text">Set <code>OPENDRIVE_API_KEY</code> in your shell profile, then add:</span>
                <CopyButton text={codexToml} />
              </div>
              <pre className="code-surface">{codexToml}</pre>
            </div>
          </details>
        )}

        {tool === "hermes" && (
          <details className="connect-details">
            <summary>Or add via Hermes CLI + /reload-mcp</summary>
            <div className="connect-details-body">
              <div className="inline-tip-row">
                <span className="helper-text">Run in terminal, then type <code>/reload-mcp</code> in your active Hermes session:</span>
                <CopyButton text={hermesCliCmd} />
              </div>
              <pre className="code-surface">{hermesCliCmd}</pre>
            </div>
          </details>
        )}

        {tool === "openclaw" && (
          <details className="connect-details">
            <summary>Or paste into your OpenClaw JSON config (mcp.servers)</summary>
            <div className="connect-details-body">
              <div className="inline-tip-row">
                <span className="helper-text">Uses native <code>streamable-http</code> transport:</span>
                <CopyButton text={openclawJson} />
              </div>
              <pre className="code-surface">{openclawJson}</pre>
            </div>
          </details>
        )}

        {tool === "opencode" && (
          <details className="connect-details">
            <summary>Or paste into opencode.json (~/.config/opencode/opencode.json)</summary>
            <div className="connect-details-body">
              <div className="inline-tip-row">
                <span className="helper-text">Sets <code>oauth: false</code> so OpenCode sends your Bearer header directly:</span>
                <CopyButton text={opencodeJson} />
              </div>
              <pre className="code-surface">{opencodeJson}</pre>
            </div>
          </details>
        )}

        {tool === "openwork" && (
          <details className="connect-details">
            <summary>Or add globally via OpenCode / OpenWork CLI</summary>
            <div className="connect-details-body">
              <div className="inline-tip-row">
                <span className="helper-text">Available across all OpenWork projects and skills:</span>
                <CopyButton text={openworkCliCmd} />
              </div>
              <pre className="code-surface">{openworkCliCmd}</pre>
            </div>
          </details>
        )}

        <div className="inline-tip-row">
          <span className="helper-text">
            Live MCP endpoint: <code>{mcpUrl}</code> ·{" "}
            {wsConnected ? "Listening live for your AI's first action…" : "Connecting live listener…"}
          </span>
          <button type="button" className="btn-link" onClick={onOpenKeysSettings}>
            Manage all passes &amp; keys →
          </button>
        </div>
      </section>

      {/* MAGIC CARD: Let your AI set itself up + AGENTS.md rule */}
      <section className="magic-prompt-card">
        <div className="magic-prompt-head">
          <div className="magic-prompt-title">
            <div className="magic-spark-badge">
              <IconSparkles size={18} />
            </div>
            <div>
              <h3>Skip manual config — let your AI set itself up</h3>
              <p className="muted">
                Copy this one message and paste it straight into {activeMeta.label}. It will connect itself, verify your drive, and drop a quick hello note so you see it live.
              </p>
            </div>
          </div>
          <CopyButton text={magicSetupPrompt} variant="primary" label="Copy magic prompt" />
        </div>

        <pre className="magic-prompt-preview">{magicSetupPrompt}</pre>

        <div className="magic-prompt-footer">
          <button
            type="button"
            className="btn-link"
            onClick={() => setShowAgentRules((v) => !v)}
          >
            {showAgentRules ? "Hide AGENTS.md / CLAUDE.md rule" : "+ Add best-practice rule to AGENTS.md / CLAUDE.md"}
          </button>
          <span className="muted-sm">Teaches your AI to orient first, use outlines, acquire leases, and fork safely.</span>
        </div>

        {showAgentRules && (
          <div className="agent-rules-box">
            <div className="inline-tip-row">
              <strong>Drop this into <code>AGENTS.md</code> or <code>CLAUDE.md</code></strong>
              <CopyButton text={agentPlaybookRule} label="Copy rule" />
            </div>
            <pre className="code-surface">{agentPlaybookRule}</pre>
          </div>
        )}
      </section>

      {/* TRY IT NOW: 3 Starter Prompts for an instant "aha!" moment */}
      <section className="connect-starters">
        <div className="starters-header">
          <div>
            <h3>Try your first prompt</h3>
            <p className="muted">Once connected, paste any of these into {activeMeta.label} to watch it work live.</p>
          </div>
          <span className={`pill-soft ${wsConnected ? "pill-ok" : ""}`}>
            <span className={`ai-live-dot ${wsConnected ? "ok" : ""}`} />
            {latestAiEvent ? "AI connected!" : wsConnected ? "Listening for your AI…" : "Connecting…"}
          </span>
        </div>

        <div className="starter-prompts-grid">
          {starterPrompts.map((item) => (
            <div key={item.title} className="starter-prompt-card">
              <div className="starter-prompt-top">
                <strong>{item.title}</strong>
                <CopyButton text={item.prompt} label="Copy" />
              </div>
              <p className="muted">{item.desc}</p>
              <div className="starter-prompt-quote">“{item.prompt}”</div>
            </div>
          ))}
        </div>
      </section>
    </>
  );
}
