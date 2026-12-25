import { useCallback, useEffect, useState } from "react";
import { browserSupportsWebAuthn } from "@simplewebauthn/browser";
import { ApiError, type OpenDriveApi } from "../api";
import { IconKey, IconTrash } from "../icons";

export function canUsePasskeys() {
  return window.isSecureContext && browserSupportsWebAuthn();
}

export function passkeyError(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Allow cookies for this site and try again, or use your recovery card.";
    return error.message;
  }
  if (error instanceof Error && error.name === "InvalidStateError") return "This device already has a passkey. Try a different device.";
  if (error instanceof Error && ["AbortError", "NotAllowedError"].includes(error.name)) {
    return "Passkey request canceled or timed out. Try again or use your recovery card.";
  }
  return "Could not use that passkey. Check your connection and try another device or your recovery card.";
}

export function Passkeys({ api, downloadCard }: { api: OpenDriveApi; downloadCard?: () => void }) {
  const [list, setList] = useState<Awaited<ReturnType<OpenDriveApi["passkeys"]>>>();
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const load = useCallback(async () => {
    try { setList(await api.passkeys()); }
    catch { setError("Could not load your passkeys. Please try again."); }
  }, [api]);
  useEffect(() => { void load(); }, [load]);

  async function update(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action();
      setNotice(message);
      setLabel("");
      await load();
    } catch (err) { setError(passkeyError(err)); }
    finally { setBusy(false); }
  }

  return (
    <div className="settings-stack">
      <div>
        <h1>Passkeys</h1>
        <p className="page-subtitle">Sign in with Touch ID, your phone, or a security key like a YubiKey.</p>
      </div>
      {error && <div role="alert" className="alert alert-error">{error}</div>}
      {notice && <div role="status" className="alert alert-success">{notice}</div>}
      <section className="surface-card passkey-card">
        <h3>Your passkeys</h3>
        {list?.passkeys.map((key) => (
          <div className="passkey-row" key={key.id}>
            <div>
              <strong>{key.label}</strong> {key.id === list.current && <span className="pill-ok">In use</span>}
              <div className="muted">{key.last_used_at ? "Last used " : "Added "}
                {new Date(key.last_used_at ?? key.created_at).toLocaleDateString()}</div>
            </div>
            {!api.isPasskeySession && (
              <button type="button" className="btn btn-secondary btn-sm" disabled={busy} aria-label={"Remove " + key.label}
                onClick={() => {
                  if (window.confirm("Remove " + key.label + "? This signs out browsers using it. Your recovery card will still work.")) {
                    void update(() => api.removePasskey(key.id), "Passkey removed.");
                  }
                }}>
                <IconTrash size={14} /> Remove
              </button>
            )}
          </div>
        ))}
        {list?.passkeys.length === 0 && <p className="muted">You haven’t added a passkey yet.</p>}
        {api.isPasskeySession ? (
          <p>To add or remove a passkey, sign out and sign back in with your recovery card or workspace key.</p>
        ) : canUsePasskeys() ? (
          <form className="stack-form" onSubmit={(e) => {
            e.preventDefault();
            void update(() => api.addPasskey(label.trim() || "Passkey " + ((list?.passkeys.length ?? 0) + 1)),
              "Passkey added. Next time, choose Sign in with a passkey.");
          }}>
            <label className="field">
              <span>Passkey name (optional)</span>
              <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="My Mac or spare YubiKey" maxLength={64} />
            </label>
            <button type="submit" className="btn btn-primary" disabled={busy || !list}>
              <IconKey size={16} /> {busy ? "Please wait…" : "Add passkey"}
            </button>
            <p className="muted">For a YubiKey, choose Security key in the prompt. Use a FIDO2 key that can save passkeys. Your browser may ask for the key’s PIN.</p>
          </form>
        ) : <p>To add a passkey, open this site over HTTPS in a browser that supports passkeys.</p>}
      </section>
      <section className="surface-card passkey-card">
        <h3>Keep a backup</h3>
        <p>Save your recovery card in a password manager. Anyone with the card can open your files and add a passkey.</p>
        {downloadCard && <button type="button" className="btn btn-secondary" onClick={downloadCard}>Save recovery card (.txt)</button>}
        <p className="muted">Lost a device? Use your card to sign in here and remove its passkey. If your workspace key changes, save a new card and add your passkeys again.</p>
      </section>
    </div>
  );
}
