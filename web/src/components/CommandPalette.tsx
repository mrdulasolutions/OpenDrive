import React, { useEffect, useMemo, useState } from "react";
import type { Drive, FileEntry } from "../api";
import {
  IconActivity,
  IconClock,
  IconFile,
  IconFolderSolid,
  IconGitBranch,
  IconGitPR,
  IconHistory,
  IconKey,
  IconLayers,
  IconLogOut,
  IconMoon,
  IconPlus,
  IconSearch,
  IconSettings,
  IconShield,
  IconSparkles,
  IconSun,
  IconUsers,
} from "../icons";
import { LogoFinder } from "./BrandLogos";

export type CommandPaletteTarget =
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
  | "settings"
  | "settings-access"
  | "settings-policies"
  | "settings-webhooks"
  | "settings-audit"
  | "settings-cloudflare";

interface CommandItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  icon: React.ReactNode;
  onSelect: () => void;
}

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  files: FileEntry[];
  drives: Drive[];
  theme: "light" | "dark";
  onSelectFile: (file: FileEntry) => void;
  onSelectDrive: (driveId: string) => void;
  onNewFile: () => void;
  onNavigate: (target: CommandPaletteTarget) => void;
  onToggleTheme: () => void;
  onSignOut?: () => void;
}

export function CommandPalette({
  open,
  onClose,
  files,
  drives,
  theme,
  onSelectFile,
  onSelectDrive,
  onNewFile,
  onNavigate,
  onToggleTheme,
  onSignOut,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);

  useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIdx(0);
    }
  }, [open]);

  const items = useMemo<CommandItem[]>(() => {
    const actions: CommandItem[] = [
      {
        id: "new-file",
        group: "Actions",
        label: "Create a new file",
        icon: <IconPlus size={15} />,
        onSelect: () => {
          onClose();
          onNewFile();
        },
      },
      {
        id: "go-artifacts",
        group: "Artifacts",
        label: "Artifacts: Git Repositories",
        hint: "Git",
        keywords: "git repo commit sync cloudflare artifacts",
        icon: <IconGitBranch size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("artifacts");
        },
      },
      {
        id: "go-prs",
        group: "Artifacts",
        label: "Artifacts: Agent PRs",
        hint: "PRs",
        keywords: "pull requests forks proposals merge queue",
        icon: <IconGitPR size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("prs");
        },
      },
      {
        id: "go-reviews",
        group: "Workspace",
        label: "Reviews & Diffs",
        hint: "Approvals",
        keywords: "pending approvals review changes diff",
        icon: <IconShield size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("reviews");
        },
      },
      {
        id: "go-snapshots",
        group: "Workspace",
        label: "Drive Snapshots",
        hint: "Rollback",
        keywords: "backup checkpoint restore time travel",
        icon: <IconClock size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("snapshots");
        },
      },
      {
        id: "go-shares",
        group: "Workspace",
        label: "Share Links & Dropboxes",
        hint: "Sharing",
        keywords: "public link dropbox upload expiring share",
        icon: <IconUsers size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("shares");
        },
      },
      {
        id: "go-blackboard",
        group: "Workspace",
        label: "Swarm Blackboard",
        hint: "Memory",
        keywords: "shared working memory kv agents swarm",
        icon: <IconLayers size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("blackboard");
        },
      },
      {
        id: "go-finder",
        group: "Navigate",
        label: "Mount drive on Mac Finder, Windows Explorer, or Linux",
        hint: "Guide",
        icon: <LogoFinder size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("finder");
        },
      },
      {
        id: "go-agents",
        group: "Navigate",
        label: "Connect AI tools (Claude, Grok Build, Hermes, OpenClaw, OpenCode)",
        icon: <IconSparkles size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("agents");
        },
      },
      {
        id: "go-activity",
        group: "Navigate",
        label: "Open live activity feed",
        icon: <IconActivity size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("activity");
        },
      },
      {
        id: "go-policies",
        group: "Settings",
        label: "Settings: Policies & ACLs",
        hint: "Policies",
        keywords: "acl permissions quotas retention secrets guard approval rules",
        icon: <IconShield size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("settings-policies");
        },
      },
      {
        id: "go-webhooks",
        group: "Settings",
        label: "Settings: Webhooks",
        hint: "Webhooks",
        keywords: "hmac callbacks events automation notifications",
        icon: <IconActivity size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("settings-webhooks");
        },
      },
      {
        id: "go-audit",
        group: "Settings",
        label: "Settings: Audit Log",
        hint: "Audit",
        keywords: "compliance history security log events",
        icon: <IconHistory size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("settings-audit");
        },
      },
      {
        id: "go-keys",
        group: "Security",
        label: "Rotate keys, emergency lockdown, & temporary AI passes",
        icon: <IconKey size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("settings-access");
        },
      },
      {
        id: "go-cf",
        group: "Settings",
        label: "Cloudflare & server status",
        icon: <IconSettings size={15} />,
        onSelect: () => {
          onClose();
          onNavigate("settings-cloudflare");
        },
      },
      {
        id: "toggle-theme",
        group: "Preferences",
        label: `Switch to ${theme === "light" ? "Dark" : "Light"} mode`,
        icon: theme === "light" ? <IconMoon size={15} /> : <IconSun size={15} />,
        onSelect: () => {
          onClose();
          onToggleTheme();
        },
      },
      ...(onSignOut
        ? [
            {
              id: "sign-out",
              group: "Account",
              label: "Sign out securely from this browser",
              keywords: "logout log out signout sign out exit lock switch account",
              icon: <IconLogOut size={15} />,
              onSelect: () => {
                onClose();
                onSignOut();
              },
            },
          ]
        : []),
    ];

    const driveItems: CommandItem[] = drives.map((d) => ({
      id: `drv-${d.id}`,
      group: "Drives",
      label: `Open drive: ${d.name}`,
      icon: <IconFolderSolid size={15} className="nav-folder-icon" />,
      onSelect: () => {
        onClose();
        onSelectDrive(d.id);
      },
    }));

    const fileItems: CommandItem[] = files.slice(0, 40).map((f) => ({
      id: `file-${f.document_id}`,
      group: "Files",
      label: f.path,
      hint: `v${f.revision}`,
      icon: <IconFile size={15} />,
      onSelect: () => {
        onClose();
        onSelectFile(f);
      },
    }));

    const all = [...actions, ...driveItems, ...fileItems];
    const q = query.trim().toLowerCase();
    if (!q) return all.slice(0, 20);
    return all
      .filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.group.toLowerCase().includes(q) ||
          (item.hint ? item.hint.toLowerCase().includes(q) : false) ||
          (item.keywords ? item.keywords.toLowerCase().includes(q) : false)
      )
      .slice(0, 20);
  }, [query, files, drives, theme, onClose, onNewFile, onNavigate, onSelectDrive, onSelectFile, onToggleTheme]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="cmd-palette"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          else if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIdx((i) => Math.min(items.length - 1, i + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx((i) => Math.max(0, i - 1));
          } else if (e.key === "Enter" && items[activeIdx]) {
            e.preventDefault();
            items[activeIdx].onSelect();
          }
        }}
      >
        <div className="cmd-input-row">
          <IconSearch size={16} className="muted" />
          <input
            placeholder="Jump to a file, drive, or action…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          <kbd>Esc</kbd>
        </div>
        <div className="cmd-list">
          {items.length === 0 ? (
            <div className="cmd-empty">No matches for &ldquo;{query}&rdquo;</div>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={`cmd-item ${idx === activeIdx ? "active" : ""}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={item.onSelect}
              >
                <span className="cmd-item-icon">{item.icon}</span>
                <span className="cmd-item-label truncate">{item.label}</span>
                <span className="cmd-item-group">{item.hint || item.group}</span>
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
