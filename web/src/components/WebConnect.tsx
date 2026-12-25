import { useEffect, useState } from "react";
import type { Drive, OpenDriveApi, SandboxTokenEntry } from "../api";
import { IconShield } from "../icons";
import { LogoClaude, LogoGrokBuild, LogoMcpGeneric, LogoOpenAI } from "./BrandLogos";
import { CopyButton } from "./CopyButton";

const clients = [
  {
    name: "ChatGPT", domain: "chatgpt.com", logo: LogoOpenAI, url: "https://chatgpt.com/",
    steps: "Open Plugins → + → Add custom MCP server. Choose OAuth and Create as a plugin. In the older layout, use Settings → Apps → Create.",
    hint: "Your plan or workspace admin may limit custom plugins. Select OpenDrive with @ in a new chat.",
  },
  {
    name: "Claude", domain: "claude.ai", logo: LogoClaude, url: "https://claude.ai/settings/connectors",
    steps: "In Connectors, choose Add → Custom → Web. Enter the URL, select OAuth and connect. Choose automatic registration if asked.",
    hint: "On a team, an owner may need to add the connector first. Turn on OpenDrive from the + menu in a chat.",
  },
  {
    name: "Grok", domain: "grok.com", logo: LogoGrokBuild, url: "https://grok.com/connectors",
    steps: "Choose New Connector → Custom. Enter the server URL, add OpenDrive and connect your account.",
    hint: "For Grok Business or Enterprise, ask your team admin to add the connector first.",
  },
  {
    name: "Other web app", domain: "Remote MCP", logo: LogoMcpGeneric, url: "",
    steps: "Look for Add connector or Add MCP server in the app. Choose Streamable HTTP and OAuth with automatic registration.",
    hint: "The app needs to support a custom remote MCP server and an HTTPS sign-in callback.",
  },
];

export const aiDurations = [
  { label: "1h", seconds: 3600 },
  { label: "4h", seconds: 14400 },
  { label: "12h", seconds: 43200 },
  { label: "No time limit", seconds: 0 },
];

type Access = { drive_id: string; folder_prefix: string; access: "read" | "read_write"; duration: number };
type Consent = { host: string; domain?: string; handle: string; scope: string[] };
export const draftKey = "opendrive_web_draft";

function clearDraft() {
  try { localStorage.removeItem(draftKey); } catch { /* Storage may be blocked. */ }
}

function defaults(id: string): Access {
  return { drive_id: id, folder_prefix: "", access: "read", duration: 14400 };
}

// A short-lived preference for the approval tab. It carries no credential and
// never grants access. The user still sees and approves the full selection.
function initialAccess(drives: Drive[], consent: Consent, canEdit: boolean): Access {
  // A lost or mismatched draft must never silently broaden access to the
  // first drive. Require a deliberate selection on the approval screen.
  const fallback = defaults("");
  try {
    const draft = JSON.parse(localStorage.getItem(draftKey) || "null");
    if (draft && draft.until <= Date.now()) clearDraft();
    if (draft?.until > Date.now() && draft.host === consent.host &&
        drives.some((drive) => drive.id === draft.drive_id) &&
        aiDurations.some((option) => option.seconds === draft.duration) &&
        typeof draft.folder_prefix === "string") {
      return { drive_id: draft.drive_id, folder_prefix: draft.folder_prefix, duration: draft.duration,
        access: canEdit && draft.access === "read_write" ? "read_write" : "read" };
    }
  } catch { /* Use the safe defaults if storage is unavailable. */ }
  return fallback;
}

function AccessForm({ drives, value, change, canEdit, renewable = true }: {
  drives: Drive[]; value: Access; change: (v: Access) => void; canEdit: boolean; renewable?: boolean;
}) {
  return (
    <>
      <div className="web-access-fields">
        <label className="field">
          <span>Drive</span>
          <select value={value.drive_id} onChange={(e) => change({ ...value, drive_id: e.target.value, folder_prefix: "" })}>
            {!value.drive_id && <option value="" disabled>Choose a drive</option>}
            {drives.map((d) => <option value={d.id} key={d.id}>{d.name}</option>)}
          </select>
        </label>
        <label className="field">
          <span>Limit to one folder (optional)</span>
          <input placeholder="Whole drive" value={value.folder_prefix}
            onChange={(e) => change({ ...value, folder_prefix: e.target.value })} />
        </label>
        <div className="pass-field">
          <label>Permission</label>
          <div className="pill-choice-row">
            {(["read", "read_write"] as const).map((role) =>
              <button key={role} type="button" className={`pill-choice ${value.access === role ? "active" : ""}`}
                aria-pressed={value.access === role} disabled={!canEdit && role === "read_write"}
                onClick={() => change({ ...value, access: role })}>{role === "read" ? "Read only" : "Read & edit"}</button>
            )}
          </div>
        </div>
        <div className="pass-field">
          <label>Access duration</label>
          <div className="pill-choice-row">
            {!renewable && <span>15 minutes · This app did not request renewal.</span>}
            {renewable && aiDurations.map(({ label, seconds }) =>
              <button key={seconds} type="button" className={`pill-choice ${value.duration === seconds ? "active" : ""}`}
                aria-pressed={value.duration === seconds}
                onClick={() => change({ ...value, duration: seconds })}>{label}</button>
            )}
          </div>
        </div>
      </div>
      <div className="info-note">
        <IconShield size={16} />
        <span>{value.duration === 0 ? "Access stays on until revoked, even after you sign out." : "Access expires automatically."}{" "}
          {value.access === "read_write" && "The app can change and delete files. "}
          Turn it off anytime in Settings → Security &amp; keys.</span>
      </div>
    </>
  );
}

export function WebConnect({ drives, activeDrive, canEdit, manage }: {
  drives: Drive[]; activeDrive?: Drive; canEdit: boolean; manage: () => void;
}) {
  const [client, select] = useState(clients[0]);
  const [access, change] = useState(() => defaults(activeDrive?.id || drives[0]?.id || ""));
  const server = window.location.origin + "/mcp/web";
  const remember = (choice: Access) => {
    try {
      localStorage.setItem(draftKey, JSON.stringify({ ...choice, host: client.domain, until: Date.now() + 600_000 }));
    } catch { /* Review the settings in the approval tab instead. */ }
  };
  return (
    <>
      <section className="connect-step-section">
        <div className="connect-step-label"><span className="step-num">1</span><strong>Pick a web app</strong></div>
        <div className="web-app-grid">
          {clients.map((c) =>
            <button type="button" key={c.name} aria-label={c.name} aria-pressed={client === c}
              className={`tool-card ${client === c ? "active" : ""}`}
              onClick={() => {
                if (c === client) return;
                clearDraft();
                select(c);
                change(defaults(access.drive_id));
              }}>
              <div className="tool-card-logo"><c.logo size={22} /></div>
              <div className="tool-card-text"><strong>{c.name}</strong><span>{c.domain}</span></div>
            </button>
          )}
        </div>
      </section>
      <section className="surface-card connect-safety-card">
        <div className="connect-step-head">
          <div className="connect-step-label"><span className="step-num">2</span><strong>Choose what to share</strong></div>
          <button type="button" className="btn-link" onClick={manage}>Manage access →</button>
        </div>
        <AccessForm value={access} change={(choice) => { change(choice); remember(choice); }} drives={drives} canEdit={canEdit} />
      </section>
      <section className="surface-card connect-install-card">
        <div className="connect-step-label"><span className="step-num">3</span>
          <strong>Connect {client.url ? client.name : "your web app"}</strong>
        </div>
        <div className="web-connector-url" onClickCapture={() => remember(access)}>
          <code>{server}</code><CopyButton text={server} label="Copy URL" />
          {client.url && <a href={client.url} target="_blank" rel="noopener noreferrer" className="btn btn-primary btn-sm">
            Open {client.name} ↗
          </a>}
        </div>
        {window.location.protocol !== "https:" && <div className="info-note">Web apps need a public HTTPS address to reach this drive.</div>}
        <ol className="web-connector-steps">
          <li>Name the connector <strong>OpenDrive</strong>. {client.steps}</li>
          <li>Sign in to OpenDrive if asked. Check the site, folder and time limit, then choose <strong>Allow access</strong>. Keep keys and recovery cards out of chat.</li>
          <li>{client.hint}</li>
        </ol>
        <div className="web-connector-url">
          <span>Ask your AI to try this</span>
          <CopyButton text="Use OpenDrive to list the files I shared with you." label="Copy prompt" />
        </div>
        <p className="muted">“Use OpenDrive to list the files I shared with you.”</p>
      </section>
    </>
  );
}

const data = document.querySelector<HTMLMetaElement>('meta[name="opendrive-consent"]');
export const webConsent: Consent | null = data ? JSON.parse(decodeURIComponent(data.content)) : null;

export function WebConsent({ api, workspace, drives, consent }: {
  api: OpenDriveApi; workspace: { name: string; role: string; token_type: string };
  drives: Drive[]; consent: Consent;
}) {
  const canEdit = workspace.role !== "read";
  const renewable = consent.scope.includes("offline_access");
  const [access, change] = useState(() => {
    const draft = initialAccess(drives, consent, canEdit);
    return renewable ? draft : { ...draft, duration: 900 };
  });
  const [existing, setExisting] = useState<SandboxTokenEntry[]>([]);
  useEffect(() => {
    if (workspace.token_type !== "api_key") return;
    let open = true;
    api.listSandboxTokens().then(({sandbox_tokens}) => {
      if (open) setExisting(sandbox_tokens.filter((t) => t.name === consent.host + " (web)" &&
        !t.revoked_at && (!t.expires_at || Date.parse(t.expires_at) > Date.now())));
    }).catch(() => { /* The independent-grant reminder always stays visible. */ });
    return () => { open = false; };
  }, [api, consent.host, workspace.token_type]);
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const folder = access.folder_prefix.trim();
  const valid = !folder || (!folder.split(/[\\/]/).includes("..") && !/^[\\/]*(\.|root)?[\\/]*$/.test(folder));
  async function decide(approve: boolean) {
    setBusy(true);
    try {
      const result = await api.decideWebAccess({ ...access, folder_prefix: folder, approve, handle: consent.handle });
      clearDraft();
      window.location.replace(result.redirect);
    } catch (err) {
      fail(err instanceof Error ? err.message : "Could not connect. Start again in your AI app.");
      setBusy(false);
    }
  }
  return (
    <main className="setup-shell web-consent">
      <section className="setup-card">
        <div className="setup-intro">
          <h1>Share files with {consent.host}?</h1>
          <p>Only allow access if you started this request and trust <strong>{consent.host}</strong>.
            {consent.domain && <> The app is from <strong>{consent.domain}</strong>.</>} You’re signed in to {workspace.name}.</p>
        </div>
        {!access.drive_id && <div className="info-note">Choose a drive and check the folder before allowing access.</div>}
        <AccessForm value={access} change={change} drives={drives} canEdit={canEdit} renewable={renewable} />
        <p className="muted">This site can read and keep copies of {folder ? <>files under <strong>{folder}/</strong></> : <strong>all allowed files on this drive</strong>}. {renewable && "The connection can renew while the pass is active."}</p>
        <div className="muted">
          Each approval creates a separate pass. Earlier passes keep their permissions until they expire or you turn them off.
          {existing.length > 0 && <details open>
            <summary>Active passes for {consent.host} ({existing.length})</summary>
            <ul>{existing.map((t) => <li key={t.id}>
              {drives.find((d) => d.id === t.drive_id)?.name} · {t.folder_prefix || "All folders"} ·{" "}
              {t.access === "read" ? "Read only" : "Read & edit"} · {t.expires_at ? "Expires " + new Date(t.expires_at).toLocaleString() : "No time limit"}
              {" · "}{t.created_by} · {new Date(t.created_at).toLocaleString()}
            </li>)}</ul>
          </details>}
        </div>
        {consent.scope.length > 0 && <details className="muted"><summary>Technical details</summary>
          <small>Requested OAuth scopes · {consent.scope.join(", ")}</small>
        </details>}
        {!valid && <div role="alert">Enter a folder name or leave the field blank.</div>}
        {workspace.token_type !== "api_key" && <div role="alert">A drive pass cannot grant access. Sign in with your passkey or workspace key.</div>}
        {error && <div role="alert" className="alert alert-error">{error}</div>}
        <div className="web-consent-actions">
          <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => decide(false)}>Deny</button>
          <button type="button" className="btn btn-primary" disabled={busy || !!error || !valid || !drives.some((d) => d.id === access.drive_id) || workspace.token_type !== "api_key"} onClick={() => decide(true)}>Allow access</button>
        </div>
      </section>
    </main>
  );
}
