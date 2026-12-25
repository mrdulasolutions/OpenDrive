import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  OpenDriveApi,
  type ApiKeyEntry,
  type BrandingConfig,
  type Drive,
  type DriveEvent,
  type FileDiffResult,
  type FileEntry,
  type FileLeaseEntry,
  type FuzzyFileHit,
  type GrepMatch,
  type NetworkAuthConfig,
  type OrgEntry,
  type PresenceEntry,
  type RevisionEntry,
  type SandboxTokenEntry,
  type SemanticSearchHit,
  type UsageSummary,
  type WorkspaceMember,
} from "./api";
import { AgentPRsPanel } from "./components/AgentPRsPanel";
import { ArtifactsPanel } from "./components/ArtifactsPanel";
import { LogoFinder } from "./components/BrandLogos";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectAI } from "./components/ConnectAI";
import { draftKey, WebConsent, webConsent } from "./components/WebConnect";
import { CopyButton } from "./components/CopyButton";
import { DiffViewer } from "./components/DiffViewer";
import { FilePreview } from "./components/FilePreview";
import { FinderGuide } from "./components/FinderGuide";
import { isMac, useFinder } from "./components/useFinder";
import { GettingStartedCard } from "./components/GettingStartedCard";
import {
  ReviewsAndApprovalsPanel,
  SharesPanel,
  SnapshotsPanel,
} from "./components/GovernancePanels";
import {
  BlackboardPanel,
  CommentsDrawer,
  OutlineView,
  PresenceBar,
} from "./components/MultiplayerDrawer";
import { SettingsPanel, type SettingsTab } from "./components/SettingsPanel";
import { canUsePasskeys, passkeyError } from "./components/Passkeys";
import { ShareLanding } from "./components/ShareLanding";
import {
  BrandLogo,
  IconActivity,
  IconCheck,
  IconChevronRight,
  IconClock,
  IconDownload,
  IconEye,
  IconEyeOff,
  IconFile,
  IconFolder,
  IconFolderSolid,
  IconGitBranch,
  IconGitPR,
  IconHistory,
  IconLayers,
  IconKey,
  IconLogOut,
  IconMoon,
  IconPlus,
  IconSearch,
  IconSettings,
  IconShield,
  IconSidebar,
  IconSparkles,
  IconSun,
  IconTrash,
  IconUpload,
  IconUsers,
} from "./icons";

type View =
  | "files"
  | "trash"
  | "artifacts"
  | "prs"
  | "reviews"
  | "snapshots"
  | "shares"
  | "blackboard"
  | "finder"
  | "agents"
  | "activity"
  | "settings";

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function timeAgo(iso: string): string {
  const diff = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (diff < 15) return "Just now";
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return new Date(iso).toLocaleDateString();
}

function friendlyEventText(ev: DriveEvent): string {
  const map: Record<string, string> = {
    "file.created": "created",
    "file.updated": "edited",
    "file.merged": "auto-merged",
    "file.conflict": "saved a conflict copy of",
    "file.deleted": "moved to trash",
    "file.restored": "restored",
    "file.purged": "permanently removed",
    "lease.acquired": "started editing",
    "lease.released": "finished editing",
    "snapshot.created": "saved snapshot",
    "snapshot.restored": "restored snapshot",
    "approval.created": "proposed a change to",
    "approval.approved": "approved change to",
  };
  return map[ev.type] || ev.type;
}

function applyAccentCss(hex: string) {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const darken = (v: number) => Math.max(0, Math.round(v * 0.82));
  const hover = `#${darken(r).toString(16).padStart(2, "0")}${darken(g).toString(16).padStart(2, "0")}${darken(b).toString(16).padStart(2, "0")}`;
  const root = document.documentElement.style;
  root.setProperty("--accent", hex);
  root.setProperty("--accent-hover", hover);
  root.setProperty("--accent-soft", `rgba(${r}, ${g}, ${b}, 0.10)`);
  root.setProperty("--accent-border", `rgba(${r}, ${g}, ${b}, 0.32)`);
}

export function App() {
  const [theme, setTheme] = useState<"light" | "dark">(
    () => (localStorage.getItem("opendrive_theme") as "light" | "dark") || "light"
  );
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(
    () => localStorage.getItem("opendrive_sidebar_collapsed") === "1"
  );
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [editorFontSize, setEditorFontSize] = useState<"sm" | "md" | "lg">(
    () => (localStorage.getItem("opendrive_editor_font") as "sm" | "md" | "lg") || "md"
  );
  const [cmdOpen, setCmdOpen] = useState(false);

  const [token, setToken] = useState<string>(
    () => localStorage.getItem("opendrive_token") || sessionStorage.getItem("opendrive_token") || ""
  );
  const [bootstrapped, setBootstrapped] = useState<boolean | null>(null);
  const [authInput, setAuthInput] = useState("");
  const [showAuthInput, setShowAuthInput] = useState(false);
  const [rememberDevice, setRememberDevice] = useState(false);
  const signingOut = useRef(false);
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState<string | null>(null);
  const recoveryCardInputRef = useRef<HTMLInputElement | null>(null);
  const [setupForm, setSetupForm] = useState({
    org_name: "My Team",
    workspace_name: "Work",
    drive_name: "Shared Files",
  });
  const [bootstrapSecret, setBootstrapSecret] = useState<string | null>(null);
  const [workspaceInfo, setWorkspaceInfo] = useState<{
    name: string;
    org_name: string;
    actor: string;
    role: string;
    token_type: string;
    token_id: string;
  } | null>(null);

  const [view, setView] = useState<View>("files");
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("general");
  const [drives, setDrives] = useState<Drive[]>([]);
  const [activeDriveId, setActiveDriveId] = useState<string>("");
  const [showNewDrive, setShowNewDrive] = useState(false);
  const [newDriveName, setNewDriveName] = useState("");

  // Public share / dropbox token from URL (?share=od_shr_...)
  const [shareToken, setShareToken] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    return webConsent ? null : params.get("share");
  });

  // Files & folder browsing
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [trashFiles, setTrashFiles] = useState<FileEntry[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [folderAction, setFolderAction] = useState<"create" | "rename" | "delete" | null>(null);
  const [folderName, setFolderName] = useState("");
  const [folderError, setFolderError] = useState("");
  const [savingFolder, setSavingFolder] = useState(false);
  const [currentFolder, setCurrentFolder] = useState<string>("");
  const [searchMode, setSearchMode] = useState<"name" | "fuzzy" | "content" | "semantic">("name");
  const [searchQuery, setSearchQuery] = useState("");
  const [grepMatches, setGrepMatches] = useState<GrepMatch[] | null>(null);
  const [semanticHits, setSemanticHits] = useState<SemanticSearchHit[] | null>(null);
  const [fuzzyHits, setFuzzyHits] = useState<FuzzyFileHit[] | null>(null);
  const [leases, setLeases] = useState<FileLeaseEntry[]>([]);
  const [presence, setPresence] = useState<PresenceEntry[]>([]);
  const [followingActor, setFollowingActor] = useState<string | null>(null);
  const [pendingApprovalsCount, setPendingApprovalsCount] = useState<number>(0);
  const [openPrCount, setOpenPrCount] = useState<number>(0);
  const wsRef = useRef<WebSocket | null>(null);
  const [gettingStartedDismissed, setGettingStartedDismissed] = useState<boolean>(
    () => localStorage.getItem("opendrive_getting_started_dismissed") === "1"
  );
  const [draggingFiles, setDraggingFiles] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Editor / Preview / Diff / Outline / Comments state
  const [selectedFile, setSelectedFile] = useState<FileEntry | null>(null);
  const [docTab, setDocTab] = useState<"preview" | "edit" | "diff" | "outline" | "comments">("edit");
  const [diffData, setDiffData] = useState<FileDiffResult | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [editorText, setEditorText] = useState("");
  const [editorRev, setEditorRev] = useState<number>(1);
  const [editorDirty, setEditorDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [revisions, setRevisions] = useState<RevisionEntry[]>([]);
  const [viewingRev, setViewingRev] = useState<number | null>(null);
  const [showNewFileModal, setShowNewFileModal] = useState(false);
  const [newFilePath, setNewFilePath] = useState("");

  // Access, Branding, Team & Network
  const [apiKeys, setApiKeys] = useState<ApiKeyEntry[]>([]);
  const [sandboxTokens, setSandboxTokens] = useState<SandboxTokenEntry[]>([]);
  const [branding, setBranding] = useState<BrandingConfig>({
    brand_name: "OpenDrive",
    tagline: "Shared files for humans & AI",
    accent_color: "#c84b11",
    has_logo: false,
    logo_url: null,
  });
  const [members, setMembers] = useState<WorkspaceMember[]>([]);
  const [emailService, setEmailService] = useState<{ binding_available: boolean; from_email: string } | null>(null);
  const [orgs, setOrgs] = useState<OrgEntry[]>([]);
  const [networkAuth, setNetworkAuth] = useState<NetworkAuthConfig | null>(null);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [uploadProgress, setUploadProgress] = useState<{ filename: string; percent: number; info: string } | null>(null);

  // Live Activity
  const [events, setEvents] = useState<DriveEvent[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [polling, setPolling] = useState(false);
  const fileRequest = useRef(0);
  const openRequest = useRef(0);

  // Toast notifications
  const [toast, setToast] = useState<{ kind: "info" | "success" | "warn" | "error"; text: string } | null>(null);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("opendrive_theme", theme);
  }, [theme]);

  useEffect(() => {
    localStorage.setItem("opendrive_sidebar_collapsed", sidebarCollapsed ? "1" : "0");
  }, [sidebarCollapsed]);

  useEffect(() => {
    localStorage.setItem("opendrive_editor_font", editorFontSize);
  }, [editorFontSize]);

  useEffect(() => {
    setMobileNavOpen(false);
  }, [view, activeDriveId, settingsTab]);

  const api = useMemo(() => new OpenDriveApi("", token), [token]);
  const finder = useFinder(api);

  // Leave no file contents or keys in React state after the browser signs out.
  // A storage event reaches other tabs, including those using sessionStorage.
  const leaveSession = useCallback((expired: boolean) => {
    signingOut.current = true;
    localStorage.removeItem(draftKey);
    if (localStorage.getItem("opendrive_token") === token || !expired) localStorage.removeItem("opendrive_token");
    sessionStorage.removeItem("opendrive_token");
    wsRef.current?.close();
    sessionStorage.setItem("opendrive_signed_out", expired ? "expired" : "done");
    if (!expired) localStorage.setItem("opendrive_logout", String(Date.now()));
    window.location.replace(webConsent ? window.location.href : window.location.pathname);
  }, [token]);

  useEffect(() => {
    const expired = (e: Event) => {
      if (token && !signingOut.current && (e as CustomEvent).detail === token) leaveSession(true);
    };
    const changed = (e: StorageEvent) => {
      if (!token || signingOut.current) return;
      if (e.key === "opendrive_logout" || (e.key === "opendrive_token" && e.oldValue === token)) {
        signingOut.current = true;
        sessionStorage.removeItem("opendrive_token");
        wsRef.current?.close();
        window.location.replace(webConsent ? window.location.href : window.location.pathname);
      }
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("opendrive:expired", expired);
    window.addEventListener("storage", changed);
    window.addEventListener("pageshow", restored);
    return () => {
      window.removeEventListener("opendrive:expired", expired);
      window.removeEventListener("storage", changed);
      window.removeEventListener("pageshow", restored);
    };
  }, [token, leaveSession]);

  const notify = useCallback((kind: "info" | "success" | "warn" | "error", text: string) => {
    setToast({ kind, text });
  }, []);

  useEffect(() => {
    if (!toast || toast.kind === "error") return;
    const id = window.setTimeout(() => setToast(null), 4500);
    return () => window.clearTimeout(id);
  }, [toast]);

  // Check if instance is already set up + load white-label branding + redeem ?invite= links
  useEffect(() => {
    const publicApi = new OpenDriveApi("", "");
    const signedOut = sessionStorage.getItem("opendrive_signed_out");
    sessionStorage.removeItem("opendrive_signed_out");
    if (signedOut === "expired") setSignInError("Your sign-in expired. Please sign in again.");
    if (signedOut === "done" && !sessionStorage.getItem("opendrive_retry_logout")) {
      notify("success", "Signed out of this browser.");
    }
    if (sessionStorage.getItem("opendrive_retry_logout") && !localStorage.getItem("opendrive_token")) {
      setSigningIn(true);
      publicApi.signOut().then(() => {
        sessionStorage.removeItem("opendrive_retry_logout");
        notify("success", "Signed out of this browser.");
      })
        .catch(() => setSignInError("Local sign-in cleared. Reconnect and reload to finish signing out on the server."))
        .finally(() => setSigningIn(false));
    }
    publicApi
      .status()
      .then((s) => setBootstrapped(s.bootstrapped))
      .catch(() => setBootstrapped(true));
    publicApi
      .getBranding()
      .then((b) => setBranding(b.branding))
      .catch(() => {});

    const qs = new URLSearchParams(window.location.search);
    const inviteToken = webConsent ? null : qs.get("invite");
    if (inviteToken && inviteToken.startsWith("od_inv_")) {
      window.history.replaceState({}, "", window.location.pathname);
      publicApi
        .acceptInvite(inviteToken)
        .then((res) => {
          sessionStorage.removeItem("opendrive_token");
          localStorage.setItem("opendrive_token", res.api_key.secret);
          setToken(res.api_key.secret);
          setView("files");
          notify("success", `Welcome, ${res.email}! Your invite was accepted and you are signed in.`);
        })
        .catch((err) => {
          notify("error", err instanceof Error ? err.message : "Invite link is invalid or expired.");
        });
    }
  }, [notify]);

  useEffect(() => {
    applyAccentCss(branding.accent_color);
    document.title = `${branding.brand_name} — ${branding.tagline}`;
  }, [branding]);

  const loadWorkspaceAndDrives = useCallback(async () => {
    if (!token) return;
    try {
      const [ws, drv] = await Promise.all([api.workspace(), api.listDrives()]);
      setWorkspaceInfo({
        name: ws.workspace.name,
        org_name: ws.workspace.org_name,
        actor: ws.auth.actor,
        role: ws.auth.role,
        token_type: ws.auth.token_type,
        token_id: ws.auth.token_id || "",
      });
      setDrives(drv.drives);
      if (drv.drives.length > 0 && !activeDriveId) {
        setActiveDriveId(drv.drives[0].id);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        if (!signingOut.current) leaveSession(true);
      }
    }
  }, [api, token, activeDriveId, leaveSession]);

  useEffect(() => {
    loadWorkspaceAndDrives();
  }, [loadWorkspaceAndDrives]);

  const loadFiles = useCallback(async () => {
    if (!token || !activeDriveId) return;
    const request = ++fileRequest.current;
    try {
      setGrepMatches(null);
      setSemanticHits(null);
      setFuzzyHits(null);
      if (searchQuery.trim() && view === "files") {
        const q = searchQuery.trim();
        if (searchMode === "name") {
          const pattern = /[*?[\]{}]/.test(q) ? q : `*${q}*`;
          const [res, tree] = await Promise.all([api.globFiles(activeDriveId, pattern), api.listFiles(activeDriveId)]);
          if (request !== fileRequest.current) return;
          setFiles(res.files);
          setFolders(tree.folders);
        } else if (searchMode === "fuzzy") {
          const res = await api.fuzzyFindFiles(activeDriveId, q, 25);
          if (request !== fileRequest.current) return;
          setFuzzyHits(res.hits);
        } else if (searchMode === "semantic") {
          const res = await api.semanticSearch(activeDriveId, q, currentFolder || undefined, 15);
          if (request !== fileRequest.current) return;
          setSemanticHits(res.hits);
        } else {
          const res = await api.grepFiles(activeDriveId, q);
          if (request !== fileRequest.current) return;
          setGrepMatches(res.matches);
        }
        return;
      }

      const res = await api.listFiles(activeDriveId, true);
      if (request !== fileRequest.current) return;
      setFolders(res.folders);
      const live = res.files.filter((f) => f.deleted_at === null);
      setFiles(live);
      if (currentFolder && !res.folders.some(p => p === currentFolder || p.startsWith(currentFolder + "/")) &&
          !live.some(f => f.path.startsWith(currentFolder + "/"))) {
        setCurrentFolder("");
      }
      setTrashFiles(res.files.filter((f) => f.deleted_at !== null));
    } catch (err) {
      if (request !== fileRequest.current) return;
      notify("error", err instanceof Error ? err.message : "Could not load your files.");
    }
  }, [api, token, activeDriveId, searchQuery, searchMode, currentFolder, view, notify]);

  const loadPresenceAndApprovals = useCallback(async () => {
    if (!token || !activeDriveId) return;
    try {
      const [lRes, aRes, pRes, prRes] = await Promise.all([
        api.listLeases(activeDriveId).catch(() => ({ leases: [] })),
        api.listApprovals("pending", activeDriveId).catch(() => ({ approvals: [] })),
        api.listPresence(activeDriveId).catch(() => ({ presence: [] })),
        api.listArtifactProposals("open").catch(() => ({ proposals: [] })),
      ]);
      setLeases(lRes.leases || []);
      setPendingApprovalsCount((aRes.approvals || []).length);
      setPresence(pRes.presence || []);
      setOpenPrCount((prRes.proposals || []).length);
    } catch {
      // Non-fatal
    }
  }, [api, token, activeDriveId]);

  useEffect(() => {
    ++openRequest.current;
    setSelectedFile(null);
    setEditorDirty(false);
    setEditorText("");
    setRevisions([]);
    setFiles([]);
    setFolders([]);
    setCurrentFolder("");
    setFolderAction(null);
    setTrashFiles([]);
    setPresence([]);
  }, [activeDriveId]);

  useEffect(() => {
    if (webConsent) return;
    loadFiles();
    loadPresenceAndApprovals();
  }, [loadFiles, loadPresenceAndApprovals]);

  // Keep the connection stable while typing or changing views. Only the
  // current drive may update the UI, and remote drafts never replace local edits.
  const liveState = useRef({loadFiles, loadPresenceAndApprovals, editorDirty, selectedFile, viewingRev});
  liveState.current = {loadFiles, loadPresenceAndApprovals, editorDirty, selectedFile, viewingRev};
  useEffect(() => {
    if (webConsent || !token || !activeDriveId) return;
    let stopped = false;
    let timer: number;
    let socket: WebSocket | null = null;
    let since = 0;
    let retry = 1000;
    setEvents([]);
    setPolling(false);

    function refresh() {
      void liveState.current.loadFiles();
      void liveState.current.loadPresenceAndApprovals();
    }

    async function journal() {
      const page = await api.listEvents(activeDriveId, since);
      if (stopped) return;
      since = Math.max(since, page.latest_seq);
      if (page.events.length) {
        setEvents((old) => [...page.events].reverse().concat(old).slice(0, 200));
        refresh();
      }
    }

    async function poll() {
      if (stopped || signingOut.current) return;
      try {
        await journal();
        if (!stopped) setPolling(true);
      } catch {
        if (!stopped) setPolling(false);
      }
      if (!stopped) timer = window.setTimeout(poll, 5000);
    }

    function reconnect() {
      if (stopped || signingOut.current) return;
      setWsConnected(false);
      timer = window.setTimeout(connect, retry);
      retry = Math.min(30000, retry * 2);
    }

    async function connect() {
      try {
        const url = await api.wsEventsUrl(activeDriveId);
        if (stopped || signingOut.current) return;
        if (!url) return void poll();
        const ws = new WebSocket(url);
        wsRef.current = socket = ws;
        ws.onopen = () => {
          if (stopped) return;
          retry = 1000;
          setWsConnected(true);
          void journal().catch(() => {});
        };
        ws.onclose = (event) => {
          if (wsRef.current === ws) wsRef.current = null;
          if (stopped || signingOut.current) return;
          setWsConnected(false);
          if (event.code === 4001) return leaveSession(true);
          if (event.code === 4002) return void poll();
          reconnect();
        };
        ws.onmessage = (ev) => {
          if (stopped) return;
          try {
            const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
            if (msg.type === "presence.update" && Array.isArray(msg.presence)) {
              setPresence(msg.presence as PresenceEntry[]);
            } else if (msg.type === "doc.sync") {
              const current = liveState.current;
              if (!current.editorDirty && !current.viewingRev && current.selectedFile?.path === msg.path &&
                  typeof msg.content === "string" && msg.actor !== workspaceInfo?.actor) {
                setEditorText(msg.content);
              }
            } else if (typeof msg.seq === "number" && msg.seq > since) {
              since = msg.seq;
              setEvents((prev) => [msg as unknown as DriveEvent, ...prev.slice(0, 199)]);
              refresh();
            }
          } catch { /* Ignore keepalives. */ }
        };
      } catch (err) {
        if (stopped) return;
        if (err instanceof ApiError && err.status === 401 && !signingOut.current) leaveSession(true);
        else reconnect();
      }
    }
    void connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket?.close();
      if (wsRef.current === socket) wsRef.current = null;
      setWsConnected(false);
      setPolling(false);
    };
  }, [api, token, activeDriveId, workspaceInfo?.actor, leaveSession]);

  const loadSettingsData = useCallback(async () => {
    if (!token) return;
    try {
      const u = await api.getUsage();
      setUsage(u);
    } catch {
      // Ignore
    }
    if (workspaceInfo?.token_type !== "api_key") return;
    try {
      const [k, s, m] = await Promise.all([
        api.listKeys(),
        api.listSandboxTokens(),
        api.listMembers(),
      ]);
      setApiKeys(k.keys);
      setSandboxTokens(s.sandbox_tokens);
      setMembers(m.members);
      if (m.email_service) setEmailService(m.email_service);
      if (workspaceInfo.role === "admin") {
        const [o, n] = await Promise.all([api.listOrgs(), api.getNetworkAuth()]);
        setOrgs(o.organizations);
        setNetworkAuth(n.network_auth);
      }
    } catch {
      // Ignore
    }
  }, [api, token, workspaceInfo?.token_type, workspaceInfo?.role]);

  useEffect(() => {
    if (view === "settings") loadSettingsData();
  }, [view, loadSettingsData]);

  const openFile = useCallback(
    async (file: FileEntry, rev?: number) => {
      if (liveState.current.editorDirty && !window.confirm("Discard your unsaved changes and open this file?")) return;
      const request = ++openRequest.current;
      try {
        setView("files");
        setSelectedFile(file);
        setEditorText("");
        setEditorRev(0);
        setEditorDirty(false);
        setRevisions([]);
        setViewingRev(rev ?? null);
        setDiffData(null);
        const lowerName = file.filename.toLowerCase();
        const preferPreview =
          file.is_binary ||
          lowerName.endsWith(".md") ||
          lowerName.endsWith(".mdx") ||
          lowerName.endsWith(".csv") ||
          lowerName.endsWith(".tsv");
        setDocTab(preferPreview ? "preview" : "edit");
        const [content, revList] = await Promise.all([
          api.readFile(activeDriveId, file.document_id, rev),
          api.listRevisions(activeDriveId, file.document_id),
        ]);
        if (request !== openRequest.current) return;
        setEditorText(
          content.is_binary
            ? `This is a binary file (${content.format}, ${formatBytes(content.size_bytes)}).\nClick Download above to open it on your Mac.`
            : content.text ?? ""
        );
        setEditorRev(content.revision);
        setEditorDirty(false);
        setRevisions(revList.revisions);
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: "presence",
              actor: workspaceInfo?.actor || "human",
              path: file.path,
              line: 1,
              status: "viewing",
              intent: `Viewing ${file.filename}`,
            })
          );
        }
      } catch (err) {
        notify("error", err instanceof Error ? err.message : "Could not open file.");
      }
    },
    [api, activeDriveId, notify, workspaceInfo?.actor]
  );

  // Follow Agent (Spotlight) mode: automatically jump to the file a followed agent opens or edits
  useEffect(() => {
    if (!followingActor || editorDirty) return;
    const p = presence.find((x) => x.actor === followingActor && x.path);
    const l = leases.find((x) => x.actor === followingActor && x.path);
    const targetPath = p?.path || l?.path;
    if (targetPath && selectedFile?.path !== targetPath) {
      const match = files.find((f) => f.path === targetPath);
      if (match) void openFile(match);
    }
  }, [followingActor, presence, leases, files, selectedFile?.path, openFile, editorDirty]);

  const handleSaveFile = useCallback(async () => {
    if (!selectedFile || !editorRev || selectedFile.is_binary || saving || workspaceInfo?.role === "read") return;
    const request = openRequest.current;
    setSaving(true);
    try {
      const res = (await api.updateFile(activeDriveId, selectedFile.document_id, {
        content: editorText,
        expected_revision: editorRev,
        summary: "edited in web app",
        merge: true,
      })) as unknown as {
        file?: FileEntry;
        merged?: boolean;
        pending_approval?: boolean;
        secret_warnings?: Array<{ rule: string; line: number }>;
      };
      if (request !== openRequest.current) return;
      if (res.pending_approval) {
        notify("info", "Your edit was sent for admin approval before landing on this protected folder.");
        setEditorDirty(false);
        loadPresenceAndApprovals();
        return;
      }
      if (!res.file) return;
      setSelectedFile(res.file);
      setEditorRev(res.file.revision);
      setEditorDirty(false);
      setViewingRev(null);
      if (res.secret_warnings && res.secret_warnings.length > 0) {
        notify(
          "warn",
          `Saved ${res.file.filename}, but we spotted ${res.secret_warnings.length} possible secret(s) (e.g. ${res.secret_warnings[0].rule} on line ${res.secret_warnings[0].line}).`
        );
      } else if (res.merged) {
        notify(
          "warn",
          `Someone else edited another part of this file at the same time. We combined both changes into version ${res.file.revision}.`
        );
        const refreshed = await api.readFile(activeDriveId, res.file.document_id);
        if (request === openRequest.current) setEditorText(refreshed.text ?? "");
      } else {
        notify("success", `Saved ${res.file.filename}`);
      }
      loadFiles();
      const revList = await api.listRevisions(activeDriveId, res.file.document_id);
      if (request === openRequest.current) setRevisions(revList.revisions);
    } catch (err) {
      if (err instanceof ApiError && err.code === "stale_version") {
        notify(
          "warn",
          "Someone else changed the exact same lines. We saved your copy right next to it so nothing was lost."
        );
        loadFiles();
      } else if (err instanceof ApiError && err.code === "secrets_detected") {
        notify(
          "error",
          "Blocked: this file contains a raw secret key or private key. Remove it before saving."
        );
      } else if (err instanceof ApiError && err.code === "quota_exceeded") {
        notify("error", "Drive storage quota reached. Free up space or increase the quota in Settings → Policies & ACLs.");
      } else {
        notify("error", err instanceof Error ? err.message : "Could not save file.");
      }
    } finally {
      setSaving(false);
    }
  }, [api, activeDriveId, selectedFile, editorText, editorRev, saving, notify, loadFiles, loadPresenceAndApprovals, workspaceInfo?.role]);

  const loadSelectedDiff = useCallback(
    async (file: FileEntry, targetRev: number) => {
      if (file.is_binary) return;
      setLoadingDiff(true);
      try {
        const fromRev = Math.max(1, targetRev - 1);
        const d = await api.getFileDiff(activeDriveId, file.document_id, fromRev, targetRev);
        setDiffData(d);
      } catch (err) {
        notify("error", err instanceof Error ? err.message : "Could not load visual diff.");
      } finally {
        setLoadingDiff(false);
      }
    },
    [api, activeDriveId, notify]
  );

  // Global keyboard shortcuts: Cmd+K (Command Palette), Cmd+S (Save), [ (Collapse sidebar)
  useEffect(() => {
    if (webConsent) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!token) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCmdOpen((v) => !v);
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && selectedFile && !selectedFile.is_binary) {
        e.preventDefault();
        handleSaveFile();
        return;
      }
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (e.key === "[" && !e.metaKey && !e.ctrlKey && tag !== "INPUT" && tag !== "TEXTAREA") {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [token, selectedFile, handleSaveFile]);

  const startFolder = (action: "create" | "rename" | "delete") => {
    setFolderName(action === "rename" ? currentFolder.split("/").pop() || "" : "");
    setFolderError("");
    setFolderAction(action);
  };

  const saveFolder = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!folderAction || savingFolder) return;
    const name = folderName.trim().replace(/\\/g, "/");
    const parent = currentFolder.split("/").slice(0,-1).join("/");
    if (folderAction !== "delete" && (name.split("/").some(part => !part.trim() || part === "." || part === "..") ||
        (folderAction === "rename" && name.includes("/")))) {
      setFolderError("Choose a name for each folder. Leave out . and ..");
      return;
    }
    const target = [folderAction === "create" ? currentFolder : parent, name].filter(Boolean).join("/");
    setSavingFolder(true);
    try {
      if (folderAction === "create") {
        await api.changeFolder(activeDriveId, "POST", target);
        notify("success", "Created " + target);
      } else if (folderAction === "rename") {
        if (currentFolder !== target) await api.changeFolder(activeDriveId, "PATCH", currentFolder, target);
        setCurrentFolder(target);
      } else {
        await api.changeFolder(activeDriveId, "DELETE", currentFolder);
        setCurrentFolder(parent);
      }
      setFolderAction(null);
      setSearchQuery("");
      if (folderAction === "create" && !searchQuery) await loadFiles();
    } catch (error) {
      setFolderError(error instanceof Error ? error.message : "Could not save this folder.");
    } finally {
      setSavingFolder(false);
    }
  };

  const handleCreateFile = async (e: React.FormEvent) => {
    e.preventDefault();
    const raw = newFilePath.trim().replace(/^\/+/, "");
    if (!raw) return;
    const fullPath = currentFolder ? `${currentFolder}/${raw}` : raw;
    try {
      const res = await api.createOrWriteFile(activeDriveId, {
        path: fullPath,
        content: `# ${fullPath.split("/").pop()?.replace(/\.[^.]+$/, "") || "Untitled"}\n\n`,
        summary: "created in web app",
        create_only: true,
      });
      setNewFilePath("");
      setShowNewFileModal(false);
      setView("files");
      await loadFiles();
      await openFile(res.file);
      notify("success", `Created ${res.file.path}`);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : "Could not create file.");
    }
  };

  const handleUploadFiles = async (fileList: FileList | File[]) => {
    const arr = Array.from(fileList);
    if (arr.length === 0 || !activeDriveId) return;
    let uploaded = 0;
    for (const f of arr) {
      const targetPath = currentFolder ? `${currentFolder}/${f.name}` : f.name;
      try {
        setUploadProgress({ filename: f.name, percent: 5, info: "Starting…" });
        await api.uploadFile(activeDriveId, targetPath, f, (percent, info) => {
          setUploadProgress({ filename: f.name, percent, info });
        });
        uploaded++;
      } catch (err) {
        notify("error", `Could not upload ${f.name}: ${err instanceof Error ? err.message : "error"}`);
      }
    }
    setUploadProgress(null);
    if (uploaded > 0) {
      notify("success", `Uploaded ${uploaded} ${uploaded === 1 ? "file" : "files"}`);
      await loadFiles();
    }
  };

  const handleCreateStarterNote = async () => {
    try {
      const res = await api.createOrWriteFile(activeDriveId, {
        path: currentFolder ? `${currentFolder}/Welcome.md` : "Welcome.md",
        content:
          "# Welcome to OpenDrive\n\nThis folder stays in sync between your Mac, your teammates, and your AI assistants.\n\n- Edit files right here or open them in Finder.\n- Two people (or AI tools) can edit the same file without overwriting each other.\n- Deleted files stay in Recently Deleted for 1 hour so you can undo mistakes.\n",
        summary: "welcome note",
        create_only: true,
      });
      await loadFiles();
      await openFile(res.file);
    } catch (err) {
      notify("error", err instanceof Error ? err.message : "Could not create welcome note.");
    }
  };

  const handleBootstrap = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const res = await new OpenDriveApi("", "").bootstrap(setupForm);
      setBootstrapSecret(res.api_key.secret);
      setBootstrapped(true);
      localStorage.setItem("opendrive_token", res.api_key.secret);
      setToken(res.api_key.secret);
      notify("success", "Your drive is ready!");
    } catch (err) {
      notify("error", err instanceof Error ? err.message : "Setup failed.");
    }
  };

  const persistSessionToken = useCallback((secret: string, remember: boolean) => {
    if (remember) {
      localStorage.setItem("opendrive_token", secret);
      sessionStorage.removeItem("opendrive_token");
    } else {
      sessionStorage.setItem("opendrive_token", secret);
      localStorage.removeItem("opendrive_token");
    }
    setToken(secret);
  }, []);

  // Swap in a new key mid-session (workspace switch, key rotation, lockdown)
  // while keeping the user's "Keep me signed in" choice: a tab-only session
  // must not end up with a fresh key persisted in localStorage.
  const replaceSessionToken = useCallback(
    (secret: string) => {
      const sessionOnly =
        localStorage.getItem("opendrive_token") === null && sessionStorage.getItem("opendrive_token") !== null;
      persistSessionToken(secret, !sessionOnly);
    },
    [persistSessionToken]
  );

  const handlePasskeySignIn = async () => {
    setSigningIn(true);
    setSignInError(null);
    try {
      const marker = await api.signInWithPasskey(rememberDevice);
      sessionStorage.removeItem("opendrive_retry_logout");
      persistSessionToken(marker, rememberDevice);
      setToast(null);
      setAuthInput("");
      setView("files");
    } catch (err) {
      setSignInError(passkeyError(err));
    } finally {
      setSigningIn(false);
    }
  };

  const verifyAndSignIn = async (rawSecret: string, remember: boolean) => {
    const candidate = rawSecret.trim();
    if (!/^od_(key|sbx)_[A-Za-z0-9_-]+$/.test(candidate)) {
      setSignInError("Enter a workspace key or a drive pass.");
      return;
    }
    setSigningIn(true);
    setSignInError(null);
    try {
      const checkApi = new OpenDriveApi("", candidate);
      const ws = await checkApi.workspace();
      sessionStorage.removeItem("opendrive_retry_logout");
      persistSessionToken(candidate, remember);
      setAuthInput("");
      setShowAuthInput(false);
      setView("files");
      notify(
        "success",
        `Signed in to ${ws.workspace.name}${remember ? "." : " in this tab."}`
      );
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        setSignInError(
          "That key or pass wasn't accepted. Double-check for typos, load your Recovery Card (.txt), or ask your admin for a fresh key."
        );
      } else {
        setSignInError(err instanceof Error ? err.message : "Could not reach OpenDrive to verify your key.");
      }
    } finally {
      setSigningIn(false);
    }
  };

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    await verifyAndSignIn(authInput, rememberDevice);
  };

  const handleRecoveryCardFile = async (file: File) => {
    setSignInError(null);
    try {
      const text = await file.text();
      const match = text.match(/\b(od_(?:key|sbx)_[A-Za-z0-9_-]{12,})\b/);
      if (!match) {
        setSignInError(
          "Couldn't find an OpenDrive key (od_key_... or od_sbx_...) inside that file. Make sure you picked your opendrive-recovery-card.txt file."
        );
        return;
      }
      await verifyAndSignIn(match[1], rememberDevice);
    } catch {
      setSignInError("Could not read that file. Try pasting your key directly instead.");
    }
  };

  const handleDownloadRecoveryCard = useCallback(() => {
    const cleanOrigin = window.location.origin.replace(/\/+$/, "");
    const wsName = workspaceInfo?.name || "OpenDrive";
    const drvName = drives.find((d) => d.id === activeDriveId)?.name || drives[0]?.name || "Shared";
    const content = [
      "============================================================",
      "OPENDRIVE RECOVERY CARD — KEEP IN YOUR PASSWORD MANAGER",
      "============================================================",
      `Workspace:     ${wsName}`,
      `Default Drive: ${drvName}`,
      `Console URL:   ${cleanOrigin}`,
      `API Key:       ${token}`,
      `Saved At:      ${new Date().toISOString()}`,
      "",
      "Sign Back In Online:",
      `  1. Open ${cleanOrigin}`,
      "  2. Click 'Use recovery card (.txt)' or paste the key above.",
      "",
      "Quick CLI Sign-In:",
      `  opendrive auth login --url "${cleanOrigin}" --key "${token}"`,
      "",
      "Security Tip:",
      "  Never commit this file to Git. Store it in 1Password, Apple Passwords,",
      "  or Bitwarden, then delete it from your Downloads folder.",
      "============================================================",
      "",
    ].join("\n");

    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `opendrive-recovery-card-${wsName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "workspace"}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    notify("success", "Recovery card downloaded. Store it in your password manager to sign back in anytime.");
  }, [activeDriveId, drives, notify, token, workspaceInfo?.name]);

  const handleSignOut = useCallback(async () => {
    if (signingOut.current || (editorDirty && !window.confirm("Sign out and discard your unsaved changes?"))) return;
    signingOut.current = true;
    wsRef.current?.close();
    // Also end a prior passkey session if the user switched to a workspace key.
    try {
      await new OpenDriveApi("", "").signOut();
    } catch {
      sessionStorage.setItem("opendrive_retry_logout", "1");
    }
    leaveSession(false);
  }, [editorDirty, leaveSession]);

  const openSettings = (tab: SettingsTab = "general") => {
    setSettingsTab(tab);
    setView("settings");
  };

  const { visibleFolders, visibleFiles } = useMemo(() => {
    if (searchQuery.trim()) {
      const query = searchQuery.trim().toLowerCase();
      const hits = searchMode === "name" ? folders.filter(p => p.toLowerCase().includes(query)) : [];
      return { visibleFolders: hits.map(fullPath => ({name:fullPath, fullPath, count:0})), visibleFiles: files };
    }
    const folderCounts = new Map<string, number>();
    const directFiles: FileEntry[] = [];
    const prefix = currentFolder ? `${currentFolder}/` : "";
    for (const path of folders) {
      if (path.startsWith(prefix)) {
        const child = path.slice(prefix.length).split("/")[0];
        if (child) folderCounts.set(child, 0);
      }
    }

    for (const f of files) {
      if (prefix && !f.path.startsWith(prefix)) continue;
      const rest = prefix ? f.path.slice(prefix.length) : f.path;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        directFiles.push(f);
      } else {
        const subName = rest.slice(0, slash);
        folderCounts.set(subName, (folderCounts.get(subName) || 0) + 1);
      }
    }

    const sortedFolders = Array.from(folderCounts.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, count]) => ({
        name,
        fullPath: currentFolder ? `${currentFolder}/${name}` : name,
        count,
      }));

    return { visibleFolders: sortedFolders, visibleFiles: directFiles };
  }, [files, folders, currentFolder, searchQuery, searchMode]);

  const activeDrive = drives.find((d) => d.id === activeDriveId);
  const breadcrumbs = currentFolder ? currentFolder.split("/") : [];

  // -------------------------------------------------------------------------
  // Public Share Link / Upload Dropbox Landing Page (?share=od_shr_...)
  // -------------------------------------------------------------------------
  if (shareToken) {
    return (
      <ShareLanding
        token={shareToken}
        onExitShare={() => {
          setShareToken(null);
          const u = new URL(window.location.href);
          u.searchParams.delete("share");
          window.history.replaceState({}, "", u.toString());
        }}
      />
    );
  }

  // -------------------------------------------------------------------------
  // Welcome / Setup / Sign-in Screen
  // -------------------------------------------------------------------------
  if (!token) {
    return (
      <div className="setup-shell">
        <div className="setup-card">
          <div className="setup-brand">
            <BrandLogo size={36} logoUrl={branding.logo_url} accentColor={branding.accent_color} />
            <div>
              <div className="setup-brand-name">{branding.brand_name}</div>
              <div className="setup-brand-tag">{branding.tagline}</div>
            </div>
          </div>

          {webConsent && <div className="info-note">Sign in to review a request from {webConsent.host}. You’ll choose what to share next.</div>}
          {toast && <div className={`alert alert-${toast.kind}`}>{toast.text}</div>}

          {bootstrapped === false ? (
            <>
              <div className="setup-intro">
                <h1>Set up your shared drive</h1>
                <p>
                  One place for your team and your AI assistants to work on the same files without losing changes.
                </p>
              </div>

              <div className="feature-pills">
                <span><LogoFinder size={14} /> Pins to Mac Finder</span>
                <span><IconCheck size={14} /> Auto-merges edits</span>
                <span><IconShield size={14} /> Safe AI passes</span>
              </div>

              <form onSubmit={handleBootstrap} className="stack-form">
                <label className="field">
                  <span>Team name</span>
                  <input
                    value={setupForm.org_name}
                    onChange={(e) => setSetupForm({ ...setupForm, org_name: e.target.value })}
                    placeholder="My Team"
                    required
                  />
                </label>
                <label className="field">
                  <span>Workspace name</span>
                  <input
                    value={setupForm.workspace_name}
                    onChange={(e) => setSetupForm({ ...setupForm, workspace_name: e.target.value })}
                    placeholder="Work"
                    required
                  />
                </label>
                <label className="field">
                  <span>First drive name</span>
                  <input
                    value={setupForm.drive_name}
                    onChange={(e) => setSetupForm({ ...setupForm, drive_name: e.target.value })}
                    placeholder="Shared Files"
                    required
                  />
                </label>
                <button type="submit" className="btn btn-primary btn-lg">
                  Create my drive
                </button>
              </form>
            </>
          ) : (
            <>
              <div className="setup-intro">
                <h1>Sign in to {branding.brand_name}</h1>
                <p>Use Touch ID, your phone, or a security key like a YubiKey.</p>
              </div>

              {signInError && <div role="alert" className="alert alert-error">{signInError}</div>}
              {canUsePasskeys() ? (
                <button type="button" className="btn btn-primary btn-lg" disabled={signingIn} onClick={handlePasskeySignIn}>
                  <IconKey size={17} /> Sign in with a passkey
                </button>
              ) : (
                <div className="auth-help-box">Passkeys require HTTPS and a supported browser. Use one of the options below.</div>
              )}

              <label className="toggle-inline">
                <input type="checkbox" checked={rememberDevice} onChange={(e) => setRememberDevice(e.target.checked)} disabled={signingIn} />
                <span>Keep me signed in on this device
                  <span className="muted" style={{ display: "block", fontSize: 12 }}>Leave off on shared computers.</span>
                </span>
              </label>
              <div className="auth-divider"><span>or</span></div>
              <input
                ref={recoveryCardInputRef}
                type="file"
                accept=".txt,text/plain"
                style={{ display: "none" }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleRecoveryCardFile(f);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                className="btn btn-secondary btn-lg"
                style={{ width: "100%" }}
                disabled={signingIn}
                onClick={() => recoveryCardInputRef.current?.click()}
              >
                <IconUpload size={15} />
                <span>Use recovery card (.txt)</span>
              </button>

              <details className="auth-manual">
                <summary>Use a workspace key or drive pass</summary>
                <form onSubmit={handleSignIn} className="stack-form">
                  <label className="field">
                    <span>Workspace key or drive pass</span>
                    <div className="auth-input-wrap">
                      <input
                        type={showAuthInput ? "text" : "password"}
                        placeholder="od_key_... or od_sbx_..."
                        value={authInput}
                        onChange={(e) => {
                          setAuthInput(e.target.value);
                          if (signInError) setSignInError(null);
                        }}
                        autoComplete="current-password"
                        required
                      />
                      <button
                        type="button"
                        className="icon-btn auth-eye-btn"
                        title={showAuthInput ? "Hide key" : "Show key"}
                        aria-label={showAuthInput ? "Hide key" : "Show key"}
                        onClick={() => setShowAuthInput((v) => !v)}
                      >
                        {showAuthInput ? <IconEyeOff size={16} /> : <IconEye size={16} />}
                      </button>
                    </div>
                  </label>

                  <button type="submit" className="btn btn-primary btn-lg" disabled={signingIn || !authInput.trim()}>
                    {signingIn ? "Checking key…" : "Open my files"}
                  </button>
                </form>
              </details>

              <div className="auth-help-box">
                <strong>First time on this device?</strong> Use your card or key, then open <strong>Settings → Passkeys</strong> to add a passkey.
                Your browser reads the card here and sends only the key to this site. If you lost both, ask your workspace admin for a new key.
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  if (webConsent) {
    if (!workspaceInfo) return <main className="setup-shell">Loading your workspace…</main>;
    return <WebConsent api={api} workspace={workspaceInfo} drives={drives} consent={webConsent} />;
  }

  // -------------------------------------------------------------------------
  // Main Workspace App Shell
  // -------------------------------------------------------------------------
  return (
    <div className={`workspace-shell ${sidebarCollapsed ? "rail-collapsed" : ""}`}>
      <input
        ref={fileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          if (e.target.files) handleUploadFiles(e.target.files);
          e.target.value = "";
        }}
      />

      {/* Global Command Palette (Cmd+K) */}
      <CommandPalette
        open={cmdOpen}
        onClose={() => setCmdOpen(false)}
        files={files}
        drives={drives}
        theme={theme}
        onSelectFile={(f) => openFile(f)}
        onSelectDrive={(id) => {
          setActiveDriveId(id);
          setCurrentFolder("");
          setSelectedFile(null);
          setView("files");
        }}
        onNewFile={() => {
          setView("files");
          setShowNewFileModal(true);
        }}
        onNavigate={(target) => {
          if (target === "settings") openSettings("general");
          else if (target === "settings-access") openSettings("access");
          else if (target === "settings-policies") openSettings("policies");
          else if (target === "settings-webhooks") openSettings("webhooks");
          else if (target === "settings-audit") openSettings("audit");
          else if (target === "settings-cloudflare") openSettings("cloudflare");
          else setView(target);
        }}
        onToggleTheme={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
        onSignOut={handleSignOut}
      />

      {/* Mobile / Tablet Slide-Over Backdrop */}
      {mobileNavOpen && (
        <div
          className="mobile-nav-backdrop"
          onClick={() => setMobileNavOpen(false)}
          aria-hidden="true"
        />
      )}

      {/* Left Navigation Sidebar */}
      <aside className={`nav-rail ${sidebarCollapsed ? "collapsed" : ""} ${mobileNavOpen ? "mobile-open" : ""}`}>
        <div className="nav-brand-bar">
          <div className="nav-brand">
            <BrandLogo size={26} logoUrl={branding.logo_url} accentColor={branding.accent_color} />
            {(!sidebarCollapsed || mobileNavOpen) && (
              <div className="nav-brand-text">
                <strong className="truncate">{branding.brand_name !== "OpenDrive" ? branding.brand_name : workspaceInfo?.name || "OpenDrive"}</strong>
                <span className="truncate">{workspaceInfo?.org_name || "Workspace"}</span>
              </div>
            )}
          </div>
          <button
            type="button"
            className="icon-btn desktop-only-btn"
            title={sidebarCollapsed ? "Expand sidebar ([)" : "Collapse sidebar ([)"}
            onClick={() => setSidebarCollapsed((v) => !v)}
          >
            <IconSidebar size={15} />
          </button>
          <button
            type="button"
            className="icon-btn mobile-only-btn"
            title="Close menu"
            onClick={() => setMobileNavOpen(false)}
          >
            ×
          </button>
        </div>

        {!sidebarCollapsed && (
          <button
            type="button"
            className="cmd-trigger"
            onClick={() => setCmdOpen(true)}
          >
            <IconSearch size={14} />
            <span>Search or jump…</span>
            <kbd>⌘K</kbd>
          </button>
        )}

        <div className="nav-primary-actions">
          <button
            type="button"
            className="btn btn-primary btn-md"
            style={{ flex: 1 }}
            title="New file"
            onClick={() => {
              setView("files");
              setShowNewFileModal(true);
            }}
          >
            <IconPlus size={15} />
            {!sidebarCollapsed && <span>New file</span>}
          </button>
          {!sidebarCollapsed && (
            <button
              type="button"
              className="btn btn-secondary btn-md"
              title="Upload files from your Mac"
              onClick={() => fileInputRef.current?.click()}
            >
              <IconUpload size={15} />
            </button>
          )}
        </div>

        <div className="nav-section">
          {!sidebarCollapsed && (
            <div className="nav-section-header">
              <span>Drives</span>
              {workspaceInfo?.token_type === "api_key" && (
                <button
                  type="button"
                  className="icon-btn"
                  title="New drive"
                  onClick={() => setShowNewDrive((v) => !v)}
                >
                  <IconPlus size={14} />
                </button>
              )}
            </div>
          )}

          {showNewDrive && !sidebarCollapsed && (
            <form
              className="mini-create-form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (!newDriveName.trim()) return;
                try {
                  const res = await api.createDrive(newDriveName.trim(), "");
                  setDrives((d) => [...d, res.drive]);
                  setActiveDriveId(res.drive.id);
                  setCurrentFolder("");
                  setSelectedFile(null);
                  setNewDriveName("");
                  setShowNewDrive(false);
                  notify("success", `Created drive "${res.drive.name}"`);
                } catch (err) {
                  notify("error", err instanceof Error ? err.message : "Could not create drive.");
                }
              }}
            >
              <input
                placeholder="Drive name…"
                value={newDriveName}
                onChange={(e) => setNewDriveName(e.target.value)}
                autoFocus
              />
              <button type="submit" className="btn btn-primary btn-sm">
                Add
              </button>
            </form>
          )}

          {drives.map((d) => (
            <button
              key={d.id}
              type="button"
              title={d.name}
              className={`nav-item ${view === "files" && activeDriveId === d.id ? "active" : ""}`}
              onClick={() => {
                setActiveDriveId(d.id);
                setCurrentFolder("");
                setSelectedFile(null);
                setView("files");
              }}
            >
              <IconFolderSolid size={16} className="nav-folder-icon" />
              {!sidebarCollapsed && <span className="truncate">{d.name}</span>}
            </button>
          ))}

          <button
            type="button"
            title="Recently deleted"
            className={`nav-item ${view === "trash" ? "active" : ""}`}
            onClick={() => {
              setSelectedFile(null);
              setView("trash");
            }}
          >
            <IconTrash size={15} />
            {!sidebarCollapsed && <span>Recently deleted</span>}
            {!sidebarCollapsed && trashFiles.length > 0 && (
              <span className="nav-count">{trashFiles.length}</span>
            )}
          </button>
        </div>

        {/* Dedicated ARTIFACTS section in Left Nav (Git-Native Drives + Agent PRs) */}
        <div className="nav-section">
          {!sidebarCollapsed && (
            <div className="nav-section-header">
              <span>Artifacts</span>
            </div>
          )}
          <button
            type="button"
            title="Cloudflare Artifacts Git repositories"
            className={`nav-item ${view === "artifacts" ? "active" : ""}`}
            onClick={() => setView("artifacts")}
          >
            <IconGitBranch size={15} />
            {!sidebarCollapsed && <span>Git repos</span>}
            {!sidebarCollapsed && <span className="nav-tag">Git</span>}
          </button>
          <button
            type="button"
            title="Agent forks & proposed pull requests"
            className={`nav-item ${view === "prs" ? "active" : ""}`}
            onClick={() => setView("prs")}
          >
            <IconGitPR size={15} />
            {!sidebarCollapsed && <span>Agent PRs</span>}
            {!sidebarCollapsed && openPrCount > 0 && (
              <span className="nav-count">{openPrCount}</span>
            )}
          </button>
        </div>

        <div className="nav-section">
          {!sidebarCollapsed && (
            <div className="nav-section-header">
              <span>Workspace</span>
            </div>
          )}
          <button
            type="button"
            title="Review agent changes & approvals"
            className={`nav-item ${view === "reviews" ? "active" : ""}`}
            onClick={() => setView("reviews")}
          >
            <IconShield size={15} />
            {!sidebarCollapsed && <span>Reviews &amp; diffs</span>}
            {!sidebarCollapsed && pendingApprovalsCount > 0 && (
              <span className="nav-count">{pendingApprovalsCount}</span>
            )}
          </button>
          <button
            type="button"
            title="Drive snapshots & 1-click rollback"
            className={`nav-item ${view === "snapshots" ? "active" : ""}`}
            onClick={() => setView("snapshots")}
          >
            <IconClock size={15} />
            {!sidebarCollapsed && <span>Snapshots</span>}
          </button>
          <button
            type="button"
            title="Expiring share links & upload dropboxes"
            className={`nav-item ${view === "shares" ? "active" : ""}`}
            onClick={() => setView("shares")}
          >
            <IconUsers size={15} />
            {!sidebarCollapsed && <span>Share links</span>}
          </button>
          <button
            type="button"
            title="Shared Swarm Blackboard working memory"
            className={`nav-item ${view === "blackboard" ? "active" : ""}`}
            onClick={() => setView("blackboard")}
          >
            <IconLayers size={15} />
            {!sidebarCollapsed && <span>Blackboard</span>}
          </button>
        </div>

        <div className="nav-section">
          {!sidebarCollapsed && (
            <div className="nav-section-header">
              <span>Connect</span>
            </div>
          )}
          <button
            type="button"
            title="Mount on Mac, Windows, or Linux"
            className={`nav-item ${view === "finder" ? "active" : ""}`}
            onClick={() => setView("finder")}
          >
            <LogoFinder size={16} />
            {!sidebarCollapsed && <span>Mount drive</span>}
            {!sidebarCollapsed && <span className="nav-tag">Mac / Win</span>}
          </button>
          <button
            type="button"
            title="Connect AI tools"
            className={`nav-item ${view === "agents" ? "active" : ""}`}
            onClick={() => setView("agents")}
          >
            <IconSparkles size={16} />
            {!sidebarCollapsed && <span>Connect AI</span>}
          </button>
          <button
            type="button"
            title="Live activity"
            className={`nav-item ${view === "activity" ? "active" : ""}`}
            onClick={() => setView("activity")}
          >
            <IconActivity size={16} />
            {!sidebarCollapsed && <span>Activity</span>}
            {!sidebarCollapsed && wsConnected && <span className="live-dot" title="Connected live" />}
          </button>
        </div>

        {/* Lower-left utility anchor: Settings + Sign out + Live status + Quick theme toggle */}
        <div className="nav-footer">
          <button
            type="button"
            title="Settings (Workspace, Keys, Cloudflare)"
            className={`nav-item ${view === "settings" ? "active" : ""}`}
            onClick={() => openSettings("general")}
          >
            <IconSettings size={16} />
            {(!sidebarCollapsed || mobileNavOpen) && <span>Settings</span>}
          </button>

          <button
            type="button"
            title="Sign out cleanly from this browser"
            className="nav-item nav-signout-btn"
            onClick={handleSignOut}
          >
            <IconLogOut size={16} />
            {(!sidebarCollapsed || mobileNavOpen) && <span>Sign out</span>}
          </button>

          {(!sidebarCollapsed || mobileNavOpen) && (
            <div className="nav-footer-row">
              <button
                type="button"
                className="sync-status-btn"
                onClick={() => openSettings("cloudflare")}
                title="View Cloudflare connection status"
              >
                <span className={`status-dot ${wsConnected ? "online" : ""}`} />
                <span>{wsConnected ? "Synced live" : polling ? "Checking for updates" : "Connecting…"}</span>
              </button>
              <button
                type="button"
                className="icon-btn"
                title={`Switch to ${theme === "light" ? "dark" : "light"} mode`}
                onClick={() => setTheme((t) => (t === "light" ? "dark" : "light"))}
              >
                {theme === "light" ? <IconMoon size={14} /> : <IconSun size={14} />}
              </button>
            </div>
          )}
        </div>
      </aside>

      {/* Main Content Area */}
      <div className="main-stage">
        {/* Responsive Mobile / Tablet Top Header Bar */}
        <header className="mobile-topbar">
          <button
            type="button"
            className="btn btn-ghost btn-sm mobile-menu-btn"
            aria-label="Open navigation menu"
            onClick={() => setMobileNavOpen(true)}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          <div className="mobile-topbar-title truncate">
            <BrandLogo size={22} logoUrl={branding.logo_url} accentColor={branding.accent_color} />
            <strong className="truncate">
              {view === "files"
                ? activeDrive?.name || branding.brand_name
                : view === "artifacts"
                  ? "Git repos"
                  : view === "prs"
                    ? "Agent PRs"
                    : view === "agents"
                      ? "Connect AI"
                      : view === "finder"
                        ? "Mount drive"
                        : view === "settings"
                          ? "Settings"
                          : view.charAt(0).toUpperCase() + view.slice(1)}
            </strong>
          </div>
          <div className="mobile-topbar-actions">
            <button type="button" className="icon-btn" aria-label="Search" onClick={() => setCmdOpen(true)}>
              <IconSearch size={16} />
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                setView("files");
                setShowNewFileModal(true);
              }}
            >
              <IconPlus size={14} />
            </button>
          </div>
        </header>

        {/* Full-width Live Multiplayer Presence Bar (only on Files view when active) */}
        {view === "files" && (
          <PresenceBar
            presence={presence}
            leases={leases}
            currentActor={workspaceInfo?.actor}
            followingActor={followingActor}
            onToggleFollow={(actor) => setFollowingActor(actor)}
            onJumpToFile={(path) => {
              const found = files.find((f) => f.path === path);
              if (found) void openFile(found);
            }}
          />
        )}

        {bootstrapSecret && (
          <div className="top-secret-strip">
            <div>
              <strong>Save your workspace key</strong> — we only show it once:{" "}
              <code>{bootstrapSecret}</code>
            </div>
            <div className="strip-actions">
              <CopyButton text={bootstrapSecret} label="Copy key" variant="primary" />
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setBootstrapSecret(null)}>
                I saved it
              </button>
            </div>
          </div>
        )}

        {uploadProgress && (
          <div className="upload-progress-toast">
            <div className="upload-progress-head">
              <strong className="truncate">Uploading {uploadProgress.filename}</strong>
              <span className="muted">{uploadProgress.percent}%</span>
            </div>
            <div className="quota-bar-track">
              <div className="quota-bar-fill" style={{ width: `${uploadProgress.percent}%` }} />
            </div>
            <span className="muted" style={{ fontSize: "12px" }}>{uploadProgress.info}</span>
          </div>
        )}

        {toast && (
          <div className={`toast toast-${toast.kind}`}>
            <span>{toast.text}</span>
            <button type="button" className="icon-btn" onClick={() => setToast(null)}>
              ×
            </button>
          </div>
        )}

        {folderAction && (
          <div className="modal-backdrop" onClick={() => !savingFolder && setFolderAction(null)}>
            <form className="modal-card" role="dialog" aria-modal="true" aria-labelledby="folder-title"
              onSubmit={saveFolder} onClick={e => e.stopPropagation()}
              onKeyDown={e => { if (e.key === "Escape" && !savingFolder) setFolderAction(null); }}>
              <h3 id="folder-title">{folderAction === "create" ? "New folder" : folderAction === "rename" ? "Rename folder" : "Delete empty folder?"}</h3>
              <p className="muted folder-location">{activeDrive?.name}{currentFolder && " / " + currentFolder.split("/").join(" / ")}</p>
              {folderAction !== "delete" && <label className="field">
                <span>Folder name</span>
                <input value={folderName} onChange={e => { setFolderName(e.target.value); setFolderError(""); }}
                  onFocus={e => e.target.select()} placeholder="Projects" disabled={savingFolder} autoFocus required />
              </label>}
              {folderAction === "create" && <p className="muted">To create subfolders at the same time, type a path like <code>Projects/Reports</code>.</p>}
              {folderError && <p role="alert">{folderError}</p>}
              <div className="modal-actions">
                <button type="button" className="btn btn-ghost btn-md" disabled={savingFolder} onClick={() => setFolderAction(null)}>Cancel</button>
                <button type="submit" className={`btn btn-md ${folderAction === "delete" ? "btn-danger-soft" : "btn-primary"}`} disabled={savingFolder}>
                  {savingFolder ? "Saving…" : folderAction === "create" ? "Create folder" : folderAction === "rename" ? "Rename" : "Delete folder"}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* New File Modal */}
        {showNewFileModal && (
          <div className="modal-backdrop" onClick={() => setShowNewFileModal(false)}>
            <div className="modal-card" onClick={(e) => e.stopPropagation()}>
              <h3>Create a new file</h3>
              <p className="muted">
                You can include a folder name with a slash, like <code>notes/meeting.md</code>.
              </p>
              <form onSubmit={handleCreateFile} className="stack-form">
                <input
                  placeholder={currentFolder ? "notes.md" : "notes/ideas.md"}
                  value={newFilePath}
                  onChange={(e) => setNewFilePath(e.target.value)}
                  autoFocus
                  required
                />
                <div className="modal-actions">
                  <button type="button" className="btn btn-ghost btn-md" onClick={() => setShowNewFileModal(false)}>
                    Cancel
                  </button>
                  <button type="submit" className="btn btn-primary btn-md">
                    Create file
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {/* FILES VIEW */}
        {view === "files" && (
          <div
            className={`files-workspace ${draggingFiles ? "drop-active" : ""} ${selectedFile ? "has-selected-file" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDraggingFiles(true);
            }}
            onDragLeave={(e) => {
              if (e.currentTarget === e.target) setDraggingFiles(false);
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDraggingFiles(false);
              if (e.dataTransfer.files?.length) {
                handleUploadFiles(e.dataTransfer.files);
              }
            }}
          >
            {draggingFiles && (
              <div className="drop-overlay">
                <div className="drop-overlay-box">
                  <IconUpload size={28} />
                  <strong>Drop files here to upload</strong>
                  <span>Added right into {currentFolder || activeDrive?.name || "this drive"}</span>
                </div>
              </div>
            )}

            {/* File List Column */}
            <section className="file-browser-col">
              <div className="browser-toolbar">
                <div className="breadcrumbs">
                  <button
                    type="button"
                    className={`crumb ${!currentFolder ? "current" : ""}`}
                    onClick={() => setCurrentFolder("")}
                  >
                    {activeDrive?.name || "Drive"}
                  </button>
                  {breadcrumbs.map((part, idx) => {
                    const target = breadcrumbs.slice(0, idx + 1).join("/");
                    const isLast = idx === breadcrumbs.length - 1;
                    return (
                      <React.Fragment key={target}>
                        <IconChevronRight size={13} className="crumb-sep" />
                        <button
                          type="button"
                          className={`crumb ${isLast ? "current" : ""}`}
                          onClick={() => setCurrentFolder(target)}
                        >
                          {part}
                        </button>
                      </React.Fragment>
                    );
                  })}
                </div>
                <div className="folder-actions">
                  {activeDrive && workspaceInfo?.role !== "read" && <>
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => startFolder("create")}>
                      <IconFolder size={15} />New folder
                    </button>
                    {currentFolder && !searchQuery.trim() && <>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => startFolder("rename")}>Rename folder</button>
                      {!visibleFolders.length && !visibleFiles.length &&
                        <button type="button" className="btn btn-danger-soft btn-sm" onClick={() => startFolder("delete")}>Delete empty folder</button>}
                    </>}
                  </>}
                  {isMac && activeDrive && (
                    <button type="button" className="btn btn-ghost btn-sm finder-quick-open"
                      onClick={() => {
                        setView("finder");
                        void finder.open(activeDrive.id, workspaceInfo?.role === "read");
                      }}>
                      <LogoFinder size={15} />Open in Finder
                    </button>
                  )}
                </div>

                <div className="search-box">
                  <IconSearch size={14} className="search-icon" />
                  <input
                    placeholder={
                      searchMode === "name"
                        ? "Filter file names…"
                        : searchMode === "fuzzy"
                          ? "Fuzzy find (e.g. netAuth)…"
                          : searchMode === "semantic"
                            ? "Ask a question (e.g. refund policy)…"
                            : "Search exact words inside files…"
                    }
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                  {searchQuery && (
                    <button type="button" className="icon-btn" onClick={() => setSearchQuery("")}>
                      ×
                    </button>
                  )}
                </div>

                <div className="search-mode-pills">
                  <button
                    type="button"
                    className={`mini-pill ${searchMode === "name" ? "active" : ""}`}
                    onClick={() => setSearchMode("name")}
                  >
                    Names
                  </button>
                  <button
                    type="button"
                    className={`mini-pill ${searchMode === "fuzzy" ? "active" : ""}`}
                    onClick={() => setSearchMode("fuzzy")}
                    title="fff-style typo-tolerant frecency search"
                  >
                    Fuzzy
                  </button>
                  <button
                    type="button"
                    className={`mini-pill ${searchMode === "content" ? "active" : ""}`}
                    onClick={() => setSearchMode("content")}
                  >
                    Grep
                  </button>
                  <button
                    type="button"
                    className={`mini-pill ${searchMode === "semantic" ? "active" : ""}`}
                    onClick={() => setSearchMode("semantic")}
                  >
                    Smart AI
                  </button>
                </div>
              </div>

              <div className="browser-list">
                {fuzzyHits ? (
                  <>
                    <div className="list-section-note">
                      Fuzzy finder (fff) · {fuzzyHits.length} {fuzzyHits.length === 1 ? "match" : "matches"}
                    </div>
                    {fuzzyHits.length === 0 ? (
                      <div className="empty-browser">
                        <h3>No fuzzy matches</h3>
                        <p className="muted">Try fewer letters or switch to Smart AI search.</p>
                      </div>
                    ) : (
                      fuzzyHits.map((h) => (
                        <button
                          key={h.document_id}
                          type="button"
                          className="file-row"
                          onClick={() => {
                            const matchFile = files.find((x) => x.document_id === h.document_id);
                            if (matchFile) openFile(matchFile);
                          }}
                        >
                          <IconFile size={15} className="row-file-icon" />
                          <div className="row-main">
                            <div className="row-name">{h.path}</div>
                            <div className="row-meta">
                              <span>v{h.revision}</span>
                              <span>·</span>
                              <span>score {h.score.toFixed(1)}</span>
                              {h.is_dirty && (
                                <>
                                  <span>·</span>
                                  <span className="lease-inline-tag">hot</span>
                                </>
                              )}
                            </div>
                          </div>
                        </button>
                      ))
                    )}
                  </>
                ) : semanticHits ? (
                  <>
                    <div className="list-section-note">
                      Smart search · {semanticHits.length} {semanticHits.length === 1 ? "result" : "results"}
                    </div>
                    {semanticHits.length === 0 ? (
                      <div className="empty-browser">
                        <h3>No matching passages</h3>
                        <p className="muted">Try broader words — new files are indexed automatically on save.</p>
                      </div>
                    ) : (
                      semanticHits.map((h, i) => (
                        <button
                          key={`${h.document_id}-${h.chunk_index}-${i}`}
                          type="button"
                          className="file-row"
                          onClick={() => {
                            const matchFile = files.find((x) => x.document_id === h.document_id);
                            if (matchFile) openFile(matchFile);
                          }}
                        >
                          <IconSparkles size={15} className="row-file-icon" />
                          <div className="row-main">
                            <div className="row-name">
                              {h.path} <span className="muted">L{h.start_line}–{h.end_line}</span>
                            </div>
                            <div className="row-meta truncate">{h.snippet}</div>
                          </div>
                        </button>
                      ))
                    )}
                  </>
                ) : grepMatches ? (
                  <>
                    <div className="list-section-note">
                      Found {grepMatches.length} {grepMatches.length === 1 ? "match" : "matches"}
                    </div>
                    {grepMatches.map((m, i) => (
                      <button
                        key={`${m.document_id}-${m.line_number}-${i}`}
                        type="button"
                        className="file-row"
                        onClick={() => {
                          const matchFile = files.find((x) => x.document_id === m.document_id);
                          if (matchFile) openFile(matchFile);
                        }}
                      >
                        <IconFile size={15} className="row-file-icon" />
                        <div className="row-main">
                          <div className="row-name">
                            {m.path} <span className="muted">line {m.line_number}</span>
                          </div>
                          <div className="row-meta truncate">{m.line}</div>
                        </div>
                      </button>
                    ))}
                  </>
                ) : visibleFolders.length === 0 && visibleFiles.length === 0 ? (
                  <div className="empty-browser">
                    <div className="empty-icon-circle">
                      <IconFolder size={22} />
                    </div>
                    <h3>{searchQuery ? "No matches" : currentFolder ? "This folder is empty" : "This drive is empty"}</h3>
                    <p className="muted">
                      {searchQuery
                        ? "Try a shorter word or switch between File names and Inside files."
                        : currentFolder ? "Add a subfolder or drop files here." : "Create a folder, drop files here, or add this drive to Finder."}
                    </p>
                    {!searchQuery && (
                      <div className="empty-actions">
                        <button type="button" className="btn btn-primary btn-sm" onClick={handleCreateStarterNote}>
                          Create a welcome note
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          onClick={() => fileInputRef.current?.click()}
                        >
                          Upload from Mac
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => setView("finder")}
                        >
                          Mount on Mac / Windows →
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    {visibleFolders.map((folder) => (
                      <button
                        key={folder.fullPath}
                        type="button"
                        className="file-row"
                        onClick={() => { setSearchQuery(""); setCurrentFolder(folder.fullPath); }}
                      >
                        <IconFolderSolid size={17} className="row-folder-icon" />
                        <div className="row-main">
                          <div className="row-name">{folder.name}</div>
                          <div className="row-meta">
                            {searchQuery.trim() ? "Folder" : folder.count ? folder.count + (folder.count === 1 ? " file" : " files") : folders.some(p => p.startsWith(folder.fullPath + "/")) ? "Contains folders" : "Empty folder"}
                          </div>
                        </div>
                        <IconChevronRight size={14} className="muted" />
                      </button>
                    ))}

                    {visibleFiles.map((f) => {
                      const activeLease = leases.find((l) => l.path === f.path);
                      return (
                        <button
                          key={f.document_id}
                          type="button"
                          className={`file-row ${selectedFile?.document_id === f.document_id ? "selected" : ""}`}
                          onClick={() => openFile(f)}
                        >
                          <IconFile size={16} className="row-file-icon" />
                          <div className="row-main">
                            <div className="row-name">{searchQuery ? f.path : f.filename}</div>
                            <div className="row-meta">
                              <span>{formatBytes(f.size_bytes)}</span>
                              <span>·</span>
                              <span>{timeAgo(f.updated_at)}</span>
                              {activeLease && (
                                <>
                                  <span>·</span>
                                  <span className="lease-inline-tag" title={activeLease.intent || "Active edit lease"}>
                                    ● {activeLease.actor}
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                          <span className="version-pill">v{f.revision}</span>
                        </button>
                      );
                    })}
                  </>
                )}
              </div>
            </section>

            {/* Document Editor Column */}
            <section className="editor-col">
              {selectedFile ? (
                <>
                  <div className="doc-topbar">
                    <div className="doc-title-group">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm mobile-back-btn"
                        onClick={() => setSelectedFile(null)}
                      >
                        ← Files
                      </button>
                      <h2 className="truncate">{selectedFile.filename}</h2>
                      <span className="doc-path truncate">{selectedFile.path}</span>
                      {viewingRev && viewingRev !== selectedFile.revision ? (
                        <span className="pill-warn">Viewing old version v{viewingRev}</span>
                      ) : editorDirty ? (
                        <span className="pill-warn">Unsaved changes</span>
                      ) : (
                        <span className="pill-ok">Saved · v{editorRev}</span>
                      )}
                    </div>

                    <div className="doc-actions">
                      <div className="segmented-mini" role="tablist" aria-label="Document view mode">
                        <button
                          type="button"
                          className={docTab === "preview" ? "active" : ""}
                          onClick={() => setDocTab("preview")}
                        >
                          Preview
                        </button>
                        {!selectedFile.is_binary && (
                          <button
                            type="button"
                            className={docTab === "edit" ? "active" : ""}
                            onClick={() => setDocTab("edit")}
                          >
                            Edit
                          </button>
                        )}
                        {!selectedFile.is_binary && selectedFile.revision > 1 && (
                          <button
                            type="button"
                            className={docTab === "diff" ? "active" : ""}
                            onClick={() => {
                              setDocTab("diff");
                              void loadSelectedDiff(selectedFile, viewingRev ?? selectedFile.revision);
                            }}
                          >
                            Diff
                          </button>
                        )}
                        {!selectedFile.is_binary && (
                          <button
                            type="button"
                            className={docTab === "outline" ? "active" : ""}
                            onClick={() => setDocTab("outline")}
                          >
                            Outline
                          </button>
                        )}
                        <button
                          type="button"
                          className={docTab === "comments" ? "active" : ""}
                          onClick={() => setDocTab("comments")}
                        >
                          @Comments
                        </button>
                      </div>
                      {viewingRev && viewingRev !== selectedFile.revision && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => openFile(selectedFile)}
                        >
                          Latest (v{selectedFile.revision})
                        </button>
                      )}
                      <button
                        type="button"
                        className={`btn btn-secondary btn-sm ${showHistory ? "active-btn" : ""}`}
                        onClick={() => setShowHistory((v) => !v)}
                      >
                        <IconHistory size={14} />
                        <span>History ({revisions.length})</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        onClick={() => void api.downloadFile(activeDriveId, selectedFile).catch(() =>
                          notify("error", "Could not start the download. Try again."))}
                        title="Download file"
                        aria-label="Download file"
                      >
                        <IconDownload size={14} />
                      </button>
                      {!selectedFile.is_binary && docTab === "edit" && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={saving || !editorRev || workspaceInfo?.role === "read" || (!editorDirty && !viewingRev)}
                          onClick={handleSaveFile}
                        >
                          {saving
                            ? "Saving…"
                            : viewingRev && viewingRev !== selectedFile.revision
                              ? `Restore v${viewingRev}`
                              : "Save"}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-danger-soft btn-sm"
                        title="Move to Recently Deleted"
                        disabled={workspaceInfo?.role === "read" || saving}
                        onClick={async () => {
                          if (editorDirty && !window.confirm("Discard your unsaved changes and move this file to the trash?")) return;
                          try {
                            await api.deleteFile(activeDriveId, selectedFile.document_id);
                          } catch (err) {
                            notify("error", err instanceof Error ? err.message : "Could not delete this file.");
                            return;
                          }
                          setEditorDirty(false);
                          notify("info", `Moved "${selectedFile.filename}" to Recently Deleted (kept for 1 hour).`);
                          setSelectedFile(null);
                          loadFiles();
                        }}
                      >
                        <IconTrash size={14} />
                      </button>
                    </div>
                  </div>

                  <div className="doc-workspace">
                    {docTab === "preview" ? (
                      <div className="doc-preview-scroll">
                        <FilePreview
                          embedded
                          api={api}
                          driveId={activeDriveId}
                          file={selectedFile}
                          textContent={selectedFile.is_binary ? null : editorText}
                          onEditClick={selectedFile.is_binary ? undefined : () => setDocTab("edit")}
                        />
                      </div>
                    ) : docTab === "diff" ? (
                      <div className="doc-preview-scroll">
                        {loadingDiff ? (
                          <div className="muted" style={{ padding: "1.5rem" }}>Loading visual diff…</div>
                        ) : diffData ? (
                          <DiffViewer
                            before={diffData.from_text || ""}
                            after={diffData.to_text || ""}
                            beforeLabel={`Version ${diffData.from_revision}`}
                            afterLabel={`Version ${diffData.to_revision}`}
                            filePath={selectedFile.path}
                            revertLabel={`Revert to v${diffData.from_revision}`}
                            onRevert={async () => {
                              const res = await api.revertFile(
                                activeDriveId,
                                selectedFile.document_id,
                                diffData.from_revision,
                                `reverted to v${diffData.from_revision}`
                              );
                              notify("success", `Reverted ${selectedFile.filename} to v${diffData.from_revision}`);
                              await openFile(res.file);
                              loadFiles();
                            }}
                          />
                        ) : (
                          <div className="muted" style={{ padding: "1.5rem" }}>
                            Save at least two revisions to inspect a visual diff.
                          </div>
                        )}
                      </div>
                    ) : docTab === "outline" ? (
                      <div className="doc-preview-scroll">
                        <OutlineView
                          api={api}
                          driveId={activeDriveId}
                          documentId={selectedFile.document_id}
                          onJumpToLine={() => setDocTab("edit")}
                        />
                      </div>
                    ) : docTab === "comments" ? (
                      <div className="doc-preview-scroll">
                        <CommentsDrawer
                          api={api}
                          driveId={activeDriveId}
                          filePath={selectedFile.path}
                          onApplyDiff={(suggested) => {
                            setEditorText(suggested);
                            setEditorDirty(true);
                            setDocTab("edit");
                            notify("info", "Loaded suggested text into editor — click Save to commit.");
                          }}
                          onNotify={notify}
                        />
                      </div>
                    ) : (
                      <textarea
                        className={`doc-textarea doc-font-${editorFontSize}`}
                        value={editorText}
                        readOnly={saving || !editorRev || selectedFile.is_binary || workspaceInfo?.role === "read"}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setEditorText(nextVal);
                          setEditorDirty(true);
                          if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
                            wsRef.current.send(
                              JSON.stringify({
                                type: "doc.sync",
                                path: selectedFile.path,
                                actor: workspaceInfo?.actor || "human",
                                content: nextVal,
                                revision: editorRev,
                              })
                            );
                          }
                        }}
                        placeholder="Start typing… Press ⌘S anytime to save."
                        spellCheck={false}
                      />
                    )}

                    {showHistory && (
                      <aside className="history-drawer">
                        <div className="history-header">
                          <strong>Version history</strong>
                          <button type="button" className="icon-btn" onClick={() => setShowHistory(false)}>
                            ×
                          </button>
                        </div>
                        <p className="history-hint">
                          Click any past version to preview or bring it back.
                        </p>
                        <div className="history-list">
                          {revisions.map((r) => (
                            <button
                              key={r.id}
                              type="button"
                              className={`history-item ${(viewingRev ?? selectedFile.revision) === r.revision ? "active" : ""}`}
                              onClick={() => openFile(selectedFile, r.revision)}
                            >
                              <div className="history-item-top">
                                <strong>Version {r.revision}</strong>
                                <span>{timeAgo(r.created_at)}</span>
                              </div>
                              <div className="history-item-sub">{r.summary || "Saved"}</div>
                              <div className="history-item-actor">{r.actor}</div>
                            </button>
                          ))}
                        </div>
                      </aside>
                    )}
                  </div>
                </>
              ) : (
                <div className="empty-doc-pane">
                  {!gettingStartedDismissed && !api.isPasskeySession ? (
                    <div style={{ width: "100%", maxWidth: 640 }}>
                      <GettingStartedCard
                        workspaceName={workspaceInfo?.name || "Workspace"}
                        driveName={activeDrive?.name || "Shared"}
                        origin={window.location.origin}
                        apiKey={bootstrapSecret || token}
                        hasFiles={files.length > 0}
                        hasConnectedAi={events.some((ev) => ev.actor.startsWith("sandbox:"))}
                        onCreateWelcomeFile={handleCreateStarterNote}
                        onUploadClick={() => fileInputRef.current?.click()}
                        onConnectAiClick={() => setView("agents")}
                        onDismiss={() => {
                          setGettingStartedDismissed(true);
                          localStorage.setItem("opendrive_getting_started_dismissed", "1");
                        }}
                      />
                    </div>
                  ) : (
                    <div className="empty-doc-card">
                      <BrandLogo size={34} logoUrl={branding.logo_url} accentColor={branding.accent_color} />
                      <h3>Pick a file or create a new one</h3>
                      <p className="muted">
                        Everything you save here stays in sync with your Mac Finder / Windows Explorer folder and your connected AI tools. Press <kbd>⌘K</kbd> anytime to jump fast.
                      </p>
                      <div className="quick-links">
                        <button
                          type="button"
                          className="btn btn-primary btn-md"
                          onClick={() => setShowNewFileModal(true)}
                        >
                          <IconPlus size={15} />
                          <span>New file</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-secondary btn-md"
                          onClick={() => setView("finder")}
                        >
                          <LogoFinder size={15} />
                          <span>Mount on Mac / Windows</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        )}

        {/* RECENTLY DELETED VIEW */}
        {view === "trash" && (
          <div className="page-container">
            <div className="page-header">
              <div>
                <h1>Recently deleted</h1>
                <p className="page-subtitle">
                  Deleted files stay here for 1 hour so you can bring them back with one click.
                </p>
              </div>
              {trashFiles.length > 0 && (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={async () => {
                    let count = 0;
                    for (const f of trashFiles) {
                      try {
                        await api.restoreFile(activeDriveId, f.document_id);
                        count++;
                      } catch {
                        // skip path collisions
                      }
                    }
                    notify("success", `Restored ${count} ${count === 1 ? "file" : "files"}.`);
                    loadFiles();
                  }}
                >
                  Restore all ({trashFiles.length})
                </button>
              )}
            </div>
            <div className="surface-card">
              {trashFiles.length === 0 ? (
                <div className="empty-browser">
                  <h3>Nothing in Recently Deleted</h3>
                  <p className="muted">Files you delete will show up here for 1 hour before they disappear.</p>
                </div>
              ) : (
                <div className="item-list" style={{ marginTop: 0 }}>
                  {trashFiles.map((f) => (
                    <div key={f.document_id} className="list-row">
                      <div>
                        <div className="row-title">
                          <strong>{f.path}</strong>
                          <span className="pill-soft">v{f.revision}</span>
                        </div>
                        <div className="row-sub">
                          {formatBytes(f.size_bytes)} · Deleted {f.deleted_at ? timeAgo(f.deleted_at) : ""}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={async () => {
                          await api.restoreFile(activeDriveId, f.document_id);
                          notify("success", `Restored "${f.filename}"`);
                          loadFiles();
                        }}
                      >
                        Restore
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* CLOUDFLARE ARTIFACTS — GIT-NATIVE DRIVES */}
        {view === "artifacts" && (
          <div className="page-container">
            <ArtifactsPanel
              api={api}
              drives={drives}
              activeDriveId={activeDriveId}
              isAdmin={workspaceInfo?.role === "admin"}
              onProposalCreated={() => {
                loadPresenceAndApprovals();
                setView("prs");
              }}
              onNotify={notify}
            />
          </div>
        )}

        {/* AGENT PRs / FORK PROPOSALS MERGE QUEUE */}
        {view === "prs" && (
          <div className="page-container">
            <AgentPRsPanel
              api={api}
              onMerged={() => {
                loadFiles();
                loadPresenceAndApprovals();
              }}
              onNotify={notify}
            />
          </div>
        )}

        {/* SWARM BLACKBOARD (SHARED WORKING MEMORY) */}
        {view === "blackboard" && activeDriveId && (
          <div className="page-container">
            <BlackboardPanel
              api={api}
              driveId={activeDriveId}
              driveName={activeDrive?.name || "Shared"}
              onNotify={notify}
            />
          </div>
        )}

        {/* REVIEWS, DIFFS & APPROVAL GATES VIEW */}
        {view === "reviews" && activeDriveId && (
          <div className="page-container">
            <ReviewsAndApprovalsPanel
              api={api}
              driveId={activeDriveId}
              driveName={activeDrive?.name || "Shared"}
              onApproved={() => {
                loadFiles();
                loadPresenceAndApprovals();
              }}
              onReverted={() => loadFiles()}
              onNotify={(msg, kind = "info") => notify(kind, msg)}
            />
          </div>
        )}

        {/* DRIVE SNAPSHOTS & 1-CLICK ROLLBACK VIEW */}
        {view === "snapshots" && activeDriveId && (
          <div className="page-container">
            <SnapshotsPanel
              api={api}
              driveId={activeDriveId}
              driveName={activeDrive?.name || "Shared"}
              canWrite={workspaceInfo?.role !== "read"}
              onRestored={() => {
                setSelectedFile(null);
                loadFiles();
              }}
              onNotify={(msg, kind = "info") => notify(kind, msg)}
            />
          </div>
        )}

        {/* SHAREABLE EXPIRING LINKS & UPLOAD DROPBOXES VIEW */}
        {view === "shares" && activeDriveId && (
          <div className="page-container">
            <SharesPanel
              api={api}
              driveId={activeDriveId}
              driveName={activeDrive?.name || "Shared"}
              files={files}
              origin={window.location.origin}
              onNotify={(msg, kind = "info") => notify(kind, msg)}
            />
          </div>
        )}

        {/* MAC FINDER SIDEBAR GUIDE */}
        {view === "finder" && (
          <FinderGuide
            key={activeDriveId}
            drives={drives}
            activeDrive={activeDrive}
            api={api}
            finder={finder}
            viewOnly={workspaceInfo?.role === "read"}
          />
        )}

        {/* CONNECT AI VIEW */}
        {view === "agents" && (
          <ConnectAI
            key={activeDriveId}
            canEdit={workspaceInfo?.role !== "read"}
            api={api}
            drives={drives}
            activeDrive={activeDrive}
            files={files}
            events={events}
            wsConnected={wsConnected}
            origin={window.location.origin}
            apiKey={api.isPasskeySession ? "" : token}
            brandName={branding.brand_name}
            onSelectDrive={(id) => setActiveDriveId(id)}
            onOpenFileByPath={(path) => {
              setView("files");
              const found = files.find((f) => f.path === path);
              if (found) {
                void openFile(found);
              } else {
                void loadFiles().then(() => {
                  notify("success", `Opened Files — look for ${path}`);
                });
              }
            }}
            onOpenKeysSettings={() => openSettings("access")}
            onNotify={notify}
          />
        )}

        {/* LIVE ACTIVITY VIEW */}
        {view === "activity" && (
          <div className="page-container">
            <div className="page-header">
              <div>
                <h1>Activity</h1>
                <p className="page-subtitle">
                  Live updates from everyone and every AI tool working in <strong>{activeDrive?.name}</strong>.
                </p>
              </div>
              <span className={`pill-soft ${wsConnected ? "pill-ok" : ""}`}>
                {wsConnected ? "Live updates on" : polling ? "Checking for updates" : "Reconnecting…"}
              </span>
            </div>

            <div className="surface-card">
              {events.length === 0 ? (
                <div className="empty-browser">
                  <h3>No activity yet</h3>
                  <p className="muted">Changes from you, your Mac Finder folder, or AI assistants will show up here right away.</p>
                </div>
              ) : (
                <div className="item-list" style={{ marginTop: 0 }}>
                  {events.map((ev) => (
                    <div key={ev.seq} className="list-row">
                      <div>
                        <div className="row-title">
                          <strong>{ev.actor}</strong>{" "}
                          <span className="muted">{friendlyEventText(ev)}</span>{" "}
                          <code>{ev.path}</code>
                          <span className="version-pill">v{ev.revision}</span>
                        </div>
                        <div className="row-sub">{timeAgo(ev.timestamp)}</div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* SETTINGS VIEW */}
        {view === "settings" && (
          <SettingsPanel
            api={api}
            activeDrive={activeDrive}
            onNotify={notify}
            initialTab={settingsTab}
            workspaceName={workspaceInfo?.name || "Workspace"}
            orgName={workspaceInfo?.org_name || "Team"}
            actor={workspaceInfo?.actor || ""}
            role={workspaceInfo?.role || "read"}
            currentTokenId={workspaceInfo?.token_id || ""}
            drives={drives}
            activeDriveId={activeDriveId}
            apiKeys={apiKeys}
            sandboxTokens={sandboxTokens}
            branding={branding}
            usage={usage}
            members={members}
            emailService={emailService}
            orgs={orgs}
            networkAuth={networkAuth}
            isApiKeyUser={workspaceInfo?.token_type === "api_key"}
            theme={theme}
            editorFontSize={editorFontSize}
            wsConnected={wsConnected}
            origin={window.location.origin}
            onChangeTheme={setTheme}
            onChangeEditorFontSize={setEditorFontSize}
            onDeleteDrive={async (driveId) => {
              try {
                await api.deleteDrive(driveId);
                const remaining = drives.filter((d) => d.id !== driveId);
                setDrives(remaining);
                if (activeDriveId === driveId && remaining[0]) {
                  setActiveDriveId(remaining[0].id);
                }
                notify("info", "Drive deleted.");
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not delete drive.");
              }
            }}
            onSaveBranding={async (body) => {
              try {
                const res = await api.updateBranding(body);
                setBranding(res.branding);
                notify("success", "Branding saved.");
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not save branding.");
              }
            }}
            onUploadLogo={async (file) => {
              try {
                const res = await api.uploadBrandingLogo(file);
                setBranding(res.branding);
                notify("success", "Custom logo uploaded!");
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not upload logo.");
              }
            }}
            onRemoveLogo={async () => {
              try {
                await api.removeBrandingLogo();
                setBranding((b) => ({ ...b, has_logo: false, logo_url: null }));
                notify("info", "Restored default logo.");
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not remove logo.");
              }
            }}
            onInviteMember={async (body) => {
              try {
                const res = await api.inviteMember(body);
                loadSettingsData();
                notify(
                  res.email_sent ? "success" : "info",
                  res.email_sent
                    ? `Sent invite email to ${body.email} via Cloudflare Email Service`
                    : `Created one-time invite link for ${body.email}`
                );
                return {
                  inviteUrl: res.invite_url,
                  emailSent: res.email_sent,
                  emailError: res.email_error,
                  personalKey: res.personal_key?.secret || null,
                };
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not invite teammate.");
                return null;
              }
            }}
            onUpdateMemberRole={async (memberId, nextRole) => {
              try {
                await api.updateMemberRole(memberId, nextRole);
                loadSettingsData();
                notify("success", "Updated permission level.");
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not update role.");
              }
            }}
            onRemoveMember={async (memberId) => {
              try {
                await api.removeMember(memberId);
                loadSettingsData();
                notify("info", "Removed member and revoked their personal key.");
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not remove member.");
              }
            }}
            onCreateOrg={async (body) => {
              try {
                const res = await api.createOrg(body);
                loadSettingsData();
                notify("success", `Created organization "${body.org_name}"`);
                return res.api_key.secret;
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not create organization.");
                return null;
              }
            }}
            onSwitchWithKey={(secret) => {
              replaceSessionToken(secret);
              setActiveDriveId("");
              setSelectedFile(null);
              setView("files");
            }}
            onSaveNetworkAuth={async (body) => {
              try {
                const res = await api.updateNetworkAuth(body);
                loadSettingsData();
                notify("success", "Network & Zero Trust settings saved.");
                return res.generated_proxy_secret;
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not save network settings.");
                return null;
              }
            }}
            onCreateSandboxToken={async (body) => {
              try {
                const res = await api.createSandboxToken(body);
                loadSettingsData();
                const {id, token} = res.sandbox_token;
                return token ? {id, token} : null;
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not create pass.");
                return null;
              }
            }}
            onRevokeSandboxToken={async (id) => {
              try {
                await api.revokeSandboxToken(id);
                notify("info", "Drive pass turned off.");
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not turn off the pass.");
              }
              await loadSettingsData();
            }}
            onCreateKey={async (name, role) => {
              try {
                const res = await api.createKey(name, role);
                loadSettingsData();
                return res.key.secret || null;
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not create key.");
                return null;
              }
            }}
            onRevokeKey={async (id) => {
              await api.revokeKey(id);
              loadSettingsData();
              notify("info", "Workspace key revoked.");
            }}
            onRotateKey={async (id) => {
              try {
                const res = await api.rotateKey(id);
                if (res.replaced_current_session && res.key.secret) {
                  replaceSessionToken(res.key.secret);
                } else {
                  loadSettingsData();
                }
                notify("success", `Rotated key "${res.key.name}". Old key is disabled immediately.`);
                return {
                  secret: res.key.secret || "",
                  name: res.key.name,
                  replacedSession: res.replaced_current_session,
                };
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not rotate key.");
                return null;
              }
            }}
            onLockdownDrive={async (driveId) => {
              try {
                const res = await api.lockdownDrive(driveId);
                loadSettingsData();
                notify(
                  "warn",
                  `Re-secured "${res.drive_name}" — revoked ${res.revoked_sandbox_tokens} active AI ${res.revoked_sandbox_tokens === 1 ? "pass" : "passes"}.`
                );
                return res.revoked_sandbox_tokens;
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not lock down drive.");
                return null;
              }
            }}
            onLockdownWorkspace={async () => {
              try {
                const res = await api.lockdownWorkspace();
                if (res.new_admin_key.secret) {
                  replaceSessionToken(res.new_admin_key.secret);
                }
                notify(
                  "warn",
                  `Workspace locked down: revoked ${res.revoked_api_keys} keys and ${res.revoked_sandbox_tokens} AI passes. You are now signed in with a fresh Admin key.`
                );
                return {
                  newAdminSecret: res.new_admin_key.secret || "",
                  revokedKeys: res.revoked_api_keys,
                  revokedPasses: res.revoked_sandbox_tokens,
                  rotatedProxySecret: res.rotated_tailscale_proxy_secret,
                };
              } catch (err) {
                notify("error", err instanceof Error ? err.message : "Could not lock down workspace.");
                return null;
              }
            }}
            onDownloadRecoveryCard={api.isPasskeySession ? undefined : handleDownloadRecoveryCard}
            onSignOut={handleSignOut}
          />
        )}
      </div>
    </div>
  );
}
