import React, { useState } from "react";
import { IconCheck, IconDownload, IconPlus, IconShield, IconSparkles, IconUpload } from "../icons";

export interface GettingStartedCardProps {
  workspaceName: string;
  driveName: string;
  origin: string;
  apiKey?: string | null;
  hasFiles: boolean;
  hasConnectedAi: boolean;
  onCreateWelcomeFile?: () => void | Promise<void>;
  onUploadClick?: () => void;
  onConnectAiClick?: () => void;
  onDismiss?: () => void;
}

export function GettingStartedCard({
  workspaceName,
  driveName,
  origin,
  apiKey,
  hasFiles,
  hasConnectedAi,
  onCreateWelcomeFile,
  onUploadClick,
  onConnectAiClick,
  onDismiss,
}: GettingStartedCardProps) {
  const [creatingWelcome, setCreatingWelcome] = useState(false);
  const [savedCard, setSavedCard] = useState(false);

  const steps = [
    {
      id: "drive",
      done: true,
      title: "Create your drive",
      detail: `Ready to use: "${driveName}" inside ${workspaceName}.`,
    },
    {
      id: "file",
      done: hasFiles,
      title: "Drop a file or create Welcome.md",
      detail: hasFiles
        ? "Great — your drive already has files ready for humans and AI."
        : "Drag & drop any file here, or create a starter Welcome.md note.",
    },
    {
      id: "ai",
      done: hasConnectedAi,
      title: "Connect your first AI tool",
      detail: hasConnectedAi
        ? "AI access is configured. Your tools can read and edit safely."
        : "Link Claude Code, Grok Build, Hermes, OpenClaw, OpenCode, or OpenWork in one click with a safe pass.",
    },
  ];

  const completedCount = steps.filter((s) => s.done).length;
  const pct = Math.round((completedCount / steps.length) * 100);

  const handleSaveRecoveryCard = () => {
    const cleanOrigin = origin.replace(/\/+$/, "");
    const keyLine = apiKey
      ? `Admin API Key: ${apiKey}`
      : "Admin API Key: (Signed in via existing session — store the key you copied during setup here)";
    const content = [
      "============================================================",
      "OPENDRIVE RECOVERY CARD — KEEP IN YOUR PASSWORD MANAGER",
      "============================================================",
      `Workspace:     ${workspaceName}`,
      `Default Drive: ${driveName}`,
      `Console URL:   ${cleanOrigin}`,
      keyLine,
      `Saved At:      ${new Date().toISOString()}`,
      "",
      "Quick CLI Sign-In:",
      `  export OPENDRIVE_URL="${cleanOrigin}"`,
      `  export OPENDRIVE_API_KEY="${apiKey || "<paste-your-admin-key>"}"`,
      "  opendrive file list",
      "",
      "Security Tip:",
      "  Never commit this file to Git. Store it in 1Password, Apple Passwords,",
      "  or Bitwarden, then delete this download from your Downloads folder.",
      "============================================================",
      "",
    ].join("\n");

    const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `opendrive-recovery-card-${workspaceName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "workspace"}.txt`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
    setSavedCard(true);
    window.setTimeout(() => setSavedCard(false), 3000);
  };

  const handleCreateWelcome = async () => {
    if (!onCreateWelcomeFile) return;
    setCreatingWelcome(true);
    try {
      await onCreateWelcomeFile();
    } finally {
      setCreatingWelcome(false);
    }
  };

  return (
    <div
      className="surface-card"
      style={{
        borderColor: "var(--accent-border)",
        background: "linear-gradient(180deg, var(--accent-soft) 0%, var(--surface) 45%)",
      }}
    >
      <div className="card-head" style={{ alignItems: "center", flexWrap: "wrap" }}>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: "0.5rem", flexWrap: "wrap" }}>
            <h3 style={{ margin: 0 }}>Getting started with {workspaceName}</h3>
            <span className={completedCount === steps.length ? "pill-ok" : "pill-soft"}>
              {completedCount} of {steps.length} complete
            </span>
          </div>
          <p className="muted" style={{ fontSize: 13, marginTop: "0.2rem" }}>
            Three quick steps to set up your shared workspace and keep your admin key safe.
          </p>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "0.45rem", flexWrap: "wrap" }}>
          <button
            type="button"
            className={`btn btn-secondary btn-sm ${savedCard ? "btn-copied" : ""}`}
            onClick={handleSaveRecoveryCard}
          >
            {savedCard ? <IconCheck size={14} /> : <IconDownload size={14} />}
            <span>{savedCard ? "Recovery card saved!" : "Save recovery card (.txt)"}</span>
          </button>
          {onDismiss && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={onDismiss}>
              Dismiss
            </button>
          )}
        </div>
      </div>

      {/* Progress bar */}
      <div className="quota-bar-track" style={{ height: 6 }}>
        <div className="quota-bar-fill" style={{ width: `${pct}%` }} />
      </div>

      {/* 3-step checklist */}
      <div style={{ display: "flex", flexDirection: "column", gap: "0.55rem" }}>
        {steps.map((step, idx) => (
          <div
            key={step.id}
            className="list-row"
            style={{
              background: "var(--surface)",
              borderColor: step.done ? "var(--border)" : "var(--border-strong)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "0.7rem", minWidth: 0, flex: 1 }}>
              <span
                style={{
                  width: 24,
                  height: 24,
                  borderRadius: "50%",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  fontSize: 12,
                  fontWeight: 700,
                  background: step.done ? "var(--ok-bg)" : "var(--surface-subtle)",
                  color: step.done ? "var(--ok-text)" : "var(--muted)",
                  border: step.done ? "1px solid transparent" : "1px solid var(--border-strong)",
                }}
              >
                {step.done ? <IconCheck size={13} /> : idx + 1}
              </span>
              <div style={{ minWidth: 0 }}>
                <div className="row-title">
                  <strong style={{ textDecoration: step.done ? "line-through" : undefined, color: step.done ? "var(--muted)" : "var(--text)" }}>
                    {step.title}
                  </strong>
                  {step.done && <span className="pill-ok">Done</span>}
                </div>
                <div className="row-sub">{step.detail}</div>
              </div>
            </div>

            {step.id === "file" && !step.done && (
              <div style={{ display: "flex", gap: "0.4rem", flexWrap: "wrap", flexShrink: 0 }}>
                {onCreateWelcomeFile && (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={creatingWelcome}
                    onClick={() => void handleCreateWelcome()}
                  >
                    <IconPlus size={14} />
                    <span>{creatingWelcome ? "Creating..." : "Create Welcome.md"}</span>
                  </button>
                )}
                {onUploadClick && (
                  <button type="button" className="btn btn-secondary btn-sm" onClick={onUploadClick}>
                    <IconUpload size={14} />
                    <span>Upload file</span>
                  </button>
                )}
              </div>
            )}

            {step.id === "ai" && !step.done && onConnectAiClick && (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ flexShrink: 0 }}
                onClick={onConnectAiClick}
              >
                <IconSparkles size={14} />
                <span>Connect AI tool</span>
              </button>
            )}
          </div>
        ))}
      </div>

      <div className="helper-text" style={{ display: "flex", alignItems: "center", gap: "0.4rem" }}>
        <IconShield size={14} className="accent-icon" />
        <span>Tip: Save your recovery card in your password manager so you never lose admin access.</span>
      </div>
    </div>
  );
}
