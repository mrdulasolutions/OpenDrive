import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  ArtifactCommitEntry,
  ArtifactRepoEntry,
  ArtifactTokenInfo,
  ArtifactTreeEntry,
  Drive,
  OpenDriveApi,
} from "../api";
import {
  IconCheck,
  IconChevronRight,
  IconClock,
  IconFile,
  IconFolderSolid,
  IconGitBranch,
  IconHistory,
  IconKey,
  IconPlus,
  IconShield,
  IconSparkles,
  IconTrash,
  IconUpload,
} from "../icons";
import { CopyButton } from "./CopyButton";

export interface ArtifactsPanelProps {
  api: OpenDriveApi;
  drives: Drive[];
  activeDriveId: string;
  isAdmin?: boolean;
  onProposalCreated?: () => void;
  onNotify?: (kind: "info" | "success" | "warn" | "error", text: string) => void;
}

interface OneTimeTokenBanner {
  repoName: string;
  scope: "read" | "write";
  token: string;
  expiresAt?: string;
  cloneCommand: string;
  label: string;
}

function formatDateTime(input: string | number | null | undefined): string {
  if (input === null || input === undefined || input === "") return "Never";
  let date: Date;
  if (typeof input === "number") {
    // Handle both Unix seconds and milliseconds
    const ms = input < 1e12 ? input * 1000 : input;
    date = new Date(ms);
  } else {
    date = new Date(input);
  }
  if (Number.isNaN(date.getTime())) return String(input);
  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function buildCloneCommand(remote: string | undefined, token: string, repoName: string): string {
  if (!remote) {
    return `git clone https://x-access-token:${token}@artifacts.cloudflare.com/${repoName}.git`;
  }
  if (remote.includes("@")) {
    return `git clone ${remote}`;
  }
  const withToken = remote.replace(/^https?:\/\//i, (match) => `${match}x-access-token:${token}@`);
  return `git clone ${withToken}`;
}

function slugifyRepoName(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

const TTL_OPTIONS = [
  { label: "15 min", seconds: 900 },
  { label: "1 hour", seconds: 3600 },
  { label: "6 hours", seconds: 21600 },
  { label: "24 hours", seconds: 86400 },
  { label: "7 days", seconds: 604800 },
];

export function ArtifactsPanel({
  api,
  drives,
  activeDriveId,
  isAdmin = true,
  onProposalCreated,
  onNotify,
}: ArtifactsPanelProps) {
  const [repos, setRepos] = useState<ArtifactRepoEntry[]>([]);
  const [bindingAvailable, setBindingAvailable] = useState<boolean>(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  // One-time revealed token / clone command banner
  const [tokenBanner, setTokenBanner] = useState<OneTimeTokenBanner | null>(null);

  // Create & Import collapsible panels
  const [activeForm, setActiveForm] = useState<"none" | "create" | "import">("none");
  const [newName, setNewName] = useState("");
  const [newDesc, setNewDesc] = useState("");
  const [newBranch, setNewBranch] = useState("main");
  const [newDriveId, setNewDriveId] = useState<string>(activeDriveId || "");
  const [seedWithDriveFiles, setSeedWithDriveFiles] = useState<boolean>(true);
  const [submittingCreate, setSubmittingCreate] = useState(false);

  // Sync Drive -> Git Commit state
  const [syncingRepo, setSyncingRepo] = useState(false);
  const [showSyncModal, setShowSyncModal] = useState(false);
  const [syncDriveId, setSyncDriveId] = useState<string>(activeDriveId || "");
  const [syncMessage, setSyncMessage] = useState<string>("");

  const [importName, setImportName] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importDesc, setImportDesc] = useState("");
  const [importToken, setImportToken] = useState("");
  const [importDriveId, setImportDriveId] = useState<string>(activeDriveId || "");
  const [submittingImport, setSubmittingImport] = useState(false);

  // Repo delete confirmation
  const [confirmDeleteRepo, setConfirmDeleteRepo] = useState<string | null>(null);
  const [deletingRepo, setDeletingRepo] = useState<string | null>(null);

  // Fork for Agent inline modal/panel
  const [forkSource, setForkSource] = useState<ArtifactRepoEntry | null>(null);
  const [forkTitle, setForkTitle] = useState("");
  const [forkName, setForkName] = useState("");
  const [forkDesc, setForkDesc] = useState("");
  const [forkTtl, setForkTtl] = useState<number>(3600);
  const [forkCreateProposal, setForkCreateProposal] = useState(true);
  const [forking, setForking] = useState(false);

  // Interactive Repo Explorer state
  const [selectedRepoName, setSelectedRepoName] = useState<string | null>(null);
  const [explorerTab, setExplorerTab] = useState<"files" | "commits" | "tokens">("files");
  const [repoDetail, setRepoDetail] = useState<{
    repo: ArtifactRepoEntry;
    remote?: string;
    commits: ArtifactCommitEntry[];
    tokens: ArtifactTokenInfo[];
    branches: string[];
  } | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [selectedRef, setSelectedRef] = useState<string>("main");

  // Git tree browsing
  const [treePath, setTreePath] = useState<string>("");
  const [treeEntries, setTreeEntries] = useState<ArtifactTreeEntry[]>([]);
  const [loadingTree, setLoadingTree] = useState(false);
  const [activeFile, setActiveFile] = useState<{
    path: string;
    content: string;
    size?: number;
    binary?: boolean;
  } | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);

  // Token minting inside Explorer
  const [mintScope, setMintScope] = useState<"read" | "write">("write");
  const [mintTtl, setMintTtl] = useState<number>(3600);
  const [mintingFor, setMintingFor] = useState<string | null>(null);
  const [revokingTokenId, setRevokingTokenId] = useState<string | null>(null);

  useEffect(() => {
    if (activeDriveId) {
      setSyncDriveId((prev) => prev || activeDriveId);
    }
  }, [activeDriveId]);

  const driveMap = useMemo(() => {
    const map = new Map<string, Drive>();
    for (const d of drives) map.set(d.id, d);
    return map;
  }, [drives]);

  const loadRepos = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listArtifactRepos();
      setRepos(res.repos || []);
      if (res.binding_available !== undefined) {
        setBindingAvailable(res.binding_available);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load Artifact repositories.");
    } finally {
      setLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadRepos();
  }, [loadRepos]);

  const loadTree = useCallback(
    async (repoName: string, ref: string, path: string) => {
      setLoadingTree(true);
      try {
        const res = await api.getArtifactTree(repoName, ref || undefined, path || undefined);
        const sorted = [...(res.entries || [])].sort((a, b) => {
          if (a.type === "tree" && b.type !== "tree") return -1;
          if (a.type !== "tree" && b.type === "tree") return 1;
          return a.name.localeCompare(b.name);
        });
        setTreeEntries(sorted);
        setTreePath(path);
      } catch (err) {
        setTreeEntries([]);
        onNotify?.("error", err instanceof Error ? err.message : "Could not load Git tree.");
      } finally {
        setLoadingTree(false);
      }
    },
    [api, onNotify]
  );

  const openRepoExplorer = useCallback(
    async (repoName: string, initialTab: "files" | "commits" | "tokens" = "files") => {
      setSelectedRepoName(repoName);
      setExplorerTab(initialTab);
      setActiveFile(null);
      setTreePath("");
      setShowSyncModal(false);
      setLoadingDetail(true);
      try {
        const detail = await api.getArtifactRepo(repoName);
        const ref = detail.repo.defaultBranch || "main";
        setSelectedRef(ref);
        setSyncDriveId(detail.repo.drive_id || activeDriveId || "");
        setRepoDetail({
          repo: detail.repo,
          remote: detail.remote || detail.repo.remote,
          commits: detail.commits || [],
          tokens: detail.tokens || [],
          branches: detail.branches?.length ? detail.branches : [ref],
        });
        await loadTree(repoName, ref, "");
      } catch (err) {
        onNotify?.("error", err instanceof Error ? err.message : "Could not open repository.");
      } finally {
        setLoadingDetail(false);
      }
    },
    [activeDriveId, api, loadTree, onNotify]
  );

  const refreshSelectedRepo = useCallback(async () => {
    if (!selectedRepoName) return;
    try {
      const detail = await api.getArtifactRepo(selectedRepoName);
      setRepoDetail({
        repo: detail.repo,
        remote: detail.remote || detail.repo.remote,
        commits: detail.commits || [],
        tokens: detail.tokens || [],
        branches: detail.branches?.length ? detail.branches : [detail.repo.defaultBranch || "main"],
      });
    } catch {
      // Ignore silent refresh failures
    }
  }, [api, selectedRepoName]);

  const handleOpenTreeEntry = async (entry: ArtifactTreeEntry) => {
    if (!selectedRepoName) return;
    const nextPath = treePath ? `${treePath}/${entry.name}` : entry.name;
    if (entry.type === "tree") {
      setActiveFile(null);
      await loadTree(selectedRepoName, selectedRef, nextPath);
      return;
    }
    setLoadingFile(true);
    try {
      const fileRes = await api.getArtifactFile(selectedRepoName, nextPath, selectedRef);
      setActiveFile({
        path: fileRes.path,
        content: fileRes.content,
        size: fileRes.size,
        binary: fileRes.binary,
      });
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not read file from Git tree.");
    } finally {
      setLoadingFile(false);
    }
  };

  const handleCreateRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = slugifyRepoName(newName);
    if (!cleaned) return;
    setSubmittingCreate(true);
    setError(null);
    try {
      const res = await api.createArtifactRepo({
        name: cleaned,
        description: newDesc.trim() || undefined,
        default_branch: newBranch.trim() || "main",
        drive_id: newDriveId || null,
      });
      setNewName("");
      setNewDesc("");
      setActiveForm("none");
      if (res.token) {
        setTokenBanner({
          repoName: res.repo.name,
          scope: "write",
          token: res.token,
          expiresAt: res.expires_at,
          cloneCommand: buildCloneCommand(res.remote || res.repo.remote, res.token, res.repo.name),
          label: "Initial Git push token",
        });
      }

      // Only seed drive files when the user explicitly linked a drive (never for Standalone repos)
      if (seedWithDriveFiles && newDriveId) {
        try {
          const seedDriveName = driveMap.get(newDriveId)?.name || "OpenDrive";
          const syncRes = await api.syncDriveToArtifact(res.repo.name, {
            drive_id: newDriveId,
            message: `Initial sync from ${seedDriveName}`,
          });
          const sha = syncRes.commit_sha || syncRes.commit || syncRes.sha || syncRes.hash || "";
          const fileCount =
            syncRes.files_synced ?? syncRes.files_committed ?? syncRes.file_count ?? 0;
          const shortSha = sha ? sha.slice(0, 7) : "";
          onNotify?.(
            "success",
            shortSha
              ? `Created "${res.repo.name}" and committed ${fileCount} ${fileCount === 1 ? "file" : "files"} from Drive (${shortSha}).`
              : `Created "${res.repo.name}" and synced ${fileCount} ${fileCount === 1 ? "file" : "files"} from Drive.`
          );
        } catch (syncErr) {
          onNotify?.(
            "warn",
            `Created "${res.repo.name}", but initial drive sync skipped: ${syncErr instanceof Error ? syncErr.message : "sync error"}`
          );
        }
      } else {
        onNotify?.("success", `Created empty standalone Git repository "${res.repo.name}".`);
      }

      await loadRepos();
      await openRepoExplorer(res.repo.name, "files");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to create repository.";
      setError(msg);
      onNotify?.("error", msg);
    } finally {
      setSubmittingCreate(false);
    }
  };

  const handleImportRepo = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = slugifyRepoName(
      importName || importUrl.split("/").pop()?.replace(/\.git$/i, "") || ""
    );
    if (!cleaned || !importUrl.trim()) return;
    setSubmittingImport(true);
    setError(null);
    try {
      const res = await api.importArtifactRepo({
        name: cleaned,
        url: importUrl.trim(),
        description: importDesc.trim() || undefined,
        drive_id: importDriveId || null,
        token: importToken.trim() || undefined,
      });
      setImportName("");
      setImportUrl("");
      setImportDesc("");
      setImportToken("");
      setActiveForm("none");
      onNotify?.("success", `Imported "${res.repo.name}" into Cloudflare Artifacts.`);
      await loadRepos();
      await openRepoExplorer(res.repo.name, "files");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Import failed.";
      setError(msg);
      onNotify?.("error", msg);
    } finally {
      setSubmittingImport(false);
    }
  };

  const handleMintToken = async (
    repo: ArtifactRepoEntry,
    scope: "read" | "write" = "write",
    ttlSeconds = 3600
  ) => {
    setMintingFor(repo.name);
    try {
      const res = await api.createArtifactToken(repo.name, {
        scope,
        ttl_seconds: ttlSeconds,
      });
      const remote = res.clone_url || res.remote || repo.remote;
      const cloneCommand = res.clone_url
        ? `git clone ${res.clone_url}`
        : buildCloneCommand(remote, res.token, repo.name);
      setTokenBanner({
        repoName: repo.name,
        scope: res.scope || scope,
        token: res.token,
        expiresAt: res.expires_at || res.expiresAt || res.token_info?.expiresAt,
        cloneCommand,
        label: `Short-lived ${scope} Git token`,
      });
      onNotify?.("success", `Minted ${scope} Git token for "${repo.name}".`);
      if (selectedRepoName === repo.name) {
        await refreshSelectedRepo();
      }
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not mint Git token.");
    } finally {
      setMintingFor(null);
    }
  };

  const handleRevokeToken = async (repoName: string, tokenId: string) => {
    setRevokingTokenId(tokenId);
    try {
      await api.revokeArtifactToken(repoName, tokenId);
      onNotify?.("info", `Revoked Git token ${tokenId.slice(0, 8)}.`);
      await refreshSelectedRepo();
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not revoke token.");
    } finally {
      setRevokingTokenId(null);
    }
  };

  const openForkModal = (repo: ArtifactRepoEntry) => {
    const suffix = Math.random().toString(36).slice(2, 6);
    setForkSource(repo);
    setForkTitle("");
    setForkName(`${repo.name}-agent-${suffix}`);
    setForkDesc("");
    setForkTtl(3600);
    setForkCreateProposal(true);
  };

  const handleCreateFork = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!forkSource) return;
    setForking(true);
    try {
      const res = await api.forkArtifactRepo(forkSource.name, {
        fork_name: slugifyRepoName(forkName) || undefined,
        title: forkTitle.trim() || `Agent changes on ${forkSource.name}`,
        description: forkDesc.trim() || undefined,
        drive_id: forkSource.drive_id ?? null,
        ttl_seconds: forkTtl,
        create_proposal: forkCreateProposal,
      });
      if (res.token) {
        const cloneCommand = res.clone_url
          ? `git clone ${res.clone_url}`
          : buildCloneCommand(res.remote || res.fork.remote, res.token, res.fork.name);
        setTokenBanner({
          repoName: res.fork.name,
          scope: "write",
          token: res.token,
          expiresAt: res.expires_at,
          cloneCommand,
          label: res.proposal
            ? `Zero-copy agent fork + open PR "${res.proposal.title}"`
            : "Zero-copy agent fork push token",
        });
      }
      setForkSource(null);
      onNotify?.(
        "success",
        res.proposal
          ? `Forked "${res.fork.name}" and opened Agent PR "${res.proposal.title}".`
          : `Created zero-copy fork "${res.fork.name}".`
      );
      if (res.proposal) {
        onProposalCreated?.();
      }
      await loadRepos();
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not create fork.");
    } finally {
      setForking(false);
    }
  };

  const handleSyncDriveToGit = async (
    repoName: string,
    opts?: { driveId?: string; message?: string }
  ) => {
    const targetDriveId =
      opts?.driveId ?? repoDetail?.repo.drive_id ?? syncDriveId ?? activeDriveId ?? "";
    const driveName = targetDriveId ? driveMap.get(targetDriveId)?.name : undefined;
    const commitMsg =
      (opts?.message ?? "").trim() ||
      `Sync drive files${driveName ? ` from ${driveName}` : ""}`;

    setSyncingRepo(true);
    try {
      const res = await api.syncDriveToArtifact(repoName, {
        drive_id: targetDriveId || undefined,
        message: commitMsg,
      });
      const sha = res.commit_sha || res.commit || res.sha || res.hash || "";
      const fileCount = res.files_synced ?? res.files_committed ?? res.file_count ?? 0;
      const shortSha = sha ? sha.slice(0, 7) : "";
      setShowSyncModal(false);
      setSyncMessage("");
      onNotify?.(
        "success",
        shortSha
          ? `Synced ${fileCount} ${fileCount === 1 ? "file" : "files"} from Drive → Git commit ${shortSha}.`
          : `Synced ${fileCount} ${fileCount === 1 ? "file" : "files"} from Drive → "${repoName}".`
      );

      // Immediately refresh repo commits, branches, Git tree, and repo list
      const detail = await api.getArtifactRepo(repoName);
      const nextRef = res.branch || detail.repo.defaultBranch || selectedRef || "main";
      setSelectedRef(nextRef);
      setActiveFile(null);
      setRepoDetail({
        repo: detail.repo,
        remote: detail.remote || detail.repo.remote,
        commits: detail.commits || [],
        tokens: detail.tokens || [],
        branches: detail.branches?.length ? detail.branches : [nextRef],
      });
      await Promise.all([loadTree(repoName, nextRef, ""), loadRepos()]);
    } catch (err) {
      onNotify?.(
        "error",
        err instanceof Error ? err.message : "Could not sync Drive files to Git."
      );
    } finally {
      setSyncingRepo(false);
    }
  };

  const handleDeleteRepo = async (name: string) => {
    setDeletingRepo(name);
    try {
      await api.deleteArtifactRepo(name);
      setConfirmDeleteRepo(null);
      if (selectedRepoName === name) {
        setSelectedRepoName(null);
        setRepoDetail(null);
      }
      setRepos((prev) => prev.filter((r) => r.name !== name));
      onNotify?.("info", `Deleted repository "${name}".`);
    } catch (err) {
      onNotify?.("error", err instanceof Error ? err.message : "Could not delete repository.");
    } finally {
      setDeletingRepo(null);
    }
  };

  const pathSegments = useMemo(
    () => (treePath ? treePath.split("/").filter(Boolean) : []),
    [treePath]
  );

  const fileLines = useMemo(
    () => (activeFile ? activeFile.content.replace(/\r\n/g, "\n").split("\n") : []),
    [activeFile]
  );

  return (
    <div className="page-container">
      {/* Header */}
      <div className="page-header">
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "0.55rem", flexWrap: "wrap" }}>
            <h1>Cloudflare Artifacts — Git-Native Drives</h1>
            <span className="pill-accent">env.ARTIFACTS + R2 Hybrid</span>
          </div>
          <p className="page-subtitle">
            Store code, specs, and docs in real Git repositories on Cloudflare Artifacts with instant zero-copy
            agent forks and short-lived Git tokens, while offloading large binaries and media to R2.
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setActiveForm((prev) => (prev === "create" ? "none" : "create"))}
          >
            <IconPlus size={14} />
            <span>New Git Repo</span>
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={() => setActiveForm((prev) => (prev === "import" ? "none" : "import"))}
          >
            <IconSparkles size={14} />
            <span>Import from GitHub</span>
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void loadRepos()}>
            Refresh
          </button>
        </div>
      </div>

      {!bindingAvailable && (
        <div className="info-note">
          <IconShield size={16} />
          <div>
            <strong>Cloudflare Artifacts binding notice:</strong> Your Worker is running in fallback/preview mode
            until the <code>ARTIFACTS</code> namespace is provisioned with <code>wrangler deploy</code>.
          </div>
        </div>
      )}

      {error && <div className="alert alert-error">{error}</div>}

      {/* One-Time Token Reveal & Copyable Git Clone Banner */}
      {tokenBanner && (
        <div className="secret-banner" style={{ flexDirection: "column", alignItems: "stretch" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "0.75rem", flexWrap: "wrap" }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                <strong>{tokenBanner.label}</strong>
                <span className="pill-accent">{tokenBanner.repoName}</span>
                <span className="pill-soft">scope: {tokenBanner.scope}</span>
                {tokenBanner.expiresAt && (
                  <span className="pill-warn">expires {formatDateTime(tokenBanner.expiresAt)}</span>
                )}
              </div>
              <p className="muted" style={{ fontSize: 12.5, marginTop: "0.2rem" }}>
                This Git token is revealed once. Copy the clone command below to hand off to an agent or terminal.
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setTokenBanner(null)}>
              Dismiss
            </button>
          </div>

          <div className="command-bar">
            <code>{tokenBanner.cloneCommand}</code>
            <div style={{ display: "flex", gap: "0.35rem", flexShrink: 0 }}>
              <CopyButton text={tokenBanner.cloneCommand} label="Copy clone" variant="primary" />
              <CopyButton text={tokenBanner.token} label="Copy token" variant="secondary" />
            </div>
          </div>
        </div>
      )}

      {/* New Git Repo Form */}
      {activeForm === "create" && (
        <div className="surface-card">
          <div className="card-head">
            <div>
              <h3>Create Git-Native Repository</h3>
              <p className="muted" style={{ fontSize: 13 }}>
                Creates a new Cloudflare Artifacts repository optionally linked to an OpenDrive drive.
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setActiveForm("none")}>
              Cancel
            </button>
          </div>

          <form className="stack-form" onSubmit={handleCreateRepo}>
            <div className="form-row-2">
              <label className="field">
                <span>Repository name</span>
                <input
                  type="text"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="e.g. product-specs"
                />
              </label>
              <label className="field">
                <span>Default branch</span>
                <input
                  type="text"
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                  placeholder="main"
                />
              </label>
            </div>
            <div className="form-row-2">
              <label className="field">
                <span>Link to Drive (optional)</span>
                <select value={newDriveId} onChange={(e) => setNewDriveId(e.target.value)}>
                  <option value="">Standalone Artifact repo</option>
                  {drives.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>Description (optional)</span>
                <input
                  type="text"
                  value={newDesc}
                  onChange={(e) => setNewDesc(e.target.value)}
                  placeholder="Docs, prompts, and codebase"
                />
              </label>
            </div>
            {newDriveId ? (
              <label className="toggle-inline">
                <input
                  type="checkbox"
                  checked={seedWithDriveFiles}
                  onChange={(e) => setSeedWithDriveFiles(e.target.checked)}
                />
                <span>
                  Seed with current drive files right away
                  {driveMap.get(newDriveId) ? ` (${driveMap.get(newDriveId)?.name})` : ""}
                </span>
              </label>
            ) : (
              <p className="muted" style={{ fontSize: 12.5, margin: 0 }}>
                Standalone mode: creates a clean, empty Git repository with no files copied from any drive.
              </p>
            )}
            <div>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={submittingCreate || !slugifyRepoName(newName)}
              >
                <IconPlus size={14} />
                <span>
                  {submittingCreate
                    ? seedWithDriveFiles && newDriveId
                      ? "Creating & syncing drive..."
                      : "Creating..."
                    : "Create Git Repository"}
                </span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Import from GitHub Form */}
      {activeForm === "import" && (
        <div className="surface-card">
          <div className="card-head">
            <div>
              <h3>Import Existing Git Repository</h3>
              <p className="muted" style={{ fontSize: 13 }}>
                Clone any public or private GitHub / Git HTTPS repository directly into Cloudflare Artifacts.
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setActiveForm("none")}>
              Cancel
            </button>
          </div>

          <form className="stack-form" onSubmit={handleImportRepo}>
            <div className="form-row-2">
              <label className="field">
                <span>GitHub / Git HTTPS URL</span>
                <input
                  type="url"
                  required
                  value={importUrl}
                  onChange={(e) => setImportUrl(e.target.value)}
                  placeholder="https://github.com/org/repo.git"
                />
              </label>
              <label className="field">
                <span>Target Artifact name</span>
                <input
                  type="text"
                  value={importName}
                  onChange={(e) => setImportName(e.target.value)}
                  placeholder="Auto-filled from URL if blank"
                />
              </label>
            </div>
            <div className="form-row-2">
              <label className="field">
                <span>Link to Drive (optional)</span>
                <select value={importDriveId} onChange={(e) => setImportDriveId(e.target.value)}>
                  <option value="">Standalone Artifact repo</option>
                  {drives.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span>GitHub PAT (only for private repos)</span>
                <input
                  type="password"
                  value={importToken}
                  onChange={(e) => setImportToken(e.target.value)}
                  placeholder="ghp_... (optional)"
                />
              </label>
            </div>
            <label className="field">
              <span>Description (optional)</span>
              <input
                type="text"
                value={importDesc}
                onChange={(e) => setImportDesc(e.target.value)}
                placeholder="Imported repository notes"
              />
            </label>
            <div>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={submittingImport || !importUrl.trim()}
              >
                <IconSparkles size={14} />
                <span>{submittingImport ? "Importing..." : "Import into Artifacts"}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Zero-Copy Fork for Agent Modal/Panel */}
      {forkSource && (
        <div
          className="surface-card"
          style={{
            borderColor: "var(--accent)",
            background: "linear-gradient(180deg, var(--accent-soft) 0%, var(--surface) 45%)",
          }}
        >
          <div className="card-head">
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                <h3>Fork for Agent (Zero-Copy)</h3>
                <span className="pill-accent">from {forkSource.name}</span>
              </div>
              <p className="muted" style={{ fontSize: 13 }}>
                Instantly clones Git refs with 0 duplicated pack storage, mints a short-lived push token for your
                agent, and opens an Agent PR for human review.
              </p>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setForkSource(null)}>
              Cancel
            </button>
          </div>

          <form className="stack-form" onSubmit={handleCreateFork}>
            <div className="form-row-2">
              <label className="field">
                <span>Agent task / PR title</span>
                <input
                  type="text"
                  required
                  value={forkTitle}
                  onChange={(e) => setForkTitle(e.target.value)}
                  placeholder="e.g. Update Q4 pricing spec & API examples"
                />
              </label>
              <label className="field">
                <span>Fork repository name</span>
                <input
                  type="text"
                  value={forkName}
                  onChange={(e) => setForkName(e.target.value)}
                  placeholder={`${forkSource.name}-agent-fork`}
                />
              </label>
            </div>

            <label className="field">
              <span>Instructions / summary (optional)</span>
              <input
                type="text"
                value={forkDesc}
                onChange={(e) => setForkDesc(e.target.value)}
                placeholder="Context for reviewers and sandbox checks"
              />
            </label>

            <div className="field">
              <span>Agent push token TTL</span>
              <div className="chip-group">
                {TTL_OPTIONS.map((opt) => (
                  <button
                    key={opt.seconds}
                    type="button"
                    className={`chip ${forkTtl === opt.seconds ? "active" : ""}`}
                    onClick={() => setForkTtl(opt.seconds)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <label className="toggle-inline">
              <input
                type="checkbox"
                checked={forkCreateProposal}
                onChange={(e) => setForkCreateProposal(e.target.checked)}
              />
              <span>Automatically open an Agent PR in the merge queue</span>
            </label>

            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
              <button
                type="submit"
                className="btn btn-primary btn-sm"
                disabled={forking || !forkTitle.trim()}
              >
                <IconSparkles size={14} />
                <span>{forking ? "Forking..." : "Create Zero-Copy Fork & Mint Token"}</span>
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setForkSource(null)}>
                Cancel
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Repository List */}
      <div className="surface-card">
        <div className="card-head">
          <div>
            <h3>Artifact Repositories ({repos.length})</h3>
            <p className="muted" style={{ fontSize: 13 }}>
              Standard Git repositories backed by Cloudflare Artifacts — cloneable from any terminal or AI coding agent.
            </p>
          </div>
        </div>

        {loading ? (
          <p className="muted">Loading Git repositories...</p>
        ) : repos.length === 0 ? (
          <div style={{ padding: "1.25rem 0.5rem", textAlign: "center", display: "flex", flexDirection: "column", alignItems: "center", gap: "0.6rem" }}>
            <p className="muted">
              No Git repositories yet. Create a fresh Git-native repo or import one from GitHub.
            </p>
            <div style={{ display: "flex", gap: "0.5rem", flexWrap: "wrap" }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setActiveForm("create")}>
                <IconPlus size={14} />
                <span>New Git Repo</span>
              </button>
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => setActiveForm("import")}>
                <IconSparkles size={14} />
                <span>Import from GitHub</span>
              </button>
            </div>
          </div>
        ) : (
          <div className="item-list" style={{ marginTop: 0 }}>
            {repos.map((repo) => {
              const linkedDrive = repo.drive_id ? driveMap.get(repo.drive_id) : undefined;
              const isSelected = selectedRepoName === repo.name;
              const forkOrigin = repo.parent_repo_name || (repo.source && !repo.source.startsWith("http") ? repo.source : null);
              return (
                <div
                  key={repo.id || repo.name}
                  className="list-row"
                  style={{
                    flexWrap: "wrap",
                    borderColor: isSelected ? "var(--accent)" : undefined,
                    background: isSelected ? "var(--accent-soft)" : undefined,
                  }}
                >
                  <div style={{ minWidth: 220, flex: 1 }}>
                    <div className="row-title">
                      <strong>{repo.name}</strong>
                      <span className="pill-soft" style={{ fontFamily: "var(--font-mono)", fontSize: 11.5 }}>
                        {repo.defaultBranch || "main"}
                      </span>
                      {linkedDrive ? (
                        <span className="pill-accent">Drive: {linkedDrive.name}</span>
                      ) : (
                        <span className="pill-soft">Standalone</span>
                      )}
                      {forkOrigin && <span className="pill-warn">Fork of {forkOrigin}</span>}
                      {repo.source && repo.source.startsWith("http") && (
                        <span className="pill-soft">Imported</span>
                      )}
                      {repo.readOnly && <span className="pill-muted">Read-only</span>}
                    </div>
                    <div className="row-sub">
                      {repo.description ? `${repo.description} · ` : ""}
                      Last push: {formatDateTime(repo.lastPushAt)} · Updated {formatDateTime(repo.updatedAt)}
                    </div>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "0.4rem", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${isSelected ? "btn-primary" : "btn-secondary"}`}
                      onClick={() => void openRepoExplorer(repo.name, "files")}
                    >
                      <span>{isSelected ? "Browsing" : "Browse"}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => openForkModal(repo)}
                    >
                      <IconSparkles size={13} />
                      <span>Fork for Agent</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      disabled={mintingFor === repo.name}
                      onClick={() => void handleMintToken(repo, "write", 3600)}
                    >
                      <IconKey size={13} />
                      <span>{mintingFor === repo.name ? "Minting..." : "Mint Git Token"}</span>
                    </button>
                    {isAdmin &&
                      (confirmDeleteRepo === repo.name ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setConfirmDeleteRepo(null)}
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger-soft btn-sm"
                            disabled={deletingRepo === repo.name}
                            onClick={() => void handleDeleteRepo(repo.name)}
                          >
                            <span>{deletingRepo === repo.name ? "Deleting..." : "Confirm Delete"}</span>
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-sm"
                          title="Delete repository"
                          onClick={() => setConfirmDeleteRepo(repo.name)}
                        >
                          <IconTrash size={13} />
                          <span>Delete</span>
                        </button>
                      ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Interactive Repo Explorer */}
      {selectedRepoName && (
        <div className="surface-card">
          <div className="card-head" style={{ flexWrap: "wrap" }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                <h3>Repo Explorer — {selectedRepoName}</h3>
                <span className="pill-soft" style={{ fontFamily: "var(--font-mono)" }}>
                  {selectedRef}
                </span>
                {repoDetail?.repo.drive_id ? (
                  <span className="pill-accent">
                    Drive: {driveMap.get(repoDetail.repo.drive_id)?.name || repoDetail.repo.drive_id}
                  </span>
                ) : (
                  <span className="pill-soft">Standalone</span>
                )}
                {repoDetail?.repo.parent_repo_name && (
                  <span className="pill-warn">Fork of {repoDetail.repo.parent_repo_name}</span>
                )}
              </div>
              {repoDetail?.remote && (
                <div style={{ marginTop: "0.35rem", display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                  <code style={{ fontSize: 12 }}>{repoDetail.remote}</code>
                  <CopyButton text={`git clone ${repoDetail.remote}`} label="Copy remote" variant="ghost" />
                </div>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
              {repoDetail?.repo.drive_id ? (
                <>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={syncingRepo || loadingDetail}
                    title="Commit current linked OpenDrive files directly into this Git repository"
                    onClick={() =>
                      void handleSyncDriveToGit(selectedRepoName, {
                        driveId: repoDetail.repo.drive_id || undefined,
                      })
                    }
                  >
                    <IconGitBranch size={13} />
                    <span>{syncingRepo ? "Syncing Drive..." : "Sync Drive → Git"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary btn-sm"
                    disabled={syncingRepo || loadingDetail}
                    title="Choose source drive and custom Git commit message"
                    onClick={() => {
                      setSyncDriveId(repoDetail.repo.drive_id || activeDriveId || drives[0]?.id || "");
                      setShowSyncModal((v) => !v);
                    }}
                  >
                    <IconUpload size={13} />
                    <span>Commit options</span>
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  disabled={syncingRepo || loadingDetail}
                  title="Optionally copy files from one of your drives into this standalone repo"
                  onClick={() => {
                    setSyncDriveId(activeDriveId || drives[0]?.id || "");
                    setShowSyncModal((v) => !v);
                  }}
                >
                  <IconUpload size={13} />
                  <span>Import from Drive...</span>
                </button>
              )}

              {repoDetail?.branches && repoDetail.branches.length > 1 && (
                <select
                  value={selectedRef}
                  onChange={(e) => {
                    const nextRef = e.target.value;
                    setSelectedRef(nextRef);
                    setActiveFile(null);
                    void loadTree(selectedRepoName, nextRef, "");
                  }}
                  style={{ padding: "0.3rem 0.55rem", fontSize: 12.5 }}
                >
                  {repoDetail.branches.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              )}

              <div className="segmented-mini" role="tablist" aria-label="Repository explorer tabs">
                <button
                  type="button"
                  className={explorerTab === "files" ? "active" : ""}
                  onClick={() => setExplorerTab("files")}
                >
                  Files (Git Tree)
                </button>
                <button
                  type="button"
                  className={explorerTab === "commits" ? "active" : ""}
                  onClick={() => setExplorerTab("commits")}
                >
                  Commits ({repoDetail?.commits.length ?? 0})
                </button>
                <button
                  type="button"
                  className={explorerTab === "tokens" ? "active" : ""}
                  onClick={() => setExplorerTab("tokens")}
                >
                  Access Tokens ({repoDetail?.tokens.length ?? 0})
                </button>
              </div>

              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  setSelectedRepoName(null);
                  setRepoDetail(null);
                  setActiveFile(null);
                  setShowSyncModal(false);
                }}
              >
                Close
              </button>
            </div>
          </div>

          {showSyncModal && (
            <form
              className="stack-form"
              style={{
                padding: "0.85rem 1rem",
                marginBottom: "0.9rem",
                background: "var(--accent-soft)",
                border: "1px solid var(--accent-border)",
                borderRadius: "var(--radius-md)",
              }}
              onSubmit={(e) => {
                e.preventDefault();
                void handleSyncDriveToGit(selectedRepoName, {
                  driveId: syncDriveId || activeDriveId,
                  message: syncMessage,
                });
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
                <strong style={{ fontSize: 13.5 }}>Sync Drive → Git Commit</strong>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setShowSyncModal(false)}
                >
                  Cancel
                </button>
              </div>
              <div className="form-row-2">
                <label className="field">
                  <span>Source OpenDrive</span>
                  <select
                    value={syncDriveId}
                    onChange={(e) => setSyncDriveId(e.target.value)}
                  >
                    {drives.map((d) => (
                      <option key={d.id} value={d.id}>
                        {d.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>Git commit message</span>
                  <input
                    type="text"
                    value={syncMessage}
                    onChange={(e) => setSyncMessage(e.target.value)}
                    placeholder="e.g. Snapshot specs & notes from OpenDrive"
                  />
                </label>
              </div>
              <div style={{ display: "flex", gap: "0.45rem", alignItems: "center", flexWrap: "wrap" }}>
                <button
                  type="submit"
                  className="btn btn-primary btn-sm"
                  disabled={syncingRepo}
                >
                  <IconGitBranch size={13} />
                  <span>{syncingRepo ? "Committing..." : "Sync Drive → Git Commit"}</span>
                </button>
                <span className="muted" style={{ fontSize: 12 }}>
                  Commits live drive text &amp; code files directly to <code>{selectedRepoName}</code>.
                </span>
              </div>
            </form>
          )}

          {loadingDetail ? (
            <p className="muted">Loading repository metadata from Cloudflare Artifacts...</p>
          ) : explorerTab === "files" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
              {/* Breadcrumb path bar */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "0.5rem",
                  flexWrap: "wrap",
                  padding: "0.45rem 0.7rem",
                  background: "var(--surface-subtle)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-sm)",
                }}
              >
                <div className="breadcrumbs">
                  <button
                    type="button"
                    className={`crumb ${pathSegments.length === 0 ? "current" : ""}`}
                    onClick={() => {
                      setActiveFile(null);
                      void loadTree(selectedRepoName, selectedRef, "");
                    }}
                  >
                    {selectedRepoName}
                  </button>
                  {pathSegments.map((seg, idx) => {
                    const segPath = pathSegments.slice(0, idx + 1).join("/");
                    const isLast = idx === pathSegments.length - 1;
                    return (
                      <React.Fragment key={segPath}>
                        <span className="crumb-sep">
                          <IconChevronRight size={13} />
                        </span>
                        <button
                          type="button"
                          className={`crumb ${isLast ? "current" : ""}`}
                          onClick={() => {
                            setActiveFile(null);
                            void loadTree(selectedRepoName, selectedRef, segPath);
                          }}
                        >
                          {seg}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </div>
                {treePath && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={() => {
                      const parent = pathSegments.slice(0, -1).join("/");
                      setActiveFile(null);
                      void loadTree(selectedRepoName, selectedRef, parent);
                    }}
                  >
                    Up one folder
                  </button>
                )}
              </div>

              {/* Tree + File Reader grid */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: activeFile ? "minmax(230px, 310px) minmax(0, 1fr)" : "1fr",
                  gap: "0.9rem",
                  alignItems: "start",
                }}
              >
                <div
                  style={{
                    border: "1px solid var(--border)",
                    borderRadius: "var(--radius-md)",
                    overflow: "hidden",
                    background: "var(--bg)",
                  }}
                >
                  {loadingTree ? (
                    <div style={{ padding: "1rem" }} className="muted">
                      Reading Git tree...
                    </div>
                  ) : treeEntries.length === 0 ? (
                    <div
                      style={{
                        padding: "1.1rem",
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "flex-start",
                        gap: "0.6rem",
                      }}
                      className="muted"
                    >
                      {repoDetail?.repo.drive_id ? (
                        <>
                          <span>
                            Empty repository or folder. Sync your linked drive files in 1 click or mint a write token to push.
                          </span>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={syncingRepo}
                            onClick={() =>
                              void handleSyncDriveToGit(selectedRepoName, {
                                driveId: repoDetail.repo.drive_id || undefined,
                              })
                            }
                          >
                            <IconGitBranch size={13} />
                            <span>{syncingRepo ? "Syncing Drive..." : "Sync Drive → Git Commit"}</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <span>
                            Empty standalone Git repository. Mint a write token to <code>git push</code> your own files, or click{" "}
                            <strong>Import from Drive...</strong> above if you want to pull files from a drive.
                          </span>
                          {repoDetail?.repo && (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              disabled={mintingFor === repoDetail.repo.name}
                              onClick={() => void handleMintToken(repoDetail.repo, "write", 3600)}
                            >
                              <IconKey size={13} />
                              <span>
                                {mintingFor === repoDetail.repo.name ? "Minting..." : "Mint Git Push Token"}
                              </span>
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column" }}>
                      {treeEntries.map((entry) => {
                        const fullPath = treePath ? `${treePath}/${entry.name}` : entry.name;
                        const isSelectedFile = activeFile?.path === fullPath;
                        return (
                          <button
                            key={`${entry.type}:${entry.name}`}
                            type="button"
                            className={`file-row ${isSelectedFile ? "selected" : ""}`}
                            style={{
                              borderRadius: 0,
                              borderBottom: "1px solid var(--border)",
                            }}
                            onClick={() => void handleOpenTreeEntry(entry)}
                          >
                            {entry.type === "tree" ? (
                              <IconFolderSolid size={15} className="row-folder-icon" />
                            ) : (
                              <IconFile size={15} className="row-file-icon" />
                            )}
                            <span className="row-main truncate" style={{ fontSize: 13.2 }}>
                              {entry.name}
                              {entry.type === "tree" ? "/" : ""}
                            </span>
                            <span className="version-pill" title={`Mode ${entry.mode}`}>
                              {entry.hash.slice(0, 7)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>

                {(loadingFile || activeFile) && (
                  <div
                    style={{
                      border: "1px solid var(--border)",
                      borderRadius: "var(--radius-md)",
                      overflow: "hidden",
                      background: "var(--surface)",
                      minWidth: 0,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "0.6rem",
                        padding: "0.5rem 0.75rem",
                        borderBottom: "1px solid var(--border)",
                        background: "var(--surface-subtle)",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", minWidth: 0 }}>
                        <code style={{ fontWeight: 600 }}>{activeFile?.path || "Loading..."}</code>
                        {activeFile && !activeFile.binary && (
                          <span className="pill-soft">{fileLines.length} lines</span>
                        )}
                      </div>
                      {activeFile && !activeFile.binary && (
                        <CopyButton text={activeFile.content} label="Copy file" variant="secondary" />
                      )}
                    </div>

                    {loadingFile ? (
                      <div style={{ padding: "1.2rem" }} className="muted">
                        Reading blob from env.ARTIFACTS...
                      </div>
                    ) : activeFile?.binary ? (
                      <div style={{ padding: "1.25rem" }} className="muted">
                        Binary file ({activeFile.size ?? 0} bytes). Clone the repo locally to inspect binary contents.
                      </div>
                    ) : (
                      <div
                        className="code-surface"
                        style={{
                          border: "none",
                          borderRadius: 0,
                          maxHeight: 460,
                          overflow: "auto",
                          padding: "0.65rem 0",
                        }}
                      >
                        <table style={{ width: "100%", borderCollapse: "collapse" }}>
                          <tbody>
                            {fileLines.map((line, i) => (
                              <tr key={i}>
                                <td
                                  style={{
                                    width: 44,
                                    textAlign: "right",
                                    padding: "0 0.75rem 0 0.45rem",
                                    color: "var(--muted)",
                                    userSelect: "none",
                                    fontSize: 11.5,
                                    verticalAlign: "top",
                                  }}
                                >
                                  {i + 1}
                                </td>
                                <td
                                  style={{
                                    paddingRight: "0.9rem",
                                    whiteSpace: "pre",
                                    color: "var(--text)",
                                  }}
                                >
                                  {line || " "}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </div>
          ) : explorerTab === "commits" ? (
            <div className="item-list" style={{ marginTop: 0 }}>
              {!repoDetail || repoDetail.commits.length === 0 ? (
                <p className="muted">No commits pushed yet.</p>
              ) : (
                repoDetail.commits.map((commit) => (
                  <div key={commit.hash} className="list-row" style={{ flexWrap: "wrap" }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div className="row-title">
                        <IconHistory size={14} className="accent-icon" />
                        <strong>{commit.message.split("\n")[0]}</strong>
                      </div>
                      <div className="row-sub">
                        <span>{commit.author?.name || "Unknown"}</span>
                        {commit.author?.email ? ` <${commit.author.email}>` : ""} ·{" "}
                        {formatDateTime(commit.committedAt || commit.authoredAt)}
                      </div>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
                      <code style={{ fontSize: 12 }}>{commit.hash.slice(0, 7)}</code>
                      <CopyButton text={commit.hash} label="SHA" variant="ghost" />
                    </div>
                  </div>
                ))
              )}
            </div>
          ) : (
            /* Access Tokens Tab */
            <div style={{ display: "flex", flexDirection: "column", gap: "0.9rem" }}>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "0.75rem",
                  flexWrap: "wrap",
                  padding: "0.8rem 0.95rem",
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: "var(--radius-md)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap" }}>
                  <span style={{ fontSize: 13, fontWeight: 600 }}>Mint new Git token:</span>
                  <div className="segmented-mini">
                    <button
                      type="button"
                      className={mintScope === "read" ? "active" : ""}
                      onClick={() => setMintScope("read")}
                    >
                      Read-only
                    </button>
                    <button
                      type="button"
                      className={mintScope === "write" ? "active" : ""}
                      onClick={() => setMintScope("write")}
                    >
                      Read + Push
                    </button>
                  </div>
                  <select
                    value={mintTtl}
                    onChange={(e) => setMintTtl(Number(e.target.value))}
                    style={{ padding: "0.3rem 0.55rem", fontSize: 12.5 }}
                  >
                    {TTL_OPTIONS.map((opt) => (
                      <option key={opt.seconds} value={opt.seconds}>
                        TTL: {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {repoDetail?.repo && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={mintingFor === repoDetail.repo.name}
                    onClick={() => void handleMintToken(repoDetail.repo, mintScope, mintTtl)}
                  >
                    <IconKey size={14} />
                    <span>
                      {mintingFor === repoDetail.repo.name ? "Minting..." : "Mint Read/Write Token"}
                    </span>
                  </button>
                )}
              </div>

              {!repoDetail || repoDetail.tokens.length === 0 ? (
                <p className="muted">No Git access tokens have been minted for this repository yet.</p>
              ) : (
                <div className="item-list" style={{ marginTop: 0 }}>
                  {repoDetail.tokens.map((tok) => (
                    <div key={tok.id} className="list-row" style={{ flexWrap: "wrap" }}>
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row-title">
                          <code>{tok.id}</code>
                          <span className={tok.scope === "write" ? "pill-accent" : "pill-soft"}>
                            {tok.scope}
                          </span>
                          <span
                            className={
                              tok.state === "active"
                                ? "pill-ok"
                                : tok.state === "expired"
                                  ? "pill-warn"
                                  : "pill-muted"
                            }
                          >
                            {tok.state === "active" && <IconCheck size={11} />} {tok.state}
                          </span>
                        </div>
                        <div className="row-sub" style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
                          <IconClock size={12} />
                          <span>Created {formatDateTime(tok.createdAt)}</span>
                          <span>·</span>
                          <span>Expires {formatDateTime(tok.expiresAt)}</span>
                        </div>
                      </div>

                      {tok.state === "active" && (
                        <button
                          type="button"
                          className="btn btn-danger-soft btn-sm"
                          disabled={revokingTokenId === tok.id}
                          onClick={() => void handleRevokeToken(selectedRepoName, tok.id)}
                        >
                          <span>{revokingTokenId === tok.id ? "Revoking..." : "Revoke"}</span>
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
