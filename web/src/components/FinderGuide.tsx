import React, { useState } from "react";
import type { Drive, OpenDriveApi } from "../api";
import { BrandLogo, IconCheck, IconDownload, IconHardDrive } from "../icons";
import { LogoFinder, LogoLinux, LogoWindows } from "./BrandLogos";
import { CopyButton } from "./CopyButton";
import { macDownload, type useFinder } from "./useFinder";

interface FinderGuideProps {
  drives: Drive[];
  activeDrive?: Drive;
  api: OpenDriveApi;
  finder: ReturnType<typeof useFinder>;
  viewOnly: boolean;
}

const platforms = {
  mac: { name: "macOS", icon: LogoFinder },
  windows: { name: "Windows", icon: LogoWindows },
  linux: { name: "Linux", icon: LogoLinux },
};

type OS = keyof typeof platforms;
function platform(): OS {
  if (/Windows/i.test(navigator.userAgent)) return "windows";
  if (/Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent)) return "linux";
  return "mac";
}

export function FinderGuide({ drives, activeDrive, api, finder, viewOnly }: FinderGuideProps) {
  const [os, setOS] = useState<OS>(platform);
  const [selected, setSelected] = useState(activeDrive?.id);
  const [remember, setRemember] = useState(false);
  const [readOnly, setReadOnly] = useState(viewOnly);
  const drive = drives.find((d) => d.id === selected) || activeDrive || drives[0];
  const read = viewOnly || readOnly;
  const launch = finder.launch?.drive === drive?.id && finder.launch?.readOnly === read ? finder.launch : undefined;
  const waiting = launch?.stage === "waiting" || launch?.stage === "opening";

  return (
    <div className="page-container mount-page">
      <div className="page-header">
        <div>
          <h1>Mount drive</h1>
          <p className="page-subtitle">
            {os === "mac"
              ? "Open your drive in Finder and access it from Locations in the sidebar."
              : os === "windows" ? "Map your drive in File Explorer." : "Mount your drive using NFS."}
          </p>
        </div>
        <div className="segmented" role="group" aria-label="Operating system">
          {(Object.keys(platforms) as OS[]).map((id) => {
            const { icon: Icon, name } = platforms[id];
            return (
              <button type="button" key={id} aria-label={name} aria-pressed={os === id}
                className={os === id ? "active" : ""} onClick={() => { finder.reset(); setOS(id); }}>
                <Icon size={16} />{name}
              </button>
            );
          })}
        </div>
      </div>
      <section className="surface-card mount-card">
        <div className="mount-fields">
          <label className="field">
            <span>Drive</span>
            <select value={drive?.id ?? ""} disabled={!drives.length}
              onChange={(event) => { finder.reset(); setRemember(false); setSelected(event.target.value); }}>
              {!drives.length && <option value="">No drives available</option>}
              {drives.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
            </select>
          </label>
          <div className="field">
            <span>Access</span>
            <div className="segmented" role="group" aria-label="Drive access">
              {[false, true].map((mode) => (
                <button type="button" key={String(mode)} disabled={!mode && viewOnly}
                  className={read === mode ? "active" : ""} aria-pressed={read === mode}
                  onClick={() => { finder.reset(); setRemember(false); setReadOnly(mode); }}>
                  {mode ? "View only" : "Read & edit"}
                </button>
              ))}
            </div>
          </div>
        </div>
        {os === "mac" ? (
          <>
            <label className="mount-remember">
              <input type="checkbox" checked={remember} disabled={waiting}
                onChange={event => { finder.reset(); setRemember(event.target.checked); }} />
              <strong>Reconnect at login on this Mac</strong>
            </label>
            <p className="muted">{remember
              ? "On a private Mac, OpenDrive can save access to this drive in Keychain. Access lasts until you forget the drive or revoke the pass. Requires Mac app 1.2 or later."
              : "This connection ends when you eject the drive or after 12 hours. Leave this off on a shared Mac."}</p>
            <div className="mount-action">
              <div className="mount-drive">
                <IconHardDrive size={24} />
                <div>
                  <strong className="truncate">{drive?.name || "Select a drive"}</strong>
                  <span>Finder · Locations</span>
                </div>
              </div>
              <button type="button" className="btn btn-primary btn-md" disabled={!drive || waiting}
                onClick={() => void finder.open(drive.id, read, remember)}>
                <LogoFinder size={19} />
                {waiting ? "Opening…" : "Open in Finder"}
              </button>
            </div>
            {launch && (
              <p className={`mount-result ${launch.stage}`} role={launch.stage === "error" ? "alert" : "status"}>
                {launch.stage === "done" && <IconCheck size={16} />}{launch.message}
              </p>
            )}
            <p className="muted">Use the drive icon in your Mac’s menu bar to open the web app, reconnect a saved drive, or check for updates.</p>
          </>
        ) : drive && <ManualMount os={os} drive={drive} readOnly={read} api={api} />}
      </section>
      {os === "mac" && (
        <div className="mount-download">
          <BrandLogo size={38} />
          <div>
            <strong>OpenDrive for Mac</strong>
            <p>Install once on macOS 13 or later. If you have version 1.0, replace it once to enable automatic updates. Manage updates from the drive icon in the menu bar.</p>
          </div>
          <a className="btn btn-secondary btn-md" href={macDownload} rel="noreferrer">
            <IconDownload size={16} />Download for Mac
          </a>
        </div>
      )}
    </div>
  );
}

// Keep the platform-specific CLI workflow available on Windows and Linux.
function ManualMount({ os, drive, readOnly, api }: {
  os: "windows" | "linux"; drive: Drive; readOnly: boolean; api: OpenDriveApi;
}) {
  const [letter, setLetter] = useState("O:");
  const windows = os === "windows";
  const exe = windows ? "opendrive.exe" : "opendrive";
  const path = windows ? letter : "~/OpenDrive/" + drive.slug;
  const install = "go install github.com/mrdulasolutions/OpenDrive/cli/cmd/opendrive@latest" +
    (windows ? "" : ' && gobin="$(go env GOBIN)" && export PATH="${gobin:-$(go env GOPATH)/bin}:$PATH"');
  const join = windows ? " ; " : " && ";
  const login = `${exe} auth login --url "${location.origin}" --key `;
  const mount = `${exe} mount ${drive.slug} --at ${path}${readOnly ? " --read-only" : ""}${windows ? " --open" : ""}`;
  const tray = `--drive ${drive.slug} --at ${path}`;
  const command = (title: string, text: string, display = text) => (
    <div className="sub-command-box">
      <div className="command-label">{title}</div>
      <div className="command-bar"><code>{display}</code><CopyButton text={text} /></div>
    </div>
  );
  return (
    <>
      {windows && <label className="field"><span>Drive letter</span>
        <select value={letter} onChange={(e) => setLetter(e.target.value)}>
          {["O:", "Z:", "M:", "X:"].map((l) => <option key={l}>{l}</option>)}
        </select>
      </label>}
      {command("Install with Go 1.22 or later", install)}
      <p className="muted">
        {windows ? "Use PowerShell." : "Install nfs-common or nfs-utils first."} Keep the terminal open while connected.
        {api.isPasskeySession ? " Replace <workspace-key> with the key on your recovery card." : " The copied command includes your private key."}
      </p>
      {command("Connect drive", login + JSON.stringify(api.isPasskeySession ? "<workspace-key>" : api.token) + join + mount,
        login + (api.isPasskeySession ? '"<workspace-key>"' : '"••••••••"') + join + mount)}
      {command("Disconnect", `${exe} unmount ${path}`)}
      <details>
        <summary>Bookmarks and background sync</summary>
        <p>{windows ? "Right-click the drive in Explorer and choose Pin to Quick access." : "Open the folder in Files and press Ctrl+D."}</p>
        {command("Start the companion", `${exe} tray ${tray} --open`)}
        {command("Start the companion at login", `${exe} tray install-autostart ${tray}`)}
      </details>
    </>
  );
}
