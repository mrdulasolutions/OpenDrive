import React, { useState } from "react";
import type { UsageSummary } from "../api";
import { IconCheck, IconHardDrive } from "../icons";
import { LogoCloudflare } from "./BrandLogos";

interface StoragePanelProps {
  summary: UsageSummary | null;
}

function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function StoragePanel({ summary }: StoragePanelProps) {
  const [estimateGB, setEstimateGB] = useState(50);

  const freeTierBytes = 10 * 1024 * 1024 * 1024; // 10 GB R2 Free Tier
  const totalBytes = summary?.usage.total_r2_bytes ?? 0;
  const freePct = Math.min(100, (totalBytes / freeTierBytes) * 100);

  // Cloudflare Workers Paid ($5/mo) + R2 ($0.015/GB-mo above 10 GB free) + $0 egress
  const isFreePlanEstimate = estimateGB <= 10;
  const extraGB = Math.max(0, estimateGB - 10);
  const estimatedMonthly = isFreePlanEstimate ? 0 : 5 + extraGB * 0.015;

  return (
    <div className="settings-stack">
      <div>
        <h1>Storage, limits &amp; costs</h1>
        <p className="page-subtitle">
          See how much space your workspace uses, what file types you can upload, and what Cloudflare charges as you grow.
        </p>
      </div>

      {/* Live Workspace Usage */}
      <div className="surface-card">
        <div className="card-head">
          <div className="card-head-with-logo">
            <div className="logo-badge"><IconHardDrive size={20} className="accent-icon" /></div>
            <div>
              <h3>Your live workspace usage</h3>
              <p className="muted">
                Includes active files, Recently Deleted files, and saved version history in Cloudflare R2.
              </p>
            </div>
          </div>
        </div>

        <div className="usage-stats-grid">
          <div className="usage-stat">
            <span className="muted">Active files</span>
            <strong>{summary?.usage.active_files ?? 0}</strong>
          </div>
          <div className="usage-stat">
            <span className="muted">Total R2 storage</span>
            <strong>{fmtBytes(totalBytes)}</strong>
          </div>
          <div className="usage-stat">
            <span className="muted">Saved versions</span>
            <strong>{summary?.usage.revision_count ?? 0}</strong>
          </div>
          <div className="usage-stat">
            <span className="muted">In trash (1h)</span>
            <strong>{summary?.usage.trashed_files ?? 0}</strong>
          </div>
        </div>

        <div className="quota-bar-wrap">
          <div className="quota-bar-head">
            <span>Free Cloudflare R2 allowance (10 GB / month)</span>
            <strong>{fmtBytes(totalBytes)} / 10 GB</strong>
          </div>
          <div className="quota-bar-track">
            <div className="quota-bar-fill" style={{ width: `${Math.max(freePct, totalBytes > 0 ? 1.5 : 0)}%` }} />
          </div>
        </div>

        {summary && summary.usage.drives.length > 0 && (
          <div className="item-list">
            <div className="list-label">By drive</div>
            {summary.usage.drives.map((d) => (
              <div key={d.drive_id} className="list-row">
                <div>
                  <strong>{d.name}</strong>
                  <div className="row-sub">
                    {d.active_files} {d.active_files === 1 ? "file" : "files"}
                    {d.trashed_files > 0 ? ` · ${d.trashed_files} in trash` : ""}
                  </div>
                </div>
                <span className="pill-soft">{fmtBytes(d.active_bytes)}</span>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Supported File Types & Limits */}
      <div className="surface-card">
        <h3>What you can upload &amp; limits</h3>
        <p className="muted">
          You can store <strong>any file type</strong>. Large files automatically split into 16 MB streaming chunks so they never hit Cloudflare&apos;s 100 MB single-request limit.
        </p>

        <div className="kv-grid">
          <div className="kv-row">
            <span className="muted">Allowed file types</span>
            <strong>Any file (code, docs, images, PDFs, videos, ZIPs, Parquet, audio)</strong>
          </div>
          <div className="kv-row">
            <span className="muted">In-browser editing &amp; 3-way auto-merge</span>
            <span>35+ text &amp; code types (Markdown, JSON, Python, TS/JS, Go, CSV, YAML, SQL…)</span>
          </div>
          <div className="kv-row">
            <span className="muted">Max single file size</span>
            <strong>Up to 5 TiB (auto-streams in 16 MB chunks for files &gt; 12 MB)</strong>
          </div>
          <div className="kv-row">
            <span className="muted">How many files</span>
            <span>Hundreds of thousands on Free (500 MB D1) · Millions on Paid (10 GB D1)</span>
          </div>
          <div className="kv-row">
            <span className="muted">Instant full-text search (grep)</span>
            <span>Text &amp; code files up to {fmtBytes(summary?.limits.grep_max_file_bytes ?? 2_097_152)} each</span>
          </div>
          <div className="kv-row">
            <span className="muted">Recently Deleted recovery</span>
            <span>Kept for {Math.round((summary?.limits.restore_window_seconds ?? 3600) / 60)} minutes before auto-cleanup</span>
          </div>
          <div className="kv-row">
            <span className="muted">Custom white-label logo</span>
            <span>PNG, JPG, WebP, or safe SVG up to 2 MB</span>
          </div>
        </div>
      </div>

      {/* Interactive Cloudflare Cost Estimator */}
      <div className="surface-card">
        <div className="card-head">
          <div className="card-head-with-logo">
            <div className="logo-badge"><LogoCloudflare size={22} /></div>
            <div>
              <h3>Cloudflare cost estimator</h3>
              <p className="muted">
                Cloudflare R2 has <strong>$0 download &amp; bandwidth fees</strong> — even when streaming gigabytes to Mac Finder.
              </p>
            </div>
          </div>
          <div className="cost-badge">
            <span className="cost-number">
              {estimatedMonthly === 0 ? "$0" : `~$${estimatedMonthly.toFixed(2)}`}
            </span>
            <span className="muted">/ month</span>
          </div>
        </div>

        <label className="field">
          <span>
            Planned storage: <strong>{estimateGB} GB</strong>{" "}
            <span className="muted">
              ({isFreePlanEstimate ? "Fits inside Cloudflare's Free Tier!" : "Workers Paid ($5) + $0.015/GB above 10 GB free"})
            </span>
          </span>
          <input
            type="range"
            min={1}
            max={500}
            step={1}
            value={estimateGB}
            onChange={(e) => setEstimateGB(Number(e.target.value))}
            className="cost-slider"
          />
        </label>

        <div className="checklist-row">
          <span className="check-chip"><IconCheck size={13} /> First 10 GB R2 free forever</span>
          <span className="check-chip"><IconCheck size={13} /> $0 download / Finder egress</span>
          <span className="check-chip"><IconCheck size={13} /> 5 GB D1 + 10M Workers reqs on $5 Paid</span>
        </div>
      </div>
    </div>
  );
}
