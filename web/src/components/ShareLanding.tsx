import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  OpenDriveApi,
  type PublicShareAccessResult,
  type PublicShareFileItem,
  type PublicShareInfo,
} from "../api";
import {
  BrandLogo,
  IconCheck,
  IconClock,
  IconDownload,
  IconFile,
  IconFolder,
  IconShield,
  IconUpload,
} from "../icons";
import { SafeMarkdownView } from "./FilePreview";

export interface ShareLandingProps {
  token: string;
  baseUrl?: string;
  onExitShare?: () => void;
}

interface UploadItem {
  id: string;
  filename: string;
  size: number;
  percent: number;
  status: "uploading" | "done" | "error";
  path?: string;
  error?: string;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatExpiry(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

export function ShareLanding({ token, baseUrl = "", onExitShare }: ShareLandingProps) {
  const api = useMemo(() => new OpenDriveApi(baseUrl, ""), [baseUrl]);

  const [info, setInfo] = useState<PublicShareInfo | null>(null);
  const [loadingInfo, setLoadingInfo] = useState(true);
  const [infoError, setInfoError] = useState<string | null>(null);

  const [password, setPassword] = useState("");
  const [email, setEmail] = useState("");
  const [uploaderName, setUploaderName] = useState("");
  const [unlocked, setUnlocked] = useState(false);
  const [unlocking, setUnlocking] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const [accessData, setAccessData] = useState<PublicShareAccessResult | null>(null);
  const [previewFile, setPreviewFile] = useState<PublicShareFileItem | null>(null);

  const [dragging, setDragging] = useState(false);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Load public share metadata
  useEffect(() => {
    let cancelled = false;
    setLoadingInfo(true);
    setInfoError(null);
    setUnlocked(false);
    setAccessData(null);

    api
      .getPublicShareInfo(token)
      .then(async (shareInfo) => {
        if (cancelled) return;
        setInfo(shareInfo);
        const needsGate = shareInfo.requires_password || Boolean(shareInfo.allowed_email_domain);
        if (!needsGate) {
          if (shareInfo.kind === "read") {
            try {
              const res = await api.accessPublicShare(token, {});
              if (!cancelled) {
                setAccessData(res);
                setUnlocked(true);
                if (res.file) setPreviewFile(res.file);
              }
            } catch (err) {
              if (!cancelled) {
                setUnlockError(err instanceof Error ? err.message : "Could not load shared files.");
              }
            }
          } else {
            setUnlocked(true);
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setInfoError(
            err instanceof Error ? err.message : "This share link is invalid, expired, or has been revoked."
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingInfo(false);
      });

    return () => {
      cancelled = true;
    };
  }, [api, token]);

  const handleUnlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!info) return;
    setUnlockError(null);

    if (info.allowed_email_domain) {
      const domain = info.allowed_email_domain.replace(/^@/, "").toLowerCase();
      if (!email.trim().toLowerCase().endsWith(`@${domain}`)) {
        setUnlockError(`Please enter an email address ending in @${domain}.`);
        return;
      }
    }

    setUnlocking(true);
    try {
      const res = await api.accessPublicShare(token, {
        password: password || undefined,
        email: email.trim() || undefined,
      });
      setAccessData(res);
      setUnlocked(true);
      if (res.file) setPreviewFile(res.file);
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : "Verification failed. Check your password or email.");
    } finally {
      setUnlocking(false);
    }
  };

  const handleDownloadFile = async (item?: PublicShareFileItem) => {
    const directUrl = item?.download_url || accessData?.download_url;
    if (directUrl) {
      const a = document.createElement("a");
      a.href = directUrl.startsWith("http") ? directUrl : `${baseUrl.replace(/\/+$/, "")}${directUrl}`;
      a.download = item?.filename || info?.file_name || "download";
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      return;
    }

    // Fallback: request file content via access endpoint
    try {
      const res = await api.accessPublicShare(token, {
        password: password || undefined,
        email: email.trim() || undefined,
        document_id: item?.document_id,
      });
      if (res.download_url) {
        window.open(
          res.download_url.startsWith("http") ? res.download_url : `${baseUrl.replace(/\/+$/, "")}${res.download_url}`,
          "_blank",
          "noopener,noreferrer"
        );
      } else if (res.file?.download_url) {
        window.open(
          res.file.download_url.startsWith("http")
            ? res.file.download_url
            : `${baseUrl.replace(/\/+$/, "")}${res.file.download_url}`,
          "_blank",
          "noopener,noreferrer"
        );
      } else {
        const text = res.file?.text ?? res.text;
        if (typeof text === "string") {
          const blob = new Blob([text], { type: item?.format || "text/plain;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = item?.filename || info?.file_name || "file.txt";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          window.setTimeout(() => URL.revokeObjectURL(url), 1500);
        }
      }
    } catch (err) {
      setUnlockError(err instanceof Error ? err.message : "Download failed.");
    }
  };

  const handleDropboxFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    for (const file of files) {
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setUploads((prev) => [
        { id, filename: file.name, size: file.size, percent: 5, status: "uploading" },
        ...prev,
      ]);

      try {
        const res = await api.uploadToPublicDropbox(token, file, {
          password: password || undefined,
          email: email.trim() || undefined,
          filename: file.name,
          uploader_name: uploaderName.trim() || undefined,
          onProgress: (pct) => {
            setUploads((prev) => prev.map((u) => (u.id === id ? { ...u, percent: pct } : u)));
          },
        });
        setUploads((prev) =>
          prev.map((u) =>
            u.id === id ? { ...u, percent: 100, status: "done", path: res.path || file.name } : u
          )
        );
      } catch (err) {
        setUploads((prev) =>
          prev.map((u) =>
            u.id === id
              ? {
                  ...u,
                  status: "error",
                  error: err instanceof Error ? err.message : "Upload failed.",
                }
              : u
          )
        );
      }
    }
  };

  const singleFile = accessData?.file || (previewFile && !accessData?.files ? previewFile : null);
  const singleText = singleFile?.text ?? accessData?.text ?? null;
  const singleName = singleFile?.filename || info?.file_name || "Shared file";
  const isSingleMarkdown = singleName.toLowerCase().endsWith(".md") || singleName.toLowerCase().endsWith(".mdx");
  const completedUploads = uploads.filter((u) => u.status === "done").length;

  return (
    <div className="setup-shell" style={{ alignItems: "flex-start", paddingTop: "3rem", paddingBottom: "3rem" }}>
      <div className="setup-card" style={{ maxWidth: 680 }}>
        {/* Header / Workspace Branding */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "1rem", flexWrap: "wrap" }}>
          <div className="setup-brand">
            <BrandLogo size={36} />
            <div>
              <div className="setup-brand-name">{info?.brand_name || "OpenDrive"}</div>
              <div className="setup-brand-tag">
                {info ? `Shared from ${info.drive_name}` : "Secure External Share"}
              </div>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "0.45rem" }}>
            {info && (
              <span className={info.kind === "dropbox" ? "pill-accent" : "pill-soft"}>
                {info.kind === "dropbox" ? "File Request Dropbox" : "Read-Only Share"}
              </span>
            )}
            {onExitShare && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={onExitShare}>
                Sign in
              </button>
            )}
          </div>
        </div>

        {/* Loading / Error states */}
        {loadingInfo ? (
          <div style={{ padding: "2rem 0", textAlign: "center" }}>
            <p className="muted">Loading share link...</p>
          </div>
        ) : infoError || !info ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
            <div className="alert alert-error">{infoError || "Share link not found."}</div>
            <p className="muted" style={{ fontSize: 13 }}>
              Ask the workspace owner for a fresh link if this one expired or was revoked.
            </p>
          </div>
        ) : (
          <>
            {/* Share title & metadata */}
            <div style={{ display: "flex", flexDirection: "column", gap: "0.4rem" }}>
              <h1 style={{ fontSize: 21 }}>{info.label || (info.kind === "dropbox" ? "Upload files" : info.file_name || "Shared files")}</h1>
              <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", flexWrap: "wrap", fontSize: 12.5 }} className="muted">
                <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                  <IconClock size={13} />
                  Expires {formatExpiry(info.expires_at)}
                </span>
                {info.folder_prefix && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                    <IconFolder size={13} />
                    <code>/{info.folder_prefix}</code>
                  </span>
                )}
                {info.file_size !== undefined && (
                  <span>{formatBytes(info.file_size)}</span>
                )}
                {info.allowed_email_domain && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "0.3rem" }}>
                    <IconShield size={13} />
                    @{info.allowed_email_domain.replace(/^@/, "")} required
                  </span>
                )}
              </div>
            </div>

            {unlockError && <div className="alert alert-error">{unlockError}</div>}

            {/* Gate form if password or email domain required */}
            {!unlocked ? (
              <form className="stack-form" onSubmit={handleUnlock}>
                {info.allowed_email_domain && (
                  <label className="field">
                    <span>Work email (@{info.allowed_email_domain.replace(/^@/, "")})</span>
                    <input
                      type="email"
                      required
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      placeholder={`you@${info.allowed_email_domain.replace(/^@/, "")}`}
                    />
                  </label>
                )}
                {info.requires_password && (
                  <label className="field">
                    <span>Share password</span>
                    <input
                      type="password"
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Enter the password shared with you"
                    />
                  </label>
                )}
                <button type="submit" className="btn btn-primary btn-lg" disabled={unlocking}>
                  {unlocking
                    ? "Verifying..."
                    : info.kind === "dropbox"
                      ? "Continue to File Dropbox"
                      : "Unlock Shared Files"}
                </button>
              </form>
            ) : info.kind === "read" ? (
              /* READ-ONLY SHARE VIEW */
              <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
                {accessData?.files && accessData.files.length > 0 ? (
                  <>
                    <div className="item-list" style={{ marginTop: 0 }}>
                      {accessData.files.map((item) => (
                        <div key={item.document_id} className="list-row">
                          <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", minWidth: 0, flex: 1 }}>
                            <IconFile size={16} className="row-file-icon" />
                            <div style={{ minWidth: 0 }}>
                              <div className="row-title">
                                <strong className="truncate">{item.filename}</strong>
                              </div>
                              <div className="row-sub">
                                <code>{item.path}</code> · {formatBytes(item.size_bytes)}
                              </div>
                            </div>
                          </div>
                          <div style={{ display: "flex", gap: "0.4rem", flexShrink: 0 }}>
                            {!item.is_binary && item.text && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => setPreviewFile(item)}
                              >
                                Preview
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-secondary btn-sm"
                              onClick={() => void handleDownloadFile(item)}
                            >
                              <IconDownload size={14} />
                              <span>Download</span>
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>

                    {previewFile && previewFile.text && (
                      <div
                        style={{
                          border: "1px solid var(--border)",
                          borderRadius: "var(--radius-md)",
                          padding: "1rem 1.15rem",
                          background: "var(--bg)",
                          maxHeight: 420,
                          overflow: "auto",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", marginBottom: "0.6rem" }}>
                          <strong>{previewFile.filename}</strong>
                          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPreviewFile(null)}>
                            Close preview
                          </button>
                        </div>
                        {previewFile.filename.toLowerCase().endsWith(".md") ? (
                          <SafeMarkdownView content={previewFile.text} />
                        ) : (
                          <pre className="code-surface" style={{ whiteSpace: "pre-wrap" }}>{previewFile.text}</pre>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  /* Single File Read View */
                  <div style={{ display: "flex", flexDirection: "column", gap: "0.85rem" }}>
                    <div className="list-row">
                      <div style={{ display: "flex", alignItems: "center", gap: "0.65rem", minWidth: 0 }}>
                        <IconFile size={18} className="accent-icon" />
                        <div style={{ minWidth: 0 }}>
                          <strong className="truncate" style={{ display: "block" }}>{singleName}</strong>
                          <span className="row-sub">
                            {singleFile ? `${singleFile.format} · ${formatBytes(singleFile.size_bytes)}` : "Ready to download"}
                          </span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => void handleDownloadFile(singleFile ?? undefined)}
                      >
                        <IconDownload size={14} />
                        <span>Download</span>
                      </button>
                    </div>

                    {singleText !== null && (
                      <div
                        style={{
                          border: "1px solid var(--border)",
                          borderRadius: "var(--radius-md)",
                          padding: "1rem 1.2rem",
                          background: "var(--bg)",
                          maxHeight: 460,
                          overflow: "auto",
                        }}
                      >
                        {isSingleMarkdown ? (
                          <SafeMarkdownView content={singleText} />
                        ) : (
                          <pre className="code-surface" style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                            {singleText}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            ) : (
              /* FILE REQUEST DROPBOX VIEW */
              <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
                <label className="field">
                  <span>Your name (optional — helps the team identify your upload)</span>
                  <input
                    type="text"
                    value={uploaderName}
                    onChange={(e) => setUploaderName(e.target.value)}
                    placeholder="e.g. Alex Rivera"
                  />
                </label>

                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragging(false);
                    void handleDropboxFiles(e.dataTransfer.files);
                  }}
                  onClick={() => fileInputRef.current?.click()}
                  style={{
                    border: `2px dashed ${dragging ? "var(--accent)" : "var(--border-strong)"}`,
                    background: dragging ? "var(--accent-soft)" : "var(--surface-subtle)",
                    borderRadius: "var(--radius-lg)",
                    padding: "2.2rem 1.5rem",
                    textAlign: "center",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    alignItems: "center",
                    gap: "0.55rem",
                    transition: "border-color 120ms ease, background 120ms ease",
                  }}
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    style={{ display: "none" }}
                    onChange={(e) => {
                      if (e.target.files) void handleDropboxFiles(e.target.files);
                      e.target.value = "";
                    }}
                  />
                  <div
                    style={{
                      width: 48,
                      height: 48,
                      borderRadius: 12,
                      background: "var(--surface)",
                      border: "1px solid var(--border)",
                      color: "var(--accent)",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                    }}
                  >
                    <IconUpload size={22} />
                  </div>
                  <strong style={{ fontSize: 15 }}>Drop files here to upload</strong>
                  <span className="muted" style={{ fontSize: 13 }}>
                    or click to browse · delivered directly into{" "}
                    <code>/{info.folder_prefix || "root"}</code>
                  </span>
                </div>

                {completedUploads > 0 && (
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "0.6rem",
                      padding: "0.7rem 0.9rem",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--ok-bg)",
                      color: "var(--ok-text)",
                      fontSize: 13.5,
                      fontWeight: 500,
                    }}
                  >
                    <IconCheck size={16} />
                    <span>
                      {completedUploads} file{completedUploads === 1 ? "" : "s"} received safely! You can drop more or close this page.
                    </span>
                  </div>
                )}

                {uploads.length > 0 && (
                  <div className="item-list" style={{ marginTop: 0 }}>
                    {uploads.map((u) => (
                      <div key={u.id} className="list-row" style={{ flexDirection: "column", alignItems: "stretch", gap: "0.4rem" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "0.75rem" }}>
                          <div style={{ minWidth: 0 }}>
                            <strong className="truncate" style={{ display: "block", fontSize: 13.5 }}>
                              {u.filename}
                            </strong>
                            <span className="muted" style={{ fontSize: 12 }}>
                              {formatBytes(u.size)}
                              {u.path ? ` · saved as ${u.path}` : ""}
                            </span>
                          </div>
                          {u.status === "done" ? (
                            <span className="pill-ok" style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                              <IconCheck size={12} /> Uploaded
                            </span>
                          ) : u.status === "error" ? (
                            <span
                              style={{
                                fontSize: 12,
                                fontWeight: 500,
                                padding: "0.16rem 0.55rem",
                                borderRadius: 999,
                                background: "var(--danger-bg)",
                                color: "var(--danger-text)",
                              }}
                            >
                              Failed
                            </span>
                          ) : (
                            <span className="pill-soft">{u.percent}%</span>
                          )}
                        </div>
                        {u.status === "uploading" && (
                          <div className="quota-bar-track" style={{ height: 5 }}>
                            <div className="quota-bar-fill" style={{ width: `${u.percent}%` }} />
                          </div>
                        )}
                        {u.error && <div className="alert alert-error">{u.error}</div>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
