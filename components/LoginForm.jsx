"use client";

import { useState } from "react";
import Image from "next/image";

export default function LoginForm({ mode }) {
  const [actorName, setActorName] = useState("");
  const [password, setPassword] = useState("");
  const team = mode === "team";
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/access/login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actorName, password })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        setError(payload.error || "Login failed.");
        return;
      }
      window.location.href = "/";
    } catch {
      setError("Could not reach the app. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login-page">
      <form className="login-panel" onSubmit={submit}>
        <Image
          className="login-logo"
          src="/icon-192.png"
          alt="YouTube A/B Tests"
          width={72}
          height={72}
          priority
        />
        <p className="eyebrow">YouTube A/B Tests</p>
        <h1>Open the detector</h1>
        <label>
          {team ? "Team account" : "Your name or initials"}
          <input
            value={actorName}
            maxLength={80}
            autoComplete={team ? "username" : "name"}
            required
            onChange={(event) => setActorName(event.target.value)}
          />
        </label>
        {team || mode === "shared" ? (
          <label>
            {team ? "Personal access key" : "Shared password"}
            <input
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
            />
          </label>
        ) : null}
        {mode === "initials" ? <p className="form-error" role="status">Initials only. Names are not verified. Anyone with access can change team settings.</p> : null}
        {mode === "shared" ? <p className="muted">The shared password does not verify individual names.</p> : null}
        {mode === "invalid" ? <p className="form-error" role="alert">Team login is misconfigured. Contact an administrator.</p> : null}
        {error ? <p className="form-error">{error}</p> : null}
        <button className="primary-button" disabled={busy || mode === "invalid"}>
          {busy ? "Checking" : "Enter"}
        </button>
      </form>
    </main>
  );
}
