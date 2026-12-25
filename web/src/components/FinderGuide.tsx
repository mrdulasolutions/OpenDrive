import React, { useState } from "react";
import type { Drive } from "../api";
import {
  IconCheck,
  IconClock,
  IconDesktop,
  IconDownload,
  IconFile,
  IconFolderSolid,
  IconHardDrive,
  IconShield,
} from "../icons";
import { LogoFinder, LogoLinux, LogoWindows } from "./BrandLogos";
import { CopyButton } from "./CopyButton";

interface FinderGuideProps {
  drives: Drive[];
  activeDrive: Drive | undefined;
  origin: string;
  apiKey: string;
}

type OSId = "mac" | "windows" | "linux";

function detectDefaultOS(): OSId {
  const ua = (navigator.userAgent || "").toLowerCase();
  if (ua.includes("windows")) return "windows";
  if (ua.includes("linux") && !ua.includes("android")) return "linux";
  return "mac";
}

export function FinderGuide({ drives, activeDrive, origin, apiKey }: FinderGuideProps) {
  const [os, setOs] = useState<OSId>(() => detectDefaultOS());
  const [selectedSlug, setSelectedSlug] = useState(activeDrive?.slug || drives[0]?.slug || "shared");
  const [readOnly, setReadOnly] = useState(false);
  const [driveLetter, setDriveLetter] = useState("O:");
  const [showLogin, setShowLogin] = useState(false);

  const chosenDrive = drives.find((d) => d.slug === selectedSlug) || activeDrive || drives[0];
  const driveName = chosenDrive?.name || "Shared";
  const driveSlug = chosenDrive?.slug || "default";
  const unixPath = `~/OpenDrive/${driveName.replace(/\s+/g, "-")}`;

  const safeKey = apiKey || "<YOUR_WORKSPACE_KEY>";
  const goInstall = "go install github.com/mrdulasolutions/OpenDrive/cli/cmd/opendrive@latest";
  // Prefer the fresh binary even if an older copy appears first on PATH.
  const installCmd = os === "windows"
    ? goInstall
    : goInstall + ' && gobin="$(go env GOBIN)" && export PATH="${gobin:-$(go env GOPATH)/bin}:$PATH"';

  const macCombinedCmd = `opendrive auth login --url "${origin}" --key "${safeKey}" && opendrive mount ${driveSlug} --at ${unixPath}${readOnly ? " --read-only" : ""} --open`;
  const macUnmountCmd = `opendrive unmount ${unixPath}`;

  const winCombinedCmd = `opendrive.exe auth login --url "${origin}" --key "${safeKey}" ; opendrive.exe mount ${driveSlug} --at ${driveLetter}${readOnly ? " --read-only" : ""} --open`;
  const winUnmountCmd = `opendrive.exe unmount ${driveLetter}`;
  const winPinCmd = `(New-Object -ComObject Shell.Application).Namespace("${driveLetter}\\").Self.InvokeVerb("pintohome")`;

  const linuxCombinedCmd = `opendrive auth login --url "${origin}" --key "${safeKey}" && opendrive mount ${driveSlug} --at ${unixPath}${readOnly ? " --read-only" : ""}`;
  const linuxUnmountCmd = `opendrive unmount ${unixPath}`;

  const trayCmd =
    os === "windows"
      ? `opendrive.exe tray --drive ${driveSlug} --at ${driveLetter} --open`
      : `opendrive tray --drive ${driveSlug} --at ${unixPath} --open`;
  const trayAutostartCmd =
    os === "windows"
      ? `opendrive.exe tray install-autostart --drive ${driveSlug} --at ${driveLetter}`
      : `opendrive tray install-autostart --drive ${driveSlug} --at ${unixPath}`;

  // Suppress unused state warning from earlier showLogin toggle
  void showLogin;
  void setShowLogin;

  return (
    <div className="page-container">
      <div className="page-header">
        <div>
          <h1>
            {os === "mac"
              ? "Open your drive in Mac Finder"
              : os === "windows"
                ? "Open your drive in Windows File Explorer"
                : "Mount your drive on Linux"}
          </h1>
          <p className="page-subtitle">
            {os === "mac" &&
              "Use your cloud drive just like a normal Mac folder — and pin it to Finder's left sidebar in 30 seconds. No macFUSE needed."}
            {os === "windows" &&
              `Map your cloud drive to ${driveLetter}\\ on Windows 10 or 11 (Home & Pro) and pin it to File Explorer's left Quick access bar — no drivers to install.`}
            {os === "linux" &&
              "Mount your cloud drive as a normal folder on Linux using built-in NFSv3 and bookmark it in Files or Dolphin."}
          </p>
        </div>
      </div>

      {/* OS Selector Cards */}
      <div className="os-tabs-row">
        <button
          type="button"
          className={`os-tab-card ${os === "mac" ? "active" : ""}`}
          onClick={() => setOs("mac")}
        >
          <LogoFinder size={20} />
          <div>
            <strong>macOS</strong>
            <span>Finder Favorites</span>
          </div>
        </button>
        <button
          type="button"
          className={`os-tab-card ${os === "windows" ? "active" : ""}`}
          onClick={() => setOs("windows")}
        >
          <LogoWindows size={18} />
          <div>
            <strong>Windows</strong>
            <span>Explorer Quick access</span>
          </div>
        </button>
        <button
          type="button"
          className={`os-tab-card ${os === "linux" ? "active" : ""}`}
          onClick={() => setOs("linux")}
        >
          <LogoLinux size={19} />
          <div>
            <strong>Linux</strong>
            <span>NFSv3 mount</span>
          </div>
        </button>
      </div>

      {/* Hero Visual + Picker */}
      <div className="finder-hero-card">
        {os === "windows" ? (
          /* Authentic Windows 11 File Explorer Quick Access Mockup */
          <div className="finder-mockup win-mockup" aria-label="Windows File Explorer Quick access preview">
            <div className="win-titlebar">
              <div className="win-tab">
                <IconHardDrive size={13} className="win-accent-icon" />
                <span>This PC</span>
              </div>
              <div className="win-controls">
                <span>─</span>
                <span>□</span>
                <span>✕</span>
              </div>
            </div>
            <div className="finder-body">
              <div className="finder-sidebar">
                <div className="finder-section-label">Quick access</div>
                <div className="finder-nav-row">
                  <IconDesktop size={13} className="win-accent-icon" /> Desktop
                </div>
                <div className="finder-nav-row">
                  <IconDownload size={13} className="win-accent-icon" /> Downloads
                </div>
                <div className="finder-nav-row">
                  <IconFile size={13} className="win-accent-icon" /> Documents
                </div>
                <div className="finder-nav-row finder-nav-pinned">
                  <IconHardDrive size={14} className="win-accent-icon" />
                  <span className="truncate">{driveName} ({driveLetter})</span>
                  <span className="finder-pinned-badge">Pinned!</span>
                </div>
              </div>
              <div className="finder-canvas">
                <div className="win-drive-tile">
                  <IconHardDrive size={30} className="win-accent-icon" />
                  <div className="win-drive-meta">
                    <strong>{driveName} ({driveLetter})</strong>
                    <div className="win-drive-bar"><span /></div>
                    <span className="muted" style={{ fontSize: "11px" }}>OpenDrive Cloud · Ready</span>
                  </div>
                </div>
                <div className="win-context-chip">
                  Right-click <strong>{driveName} ({driveLetter})</strong> → <strong>Pin to Quick access</strong>
                </div>
              </div>
            </div>
          </div>
        ) : (
          /* macOS Finder / Linux Files Mockup */
          <div className="finder-mockup" aria-label="Mac Finder sidebar preview">
            <div className="finder-titlebar">
              <div className="finder-dots">
                <span className="dot-red" />
                <span className="dot-yellow" />
                <span className="dot-green" />
              </div>
              <div className="finder-title-text">OpenDrive</div>
              <div className="finder-title-spacer" />
            </div>
            <div className="finder-body">
              <div className="finder-sidebar">
                <div className="finder-section-label">
                  {os === "linux" ? "Bookmarks" : "Favorites"}
                </div>
                <div className="finder-nav-row">
                  <IconClock size={13} className="finder-blue-icon" /> Recents
                </div>
                <div className="finder-nav-row">
                  <IconDesktop size={13} className="finder-blue-icon" /> Desktop
                </div>
                <div className="finder-nav-row">
                  <IconFile size={13} className="finder-blue-icon" /> Documents
                </div>
                <div className="finder-nav-row">
                  <IconDownload size={13} className="finder-blue-icon" /> Downloads
                </div>
                <div className="finder-nav-row finder-nav-pinned">
                  <IconFolderSolid size={15} className="finder-blue-folder" />
                  <span className="truncate">{driveName}</span>
                  <span className="finder-pinned-badge">Pinned!</span>
                </div>
              </div>
              <div className="finder-canvas">
                <div className="finder-selected-folder">
                  <div className="finder-big-folder">
                    <IconFolderSolid size={42} className="finder-blue-folder" />
                  </div>
                  <div className="finder-selected-label">{driveName}</div>
                </div>
                <div className="finder-callout">
                  <div className="finder-shortcut-row">
                    {os === "linux" ? (
                      <>
                        <kbd>Ctrl</kbd> + <kbd>D</kbd>
                      </>
                    ) : (
                      <>
                        <kbd>⌃</kbd> + <kbd>⌘</kbd> + <kbd>T</kbd>
                      </>
                    )}
                  </div>
                  <span>
                    {os === "linux"
                      ? "Open folder in Files, then press Ctrl+D to bookmark"
                      : "Click folder once, then press this shortcut (or drag it to Favorites)"}
                  </span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Right-side Drive & Options Picker */}
        <div className="finder-hero-options">
          <div className="finder-badge">
            {os === "windows" ? (
              <>
                <LogoWindows size={14} />
                <span>Windows 10 &amp; 11 (Home &amp; Pro)</span>
              </>
            ) : os === "linux" ? (
              <>
                <LogoLinux size={15} />
                <span>Linux NFSv3 loopback</span>
              </>
            ) : (
              <>
                <LogoFinder size={16} />
                <span>macOS · Zero plugins needed</span>
              </>
            )}
          </div>
          <h3>Pick what to connect</h3>

          <label className="field">
            <span>Choose a drive</span>
            <select value={driveSlug} onChange={(e) => setSelectedSlug(e.target.value)}>
              {drives.map((d) => (
                <option key={d.id} value={d.slug}>
                  {d.name}
                </option>
              ))}
            </select>
          </label>

          {os === "windows" && (
            <div className="field">
              <span>Drive letter</span>
              <div className="chip-group">
                {["O:", "Z:", "M:", "X:"].map((letter) => (
                  <button
                    key={letter}
                    type="button"
                    className={`chip ${driveLetter === letter ? "active" : ""}`}
                    onClick={() => setDriveLetter(letter)}
                  >
                    {letter}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="field">
            <span>Access mode</span>
            <div className="segmented">
              <button
                type="button"
                className={!readOnly ? "active" : ""}
                onClick={() => setReadOnly(false)}
              >
                Read &amp; edit
              </button>
              <button
                type="button"
                className={readOnly ? "active" : ""}
                onClick={() => setReadOnly(true)}
              >
                View only
              </button>
            </div>
          </div>

          <div className="info-note">
            <IconShield size={16} />
            <span>
              Files only download when you open them, so big folders will not fill up your{" "}
              {os === "windows" ? "PC" : os === "linux" ? "machine" : "Mac"}.
            </span>
          </div>
        </div>
      </div>

      {/* 3 Simple Steps per OS */}
      <div className="steps-grid">
        {/* STEP 1 */}
        <div className="step-card">
          <div className="step-number">1</div>
          <div className="step-content">
            <div className="step-head">
              <h3>
                {os === "windows" ? `Install helper & connect ${driveLetter}\\` : "Install helper & open in Finder"}
              </h3>
            </div>
            <p className="muted">
              {os === "windows" &&
                `Open PowerShell, install the small OpenDrive helper once, then paste the connect line below to mount ${driveLetter}\\ in File Explorer.`}
              {os === "mac" &&
                "Open the Terminal app on your Mac (press ⌘ + Space and type Terminal). Install the OpenDrive helper once, then paste the connect line — it signs you in and opens Finder automatically."}
              {os === "linux" &&
                "Install the OpenDrive helper once (requires nfs-common / nfs-utils), then paste the connect line below."}
            </p>

            <div className="sub-command-box">
              <div className="command-label">Install or update the OpenDrive helper with Go 1.22 or later</div>
              <div className="command-bar">
                <code>{installCmd}</code>
                <CopyButton text={installCmd} />
              </div>
              <p className="helper-text" style={{ marginTop: "0.35rem" }}>
                {os !== "windows" && "This puts Go’s binary directory first for this terminal session. "}
                Run the connect command in the same terminal and keep it open while using the drive.
              </p>
            </div>

            <div className="command-label" style={{ marginTop: "0.4rem" }}>Connect &amp; open your drive (all-in-one):</div>
            <div className="command-bar">
              <code>
                {os === "windows" ? winCombinedCmd : os === "linux" ? linuxCombinedCmd : macCombinedCmd}
              </code>
              <CopyButton
                text={os === "windows" ? winCombinedCmd : os === "linux" ? linuxCombinedCmd : macCombinedCmd}
                variant="primary"
              />
            </div>
          </div>
        </div>

        {/* STEP 2 */}
        <div className="step-card">
          <div className="step-number">2</div>
          <div className="step-content">
            <h3>
              {os === "windows"
                ? "Pin it to File Explorer's left sidebar"
                : os === "linux"
                  ? "Bookmark it in your file manager"
                  : "Pin it to Finder's left sidebar"}
            </h3>
            <p className="muted">
              {os === "windows" &&
                `Put ${driveName} (${driveLetter}) right under Quick access on the left side of File Explorer so you can reach it in one click.`}
              {os === "mac" &&
                `Pick whichever way feels easiest — both put ${driveName} right under Favorites so you can open it with one click anytime.`}
              {os === "linux" &&
                `Add ${driveName} to the left sidebar of GNOME Files (Nautilus) or KDE Dolphin.`}
            </p>

            {os === "windows" ? (
              <div className="two-ways">
                <div className="way-box">
                  <div className="way-tag">Fastest way</div>
                  <h4>One-line PowerShell pin</h4>
                  <p className="muted" style={{ fontSize: "13px" }}>
                    Paste this in PowerShell while {driveLetter}\ is mounted — it pins {driveLetter}\ straight into Quick access:
                  </p>
                  <div className="command-bar">
                    <code>{winPinCmd}</code>
                    <CopyButton text={winPinCmd} />
                  </div>
                </div>
                <div className="way-box">
                  <div className="way-tag way-tag-soft">Click &amp; pin</div>
                  <h4>Right-click in File Explorer</h4>
                  <ol className="plain-list">
                    <li>Open <strong>File Explorer</strong> and click <strong>This PC</strong> on the left.</li>
                    <li>Right-click <strong>{driveName} ({driveLetter})</strong>.</li>
                    <li>Click <strong>Pin to Quick access</strong> (on Windows 11, click <em>Show more options</em> if hidden).</li>
                  </ol>
                </div>
              </div>
            ) : os === "linux" ? (
              <div className="two-ways">
                <div className="way-box">
                  <div className="way-tag">GNOME Files</div>
                  <h4>Press Ctrl + D</h4>
                  <ol className="plain-list">
                    <li>Open <code>{unixPath}</code> in Files.</li>
                    <li>Press <kbd>Ctrl</kbd> + <kbd>D</kbd> to pin it to the left sidebar.</li>
                  </ol>
                </div>
                <div className="way-box">
                  <div className="way-tag way-tag-soft">KDE Dolphin</div>
                  <h4>Add to Places</h4>
                  <ol className="plain-list">
                    <li>Right-click the <strong>{driveName}</strong> folder.</li>
                    <li>Choose <strong>Add to Places</strong>.</li>
                  </ol>
                </div>
              </div>
            ) : (
              <div className="two-ways">
                <div className="way-box">
                  <div className="way-tag">Fastest way</div>
                  <h4>Use the keyboard shortcut</h4>
                  <ol className="plain-list">
                    <li>In the Finder window that just opened, make sure <strong>{driveName}</strong> is clicked once.</li>
                    <li>
                      Press <kbd>⌃ Control</kbd> + <kbd>⌘ Command</kbd> + <kbd>T</kbd>.
                    </li>
                    <li>Or use the top Mac menu bar: <strong>File → Add to Sidebar</strong>.</li>
                  </ol>
                </div>
                <div className="way-box">
                  <div className="way-tag way-tag-soft">Drag &amp; drop</div>
                  <h4>Drag it to Favorites</h4>
                  <ol className="plain-list">
                    <li>Look at the left sidebar of Finder under <strong>Favorites</strong>.</li>
                    <li>Grab the <strong>{driveName}</strong> folder and drag it over to the left list.</li>
                    <li>When you see the blue line appear, let go!</li>
                  </ol>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* STEP 3 */}
        <div className="step-card">
          <div className="step-number">3</div>
          <div className="step-content">
            <h3>Work normally — disconnect anytime</h3>
            <p className="muted">
              Open files in VS Code, Word, Excel, or any desktop app. Changes save automatically and combine safely when AI tools edit at the same time.
            </p>
            <div className="checklist-row">
              <span className="check-chip">
                <IconCheck size={13} />{" "}
                {os === "windows" ? "No WinFsp or drivers needed" : "No macFUSE required"}
              </span>
              <span className="check-chip"><IconCheck size={13} /> Streams files on demand</span>
              <span className="check-chip"><IconCheck size={13} /> Keeps old versions safe</span>
            </div>
            {os === "windows" && (
              <p className="helper-text">
                <strong>Large file tip on Windows:</strong> Windows&apos;s built-in WebDAV client caps single-file reads at 50 MB by default. For multi-GB videos or datasets on Windows, use the Web Console uploader or <code>opendrive.exe file write --from</code> (streams up to 5 TiB).
              </p>
            )}
            <div className="command-label" style={{ marginTop: "0.35rem" }}>When you want to disconnect:</div>
            <div className="command-bar">
              <code>
                {os === "windows" ? winUnmountCmd : os === "linux" ? linuxUnmountCmd : macUnmountCmd}
              </code>
              <CopyButton
                text={os === "windows" ? winUnmountCmd : os === "linux" ? linuxUnmountCmd : macUnmountCmd}
              />
            </div>
          </div>
        </div>

        {/* STEP 4: Menu-Bar / System-Tray Companion + Offline Queue */}
        <div className="step-card">
          <div className="step-number">4</div>
          <div className="step-content">
            <h3>Auto-mount on login &amp; offline sync companion</h3>
            <p className="muted">
              Run the lightweight menu-bar / tray companion for a 1-click status popover, automatic drive mounting when you log in, and a local offline write queue that 3-way merges automatically when Wi-Fi returns.
            </p>
            <div className="sub-command-box">
              <div className="command-label">Start companion popover (http://127.0.0.1:47890):</div>
              <div className="command-bar">
                <code>{trayCmd}</code>
                <CopyButton text={trayCmd} />
              </div>
              <div className="command-label" style={{ marginTop: "0.5rem" }}>Enable automatic mount when your computer starts:</div>
              <div className="command-bar">
                <code>{trayAutostartCmd}</code>
                <CopyButton text={trayAutostartCmd} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
