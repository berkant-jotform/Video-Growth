"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { BarChart3, BellRing, BellOff, Bell, ChevronDown, History, ListChecks, LogOut, Moon, Puzzle, Settings, SlidersHorizontal, Sun, Upload, Youtube } from "lucide-react";
import { forgetInbox } from "@/lib/saved-inbox.mjs";

const THEME_STORAGE_KEY = "youtube-ab-tests-theme";
const REMINDED_KEY = "youtube-ab-tests-reminded";

export default function AppShell({ session, active, children }) {
  const [theme, setTheme] = useState("dark");
  const primaryNav = [
    { href: "/", label: "Detector", key: "detector", icon: Youtube },
    { href: "/review", label: "Review", key: "review", icon: ListChecks },
    { href: "/history", label: "History", key: "history", icon: History },
    { href: "/insights", label: "Insights", key: "insights", icon: BarChart3 }
  ];
  const manageNav = [
    { href: "/uploads", label: "Uploads", key: "uploads", icon: Upload },
    { href: "/extension", label: "Extension", key: "extension", icon: Puzzle },
    { href: "/notifications", label: "Notifications", key: "notifications", icon: Bell },
    { href: "/settings", label: "Settings", key: "settings", icon: Settings }
  ];
  const ThemeIcon = theme === "dark" ? Sun : Moon;
  const [permission, setPermission] = useState("default");
  const [feedback, setFeedback] = useState("");
  const [leaving, setLeaving] = useState(false);
  const [notLive, setNotLive] = useState(0);
  const current = manageNav.find(item => item.key === active);
  const AlertIcon = permission === "granted" ? BellRing : permission === "default" ? Bell : BellOff;
  const alertTitle = permission === "granted" ? "Notification settings" :
    permission === "default" ? "Enable browser notifications" : "Browser notifications blocked";

  useEffect(() => {
    function dismiss(e) {
      const menu = document.querySelector(".manage-nav[open]");
      if (!menu) return;
      if (e.type === "keydown" && e.key !== "Escape") return;
      if (e.type === "keydown" || !menu.contains(e.target)) {
        menu.open = false;
        if (e.type === "keydown") menu.querySelector("summary")?.focus();
      }
    }
    function syncPermission() {
      setPermission(window.Notification?.permission || "unsupported");
    }
    syncPermission();
    setTheme(document.documentElement.dataset.theme || "dark");
    window.addEventListener("focus", syncPermission);
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      window.removeEventListener("focus", syncPermission);
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/not-live", { cache: "no-store", signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(payload => {
        if (!payload?.actionIds) return;
        setNotLive(payload.actionIds.length);
        remindNotLive(payload.actionIds);
      }).catch(() => {});
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (!feedback) return;
    const timer = setTimeout(() => setFeedback(""), 5000);
    return () => clearTimeout(timer);
  }, [feedback]);
  function toggleTheme() {
    const next = theme === "dark" ? "light" : "dark";
    try { window.localStorage.setItem(THEME_STORAGE_KEY, next); } catch {}
    document.documentElement.dataset.theme = next;
    setTheme(next);
  }
  async function notifications() {
    if (permission === "granted") {
      window.location.assign("/notifications");
      return;
    }
    try {
      if (!window.Notification) return setFeedback("Browser notifications are unavailable.");
      const state = permission === "denied" ? permission : await Notification.requestPermission();
      setPermission(state);
      setFeedback(state === "denied" ? "Notifications blocked. Allow them in the browser site settings." :
        state === "granted" ? "Browser permission granted. Check your profile in Notifications." : "Notifications remain off.");
    } catch { setFeedback("Could not enable browser notifications."); }
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand-lockup">
          <Image
            className="brand-logo"
            src="/icon-192.png"
            alt=""
            width={58}
            height={58}
            priority
          />
          <div>
            <p className="eyebrow">YouTube A/B Tests</p>
            <h1>Test Finish Detector <span className="release-number">2.0</span></h1>
          </div>
        </div>
        <nav className="nav-tabs primary-nav-tabs">
          {primaryNav.map((item) => {
            const Icon = item.icon;
            const count = item.key === "history" ? notLive : 0;
            return (
              <Link
                className={active === item.key ? "nav-tab active" : "nav-tab"}
                href={count ? "/history?live=no" : item.href}
                aria-current={active === item.key ? "page" : undefined}
                aria-label={count ? `${item.label}, ${count} not live` : undefined}
                key={item.key}
              >
                <Icon size={16} />
                {item.label}
                {count ? <span className="nav-count" title={`${count} chosen, not live on YouTube`}>{count}</span> : null}
              </Link>
            );
          })}
          <details className={`manage-nav ${manageNav.some((item) => item.key === active) ? "active" : ""}`}>
            <summary className="nav-tab">
              <SlidersHorizontal size={16} />
              {current?.label || "Manage"}
              <ChevronDown size={14} />
            </summary>
            <div className="manage-nav-menu">
              {manageNav.map((item) => {
                const Icon = item.icon;
                return (
                  <Link className={active === item.key ? "manage-nav-item active" : "manage-nav-item"} href={item.href} key={item.key}>
                    <Icon size={16} />
                    <span><strong>{item.label}</strong><small>{manageDescription(item.key)}</small></span>
                  </Link>
                );
              })}
            </div>
          </details>
        </nav>
        <div className="topbar-actions">
          <button
            className="icon-button"
            title={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} mode`}
            onClick={toggleTheme}
          >
            <ThemeIcon size={18} />
          </button>
          <button
            className="icon-button"
            title={alertTitle}
            aria-label={alertTitle}
            onClick={notifications}
          >
            <AlertIcon size={18} />
          </button>
          <button
            className="icon-button"
            title="Switch reviewer"
            aria-label="Switch reviewer" disabled={leaving}
            onClick={async () => {
              setLeaving(true);
              try {
                const response = await fetch("/api/access/logout", { method: "POST", signal: AbortSignal.timeout(10000) });
                if (!response.ok) throw new Error();
                await forgetInbox();
                window.location.replace("/login");
              } catch {
                setLeaving(false);
                setFeedback("Sign out failed. You are still signed in.");
              }
            }}
          >
            <LogOut size={18} />
          </button>
          <span className="user-chip">{session?.actorName || "Reviewer"}</span>
        </div>
      </header>
      {feedback && <div className="shell-feedback" role="status">{feedback}</div>}
      {children}
    </div>
  );
}

function manageDescription(key) {
  if (key === "uploads") return "Thumbnail workbooks";
  if (key === "extension") return "Studio detection";
  if (key === "notifications") return "Team alerts";
  return "Data sources and admin";
}

// One alert per decision and browser. The menu count keeps showing until the title is changed.
function remindNotLive(actionIds) {
  try {
    const before = JSON.parse(window.localStorage.getItem(REMINDED_KEY) || "[]");
    const fresh = actionIds.filter(id => !before.includes(id));
    if (window.Notification?.permission !== "granted" || !fresh.length) return;
    const message = new Notification(fresh.length === 1 ? "A chosen title is not live" : `${fresh.length} chosen titles are not live`,
      { body: "YouTube still shows another option. Open History to see which.", tag: "not-live" });
    message.onclick = () => { window.focus(); window.location.assign("/history?live=no"); message.close(); };
    window.localStorage.setItem(REMINDED_KEY, JSON.stringify(actionIds));
  } catch {}
}
