"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCheck, CircleHelp, Clock3, ExternalLink, Info, Pencil, Plus, Search } from "lucide-react";
import { CASE_ACTIONS, caseCorrection, caseOwner, eligibleAttempts } from "@/lib/case-review.mjs";
import { reviewChannel, reviewResultLabel, reviewType } from "@/lib/review-session.mjs";
import { studioDestination } from "@/lib/studio-url.mjs";

const choices = [["already_handled", CheckCheck], ["new_test", Plus], ["still_running", Clock3]];
const verification = {
  pending: "Verifying", verified: "Verified", unresolved: "Unresolved", unavailable: "Verification unavailable"
};

export function CaseFacts({ run }) {
  const confirmed = run.queueStatus !== "possible_finish" && run.firstConfirmedAt;
  const stamp = confirmed || run.firstObservedAt || run.finishEventAt;
  return <div className="fc-facts">
    <span>{verification[run.verificationStatus] || (confirmed ? "Confirmed finish" : "Unverified")}
      {Number.isFinite(Date.parse(stamp)) && <time dateTime={stamp}> · {confirmed ? "Confirmed" : "First seen"} {new Date(stamp).toLocaleString(undefined,
        { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</time>}
    </span>
    <p>{run.caseReason || (run.queueStatus === "possible_finish"
      ? "The finish has not been matched to a unique test." : run.signalResolution?.reason || "Finish confirmed.")}</p>
  </div>;
}

export function PossibleCard({ run, onDetails, onResolve, busy, board }) {
  const destination = studioDestination({ ...run, videoId: caseOwner(run).videoId });
  return <article className={`fc-card ${board ? "fc-board" : ""}`} data-case-id={run.caseId}>
    <div className="fc-badges">
      <strong><CircleHelp size={15}/>{reviewResultLabel(run)}</strong>
      <span>{reviewType(run)} · {reviewChannel(run)}</span>
    </div>
    <h4>{run.videoTitle || run.currentYoutubeTitle || run.videoId || "Unidentified Studio signal"}</h4>
    <CaseFacts run={run}/>
    <div className="fc-tools">
      <a href={destination} target="_blank" rel="noreferrer" className="studio-button">
        <ExternalLink size={16}/>{destination.includes("/video/") ? "Open Studio" :
          destination.includes("/channel/") ? "Open channel" : "Studio home"}
      </a>
      <button type="button" onClick={() => onDetails(run)} disabled={busy}><Info size={15}/>Review details</button>
    </div>
    <CaseControls compact run={run} onResolve={onResolve} busy={busy}/>
  </article>;
}

export function CaseControls({ run, busy, onResolve, compact = false }) {
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState("");
  const lock = useRef(false);
  if (run.queueStatus !== "possible_finish" &&
      (run.queueStatus !== "confirmed_finished" || !run.finishEventId || run.caseResolutionId)) return null;
  const disabled = Boolean(busy || saving || !run.caseId || !Number.isSafeInteger(run.caseRevision));
  async function submit(action, changes) {
    if (disabled || lock.current) return;
    lock.current = true;
    setError("");
    setSaving(action);
    try {
      await onResolve(run, action, changes);
    } catch (err) {
      setError(err.message);
    } finally {
      lock.current = false;
      setSaving("");
    }
  }
  return <div className="fc-controls">
    {!editing && run.queueStatus === "possible_finish" && <div className="fc-actions">
      {choices.map(([action, Icon]) => <button key={action} type="button" disabled={disabled}
        title={action === "new_test" ? "Confirm a separate test. Record its outcome separately." : CASE_ACTIONS[action]}
        onClick={() => submit(action)}>
        <Icon size={14}/>{saving === action ? "Saving..." : CASE_ACTIONS[action]}
      </button>)}
    </div>}
    {!compact && <>
      <button type="button" aria-expanded={editing} disabled={disabled} onClick={() => { setError(""); setEditing(!editing); }}>
        <Pencil size={14}/>{editing ? "Cancel correction" : "Advanced correction"}
      </button>
      {editing && <Correction run={run} disabled={disabled} submit={submit}/>}
    </>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

function Correction({ run, disabled, submit }) {
  const old = caseOwner(run);
  const [draft, setDraft] = useState({ ...old, testRunId: "", note: "" });
  const [lookup, setLookup] = useState(null);
  const [preview, setPreview] = useState(null);
  const [error, setError] = useState("");
  const videoId = draft.videoId.trim();
  const valid = /^[\w-]{11}$/.test(videoId);
  const current = lookup?.videoId === videoId ? lookup : null;
  const attempts = current?.runs || [];
  const change = patch => {
    setDraft(previous => ({ ...previous, ...patch }));
    setPreview(null);
    setError("");
  };
  useEffect(() => {
    if (!valid) return;
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const response = await fetch("/api/videos/" + encodeURIComponent(videoId) + "/runs", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)])
        });
        const data = await response.json();
        if (!response.ok || !data.ok || !Array.isArray(data.runs)) throw new Error();
        if (!controller.signal.aborted) setLookup({ videoId, runs: eligibleAttempts(data.runs, videoId)
          .filter(row => row.testRunId !== run.testRunId && (!run.youtubeChannelId || !row.youtubeChannelId || row.youtubeChannelId === run.youtubeChannelId)) });
      } catch {
        if (!controller.signal.aborted) setLookup({ videoId, error: "Could not verify attempts. Reopen the correction to retry." });
      }
    }, 300);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [videoId, valid, run.youtubeChannelId, run.testRunId]);
  const selected = attempts.find(row => row.testRunId === draft.testRunId);
  function check() {
    try {
      setPreview(caseCorrection(run, draft, attempts));
    } catch (err) {
      setError(err.message);
    }
  }
  return <fieldset className="fc-correction" disabled={disabled}>
    <label>Video ID<input value={draft.videoId} maxLength={64} autoComplete="off" onChange={e => {
      if (videoId !== e.target.value.trim()) setLookup(null);
      change({ videoId: e.target.value.trim(), testRunId: "" });
    }}/></label>
    {valid && !current && <span role="status"><Search size={14}/> Looking up attempts...</span>}
    {current?.error && <p role="alert">{current.error}</p>}
    <label>Attempt<select value={draft.testRunId} disabled={!attempts.length} onChange={e => {
      const target = attempts.find(item => item.testRunId === e.target.value);
      change(target ? caseOwner(target) : { testRunId: "" });
    }}>
      <option value="">No explicit attempt</option>
      {attempts.map(item => <option key={item.testRunId} value={item.testRunId}>
        {[item.startDate, reviewChannel(item), reviewType(item), item.sheetName, item.rowNumber ? "Row " + item.rowNumber : "", item.testRunId].filter(Boolean).join(" · ")}
      </option>)}
    </select></label>
    <label>Channel<input value={draft.channel} disabled={Boolean(selected)} maxLength={120}
      onChange={e => change({ channel: e.target.value })}/></label>
    <label>Type<select value={draft.testType} disabled={Boolean(selected)} onChange={e => change({ testType: e.target.value })}>
      <option value="unknown">Unknown</option><option value="title">Title</option><option value="thumbnail">Thumbnail</option>
    </select></label>
    <label>Reviewer note (optional)<input value={draft.note} maxLength={500} onChange={e => change({ note: e.target.value })}/></label>
    {error && <p role="alert">{error}</p>}
    {!preview ? <button type="button" disabled={valid && !current?.runs} onClick={check}>Preview correction</button> :
      <>
        <table><thead><tr><th>Field</th><th>Current</th><th>Proposed</th></tr></thead>
          <tbody>{[["videoId","Video"], ["channel","Channel"], ["testType","Type"], ["testRunId","Attempt"]].map(([key,label]) =>
            <tr key={key}><th>{label}</th><td>{old[key] || "Unknown"}</td>
              <td>{preview[key] || "Not specified"}</td></tr>)}</tbody></table>
        <p>Previous decisions stay with the original test.</p>
        <button type="button" className="primary-button" onClick={() => submit("correct", preview)}>Save correction</button>
      </>}
  </fieldset>;
}
