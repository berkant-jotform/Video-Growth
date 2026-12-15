"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { LockKeyhole, UnlockKeyhole } from "lucide-react";
import AppShell from "./AppShell.jsx";

const endpoint = "/api/access/admin";
const locked = { unlocked: false, configured: false, teamAdmin: false, expiresAt: null };

export function useSensitiveAdmin() {
  const [status, setStatus] = useState({ ...locked, loading: true });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = useRef(null);
  const check = useCallback(async (method = "GET", key) => {
    if (method === "GET" && pending.current) return;
    const id = Symbol();
    pending.current = id;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint, {
        method, cache: "no-store", signal: AbortSignal.timeout(15000),
        ...(method === "POST" ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key }) } : {})
      });
      const data = await response.json();
      if (pending.current !== id) return;
      if (!response.ok || !data.ok) throw new Error(data.error || "Could not verify access.");
      setStatus(method === "DELETE" ? { ...locked, configured: true } : data);
    } catch (err) {
      if (pending.current !== id) return;
      setStatus(prev => ({ ...locked, configured: prev.configured }));
      setError(err.name === "Error" ? err.message : "Could not verify access. Try again.");
    } finally {
      if (pending.current === id) {
        pending.current = null;
        setBusy(false);
      }
    }
  }, []);

  useEffect(() => {
    const refresh = () => check();
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("pageshow", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      window.removeEventListener("pageshow", refresh);
    };
  }, [check]);

  useEffect(() => {
    if (!status.unlocked) return;
    const interval = setInterval(() => { if (!document.hidden) check(); }, 60000);
    return () => clearInterval(interval);
  }, [check, status.unlocked]);

  useEffect(() => {
    if (!status.expiresAt) return;
    const timer = setTimeout(() => {
      setStatus({ ...locked, configured: true });
    }, Math.max(0, Date.parse(status.expiresAt) - Date.now()));
    return () => clearTimeout(timer);
  }, [status.expiresAt]);

  return { loading: false, ...status, error, busy, refresh: () => check(),
    unlock: key => check("POST", key), lock: () => check("DELETE") };
}

export function AccessForm({ access }) {
  const { loading, busy, error, configured, unlocked, teamAdmin } = access;
  if (loading) return <p role="status">Checking administrator access...</p>;
  if (unlocked) return teamAdmin ? <p role="status">Verified team administrator</p> : (
    <button className="secondary-button" type="button" disabled={busy} onClick={access.lock}>
      <LockKeyhole size={16} />Lock settings
    </button>
  );
  return (
    <section className="settings-panel full-width" style={{ maxWidth: 560, overflowWrap: "anywhere" }}>
      <h2>Administrator access required</h2>
      {error && <p className="form-error" role="alert">{error}</p>}
      {configured ? (
        <form className="settings-guide" onSubmit={event => {
          event.preventDefault();
          const field = event.currentTarget.elements.namedItem("adminKey");
          const key = field.value.trim();
          field.value = "";
          access.unlock(key);
        }}>
          <label className="setting-field">Administrator key
            <input name="adminKey" required type="password" autoComplete="off" spellCheck={false}
              disabled={busy} maxLength={128} />
          </label>
          <button type="submit" className="primary-button" disabled={busy}>
            <UnlockKeyhole size={16} />Unlock for 15 minutes
          </button>
        </form>
      ) : error ? (
        <button type="button" className="secondary-button" onClick={access.refresh}>Retry</button>
      ) : (
        <p className="muted">Sign in as a verified team administrator, or ask the owner to configure
          {" "}<code>APP_ADMIN_KEY_HASH</code> and <code>DATABASE_URL</code> on the server.
          The owner can also provision access from the project terminal. See TEAM_ACCESS.md.</p>
      )}
    </section>
  );
}

export default function AdminUnlock({ onUnlocked, onLocked }) {
  const access = useSensitiveAdmin();
  const callbacks = useRef({});
  callbacks.current = { onUnlocked, onLocked };
  useEffect(() => {
    if (access.loading) return;
    if (access.unlocked) callbacks.current.onUnlocked?.();
    else callbacks.current.onLocked?.();
  }, [access.loading, access.unlocked]);
  return <AccessForm access={access} />;
}

export function AdminPage({ session, active, children }) {
  const access = useSensitiveAdmin();
  if (access.unlocked) return children;
  return (
    <AppShell session={session} active={active}>
      <main className="workspace settings-workspace">
        <AccessForm access={access} />
      </main>
    </AppShell>
  );
}
