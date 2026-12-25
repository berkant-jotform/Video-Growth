"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, Clock3, Download, ExternalLink, History, Pencil, RefreshCw, Search, Undo2, Users, X } from "lucide-react";
import AppShell from "@/components/AppShell.jsx";
import { CASE_ACTIONS } from "@/lib/case-review.mjs";
import { resultDisplayLabel } from "@/lib/result-semantics.mjs";
import { REVIEW_OUTCOMES, reviewActionLabel, reviewOutcomeValue } from "@/lib/review-outcomes.mjs";
import OutcomePicker from "@/components/OutcomePicker.jsx";
import HistoryExportDrawer from "@/components/HistoryExportDrawer.jsx";
import {
  displayHistoryChannel,
  filterHistoryItems,
  historyFilterOptions
} from "@/lib/history-filters.mjs";

export default function HistoryPage({ session }) {
  const [items, setItems] = useState([]);
  const [search, setSearch] = useState("");
  const [channel, setChannel] = useState("all");
  const [action, setAction] = useState("all");
  const [testType, setTestType] = useState("all");
  const [onlyNotLive, setOnlyNotLive] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [correcting, setCorrecting] = useState("");
  const [correction, setCorrection] = useState("");
  const [retestChecked, setRetestChecked] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [statusError, setStatusError] = useState(false);
  const loadSequence = useRef(0);
  const correctionTrigger = useRef(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const [undoable, setUndoable] = useState(null);
  const pending = useRef(false);
  const [exportStatus, setExportStatus] = useState({ enabled: false, recent: [] });
  const [exportOpen, setExportOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    load(controller.signal);
    return () => {
      controller.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    loadExportStatus(controller.signal);
    return () => controller.abort();
  }, []);

  async function loadExportStatus(signal) {
    setStatusError(false);
    try {
      const response = await fetch("/api/history/export/status", { cache: "no-store", signal });
      const payload = await response.json();
      if (!response.ok || !payload.ok) throw new Error();
      if (!signal?.aborted) setExportStatus(payload);
    } catch {
      if (!signal?.aborted) setStatusError(true);
    }
  }

  async function load(signal) {
    const sequence = ++loadSequence.current;
    const current = () => !signal?.aborted && sequence === loadSequence.current;
    setLoadError("");
    setLoading(true);
    try {
      const response = await fetch("/api/history", { signal, cache: "no-store" });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok || !Array.isArray(payload.items)) {
        throw new Error(payload.error || "History unavailable.");
      }
      if (current()) setItems(payload.items.map((item) => ({
        ...item, testType: ["title", "thumbnail"].includes(item.testType) ? item.testType : "unknown"
      })));
    } catch (requestError) {
      if (current()) setLoadError(requestError.message || "Could not load history.");
    } finally {
      if (current()) setLoading(false);
    }
  }

  const filters = useMemo(() => ({ search, channel, action, testType }), [search, channel, action, testType]);
  const filterOptions = useMemo(() => historyFilterOptions(items), [items]);
  const channels = filterOptions.channels;
  const actions = filterOptions.actions;
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("live") === "no") setOnlyNotLive(true);
  }, []);
  const notLive = useMemo(() => items.filter((item) => item.live?.state === "not_live"), [items]);
  const filtered = useMemo(
    () => filterHistoryItems(onlyNotLive ? notLive : items, filters),
    [items, filters, notLive, onlyNotLive]
  );
  const reviewerCount = useMemo(
    () => new Set(items.map((item) => item.action?.actorName).filter(Boolean)).size,
    [items]
  );
  const activeFilterCount = [
    Boolean(search.trim()),
    channel !== "all",
    action !== "all",
    testType !== "all",
    onlyNotLive
  ].filter(Boolean).length;

  useEffect(() => {
    if (correcting && !filtered.some((item) => item.action.actionId === correcting && canEdit(item))) {
      setCorrecting("");
    }
  }, [correcting, filtered]);

  function startCorrection(item, trigger) {
    correctionTrigger.current = trigger;
    setError("");
    setNotice("");
    setUndoable(null);
    setRetestChecked(false);
    setCorrecting(item.action.actionId);
    setCorrection(reviewOutcomeValue(item.action.action, item.action.note));
  }

  function cancelCorrection() {
    if (pending.current) return;
    setCorrecting("");
    correctionTrigger.current?.focus();
  }

  function clearFilters() {
    setSearch("");
    setChannel("all");
    setAction("all");
    setTestType("all");
    setOnlyNotLive(false);
  }

  async function saveCorrection(item) {
    if (pending.current || loading || loadError || !canEdit(item) ||
        correcting !== item.action.actionId || !changedOutcome(item, correction) ||
        (item.possibleRetest && !retestChecked)) return;
    pending.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch("/api/actions/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          testRunId: item.testRunId,
          action: correction,
          operationId: crypto.randomUUID(),
          expectedActionId: item.action.actionId,
          retestConfirmed: Boolean(item.possibleRetest && retestChecked),
          replacePrevious: true,
          note: `Corrected from History. Previous action: ${item.action?.action || "unknown"}`
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(response.status === 409
          ? "This decision changed. Check the latest entry before correcting it."
          : payload.error || "Correction could not be verified. Check the latest entry.");
      }
      if (payload.corrected && payload.undoToken && (payload.actionId || payload.resolutionId)) {
        setUndoable({
          actionId: payload.actionId, resolutionId: payload.resolutionId, undoToken: payload.undoToken
        });
      }
      setNotice(payload.conflict ? "The decision still conflicts with the recorded result."
        : payload.duplicate ? "This decision was already recorded." : "Correction saved.");
    } catch (saveError) {
      setError(saveError instanceof TypeError ? "Save status unknown. Check the latest decision before retrying."
        : saveError.message || "Could not save correction.");
    } finally {
      setCorrecting("");
      await load();
      pending.current = false;
      setSaving(false);
    }
  }

  async function undoCorrection() {
    if (!undoable || pending.current || loading || loadError) return;
    pending.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    setUndoable(null);
    try {
      const response = await fetch("/api/actions/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(undoable)
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        throw new Error(response.status === 409 ? "The decision changed. Check the latest entry."
          : "Undo could not be verified. Check the latest entry.");
      }
      setNotice("Correction undone. Previous decision restored.");
    } catch (undoError) {
      setError(undoError instanceof TypeError ? "Undo status unknown. Check the latest decision." : undoError.message);
    } finally {
      await load();
      pending.current = false;
      setSaving(false);
    }
  }

  return (
    <AppShell session={session} active="history">
      <main className="workspace history-workspace">
        <section className="page-intro history-intro">
          <div>
            <p className="eyebrow">Shared team record</p>
            <h2>Completed actions</h2>
          </div>
          <div className="history-intro-actions">
            <div className="history-summary" aria-label="History summary">
              <span><strong>{items.length}</strong> actions</span>
              <span><strong>{reviewerCount}</strong> reviewers</span>
              <span><strong>{channels.length}</strong> channels</span>
            </div>
            {statusError ? (
              <button type="button" className="quiet-button compact-button" onClick={() => loadExportStatus()}>
                <RefreshCw size={15} /> Retry export status
              </button>
            ) : null}
            {exportStatus.enabled ? (
              <button
                className="primary-button history-export-button"
                type="button"
                onClick={() => { setOnlyNotLive(false); setExportOpen(true); }}
                disabled={loading || saving || Boolean(loadError) || Boolean(correcting)}
                title="Export tests and analysis data"
              >
                <Download size={17} />
                Export tests
              </button>
            ) : null}
          </div>
        </section>

        <fieldset className="history-toolbar" id="history-filters" aria-label="History filters" disabled={saving}>
          <label className="history-search-field">
            <span>Search</span>
            <span className="search-box history-search">
              <Search size={16} />
              <input type="search" maxLength={160} value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search video, ID, reviewer" />
            </span>
          </label>
          <label>
            <span>Channel</span>
            <select value={channel} onChange={(event) => setChannel(event.target.value)}>
              <option value="all">All channels</option>
              {channels.map((value) => <option key={value} value={value}>{value}</option>)}
            </select>
          </label>
          <label>
            <span>Outcome</span>
            <select value={action} onChange={(event) => setAction(event.target.value)}>
              <option value="all">All outcomes</option>
              {actions.map((value) => <option key={value} value={value}>{value === "NO_CLEAR" ? "No clear winner (all reasons)" : labelAction(value)}</option>)}
            </select>
          </label>
          <div className="filter-control history-type-control">
            <span className="toolbar-field-label">Test type</span>
            <div className="segmented history-type-filter" role="group" aria-label="Test type">
              {[["all", "All"], ["title", "Title"], ["thumbnail", "Thumbnail"], ["unknown", "Unknown"]].map(([value, label]) => (
                <button type="button" aria-pressed={testType === value} className={testType === value ? "active" : ""} key={value} onClick={() => setTestType(value)}>{label}</button>
              ))}
            </div>
          </div>
          <div className="history-filter-feedback" role="status">
            <span><strong>{filtered.length}</strong> matching action{filtered.length === 1 ? "" : "s"}</span>
            {notLive.length || onlyNotLive ? (
              <button className="history-not-live" type="button" aria-pressed={onlyNotLive}
                onClick={() => setOnlyNotLive(!onlyNotLive)}>
                <AlertTriangle size={15} /> {notLive.length} chosen title{notLive.length === 1 ? " is" : "s are"} not live
              </button>
            ) : null}
            {activeFilterCount ? (
              <button className="quiet-button compact-button" type="button" onClick={clearFilters}>
                <X size={14} />
                Reset {activeFilterCount} filter{activeFilterCount === 1 ? "" : "s"}
              </button>
            ) : <em>{loading ? "Refreshing" : loadError ? "History unavailable" : "All decisions, including undone actions"}</em>}
          </div>
        </fieldset>

        {notice ? <div className="history-notice" role="status">
          {notice} {undoable ? (
            <button type="button" className="quiet-button compact-button" onClick={undoCorrection}
              disabled={loading || saving || Boolean(loadError)}>
              <Undo2 size={15} /> Undo correction
            </button>
          ) : null}
        </div> : null}
        {error ? <div className="error-banner" role="alert">{error}</div> : null}
        {loadError ? (
          <div className="error-banner" role="alert">
            {loadError} {items.length ? "Displayed actions may be outdated." : ""}
            <button type="button" className="secondary-button compact-button" onClick={() => load()}>
              <RefreshCw size={15} /> Retry
            </button>
          </div>
        ) : null}
        <section className="history-list" aria-busy={loading}>
          {filtered.map((item) => (
            <article className={`history-item ${item.action.status}`} key={item.resolutionId || item.action.resolutionId || `${item.action.actionId}-${item.testRunId}`}>
              <div className="history-item-main">
                <div className="history-item-meta">
                  <span className={`type-pill ${item.testType || "unknown"}`}>{titleCase(item.testType || "unknown")}</span>
                  <span>{displayHistoryChannel(item.channel)}</span>
                  {item.evidenceDisputed ? <strong>Conflicting results</strong> : null}
                  {!item.evidenceDisputed && ["inconclusive", "performed_same"].includes(item.result) &&
                    ["studio_explicit","sheet_explicit"].includes(item.resultEvidence) &&
                    <span>{item.resultEvidence === "studio_explicit" ? "Studio" : "Sheet"}: {resultDisplayLabel(item.result, item)}</span>}
                  {item.caseId ? <span>Studio case</span> : item.unregistered ? <span>Studio notification: no unique match</span> : null}
                </div>
                <h3>{item.videoTitle || item.currentYoutubeTitle || item.videoId || "Untitled test"}</h3>
                <p>{item.videoId || "Video ID unavailable"}</p>
                <LiveCheck item={item} />
                {item.caseId && <details className="fc-history">
                  <summary>Case details</summary>
                  <p>Case: {item.caseId}</p>
                  <p>Resolution: {item.resolutionId || item.action.resolutionId || item.action.actionId}</p>
                  {item.testRunId && <p>Attempt: {item.testRunId}</p>}
                  {(item.caseReason || item.reason) && <p>{item.caseReason || item.reason}</p>}
                  {item.action.note && item.action.note !== (item.caseReason || item.reason) && <p>{item.action.note}</p>}
                </details>}
                {item.action.undoneAt ? (
                  <p>
                    {item.action.status === "undone" ? "Undone" : "Replaced"} by {item.action.undoneBy || "reviewer"}{" "}
                    <time dateTime={item.action.undoneAt}>{formatDateTime(item.action.undoneAt)}</time>
                  </p>
                ) : null}
              </div>
              <div className="history-action">
                <HistoryOutcome action={item.action} />
                <div className="history-reviewer">
                  <strong>{item.action.actorName || "Reviewer"}</strong>
                  <time dateTime={item.action.createdAt}>{formatDateTime(item.action.createdAt)}</time>
                </div>
                {canEdit(item) ? (
                  <button className="quiet-button compact-button" type="button"
                    aria-expanded={correcting === item.action.actionId}
                    disabled={loading || saving || Boolean(loadError)}
                    onClick={(event) => correcting === item.action.actionId
                      ? cancelCorrection() : startCorrection(item, event.currentTarget)}>
                    <Pencil size={14} /> Correct
                  </button>
                ) : <small>Read-only</small>}
                {!item.uncertainVideo && studioVideoLink(item.videoId) !== "https://studio.youtube.com" ? (
                  <a className="secondary-button compact-button" href={studioVideoLink(item.videoId)} target="_blank" rel="noreferrer">
                    <ExternalLink size={15} /> Open Studio
                  </a>
                ) : null}
              </div>
              {correcting === item.action.actionId && canEdit(item) ? (
                <form className="history-correction" onSubmit={(event) => {
                  event.preventDefault();
                  saveCorrection(item);
                }} onKeyDown={(event) => { if (event.key === "Escape") cancelCorrection(); }}>
                  <OutcomePicker value={correction} disabled={saving} onChange={setCorrection}
                    variants={["A","B","C"]} autoFocus/>
                  <div className="history-change">
                    <div aria-live="polite">
                      <span>Saved decision<strong>{reviewActionLabel(item.action.action,item.action.note)}</strong></span>
                      <span>Correction<strong>{changedOutcome(item,correction) ? reviewActionLabel(correction) : "No change"}</strong></span>
                    </div>
                  {item.possibleRetest ? (
                    <label className="history-retest">
                      <input type="checkbox" checked={retestChecked} disabled={saving}
                        onChange={(event) => setRetestChecked(event.target.checked)} />
                      I verified this retest in Studio
                    </label>
                  ) : null}
                  <button className="primary-button compact-button" type="submit"
                    disabled={saving || !changedOutcome(item, correction) || (item.possibleRetest && !retestChecked)}>
                    {saving ? "Saving..." : "Save correction"}
                  </button>
                  <button className="icon-button" type="button" disabled={saving} onClick={cancelCorrection}
                    aria-label="Cancel correction" title="Cancel correction"><X size={16} /></button>
                  </div>
                </form>
              ) : null}
            </article>
          ))}
          {loading ? <div className="empty-state">Loading completed actions...</div> : null}
          {!loading && !loadError && !filtered.length ? (
            <div className="empty-state">
              <Users size={22} />
              <strong>No actions match these filters</strong>
              <span>{items.length ? "Adjust the filters above." : "Completed decisions will appear here for the whole team."}</span>
            </div>
          ) : null}
        </section>
      </main>
      {exportOpen ? (
        <HistoryExportDrawer
          actorName={session?.actorName || "Reviewer"}
          inheritedFilters={filters}
          recent={exportStatus.recent || []}
          onClose={() => setExportOpen(false)}
          onRecentChange={(recent) =>
            setExportStatus((current) => ({ ...current, recent }))
          }
          onChangeScope={() => {
            setExportOpen(false);
            requestAnimationFrame(() =>
              document.getElementById("history-filters")?.scrollIntoView({
                behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
                block: "start"
              })
            );
          }}
        />
      ) : null}
    </AppShell>
  );
}

function LiveCheck({ item }) {
  const { live, options, action: { action: choice } } = item;
  if (!live) return null;
  if (live.state === "compare") {
    const chosen = item.thumbnailPreviews?.[choice];
    if (!chosen || !item.currentYoutubeThumbnailUrl) return null;
    return (
      <div className="history-live compare">
        <figure><img src={chosen} alt="" loading="lazy" /><figcaption>Chosen: {choice}</figcaption></figure>
        <figure><img src={item.currentYoutubeThumbnailUrl} alt="" loading="lazy" /><figcaption>On YouTube</figcaption></figure>
        <span>Do they match? If not, set {choice} in Studio.</span>
      </div>
    );
  }
  const [Icon, text] = {
    live: [CheckCircle2, `${choice} is live on YouTube`],
    not_live: [AlertTriangle, `${choice} is not live. YouTube shows ${live.shows}: “${options[live.shows]}”. Change it in Studio.`],
    changed: [History, `YouTube now shows another title: “${item.currentYoutubeTitle}”`],
    pending: [Clock3, "The next scan checks if this is live"]
  }[live.state];
  return <div className={`history-live ${live.state}`}><Icon size={15} /><span>{text}</span></div>;
}

function HistoryOutcome({ action }) {
  const Icon = action.status === "current" ? CheckCircle2 : action.status === "undone" ? Undo2 : History;
  return (
    <span className={`history-outcome ${action.status === "current" ? actionTone(action.action) : "neutral"}`}>
      <Icon size={15} />
      {titleCase(action.status)}: {labelAction(action.action, action.note)}
    </span>
  );
}

function studioVideoLink(videoId) {
  return /^[A-Za-z0-9_-]{11}$/.test(videoId || "")
    ? `https://studio.youtube.com/video/${videoId}/edit`
    : "https://studio.youtube.com";
}

function canEdit(item) {
  if (item.caseId && (item.resolutionId || item.action?.resolutionId)) return false;
  return Boolean(item.canCorrect && item.testRunId && item.action?.actionId && !item.action.undoneAt &&
    (!item.action.status || item.action.status === "current") &&
    item.currentActionId === item.action.actionId);
}

function changedOutcome(item, value) {
  return value !== reviewOutcomeValue(item.action.action, item.action.note) &&
    (REVIEW_OUTCOMES.some(([key]) => key === value) || ["NO_CLEAR", "SKIP"].includes(value));
}

function labelAction(action, note) {
  const key = String(action).toLowerCase();
  return Object.hasOwn(CASE_ACTIONS, key) ? CASE_ACTIONS[key] : reviewActionLabel(action, note);
}

function actionTone(action) {
  if (action === "A") return "option-a";
  if (action === "B") return "option-b";
  if (action === "C") return "option-c";
  if (action === "NO_CLEAR") return "no-clear";
  return "neutral";
}

function formatDateTime(value) {
  if (!value) return "";
  return new Date(value).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

function titleCase(value) {
  return String(value || "").replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}
