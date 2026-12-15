"use client";

import { useEffect, useRef, useState } from "react";
import { Check, CheckCheck, ChevronDown, CircleHelp, Clock3, ExternalLink, Info, Pencil, Plus, Search } from "lucide-react";
import CaseHistory from "./CaseHistory.jsx";
import FinishEvidence from "./FinishEvidence.jsx";
import { CASE_ACTIONS, caseCorrection, caseOwner, eligibleAttempts } from "@/lib/case-review.mjs";
import { reviewChannel, reviewType } from "@/lib/review-session.mjs";
import { studioDestination } from "@/lib/studio-url.mjs";

const choices = [
  ["already_handled", CheckCheck, "Dismiss this signal and keep past decisions."],
  ["new_test", Plus, "Confirm a separate finish. Choose its result next."],
  ["still_running", Clock3, "Dismiss this signal without closing the test."]
];
const verification = {
  pending: "Verifying", verified: "Verified", unresolved: "Unresolved", unavailable: "Verification unavailable"
};

// Use only the match selected by the evidence rules, never the first row.
function glance(run) {
  const tests = run.candidateRanges || [];
  const advice = run.recommendation;
  const matches = tests.filter(test => test.bestFit);
  const match = matches.length === 1 && matches[0];
  const studio = advice?.studioResult;
  const video = studioDestination(run).includes("/video/");
  const conflict = run.evidenceDisputed || tests.some(test => test.problems?.length);
  const multiple = tests.length > 1;
  const count = tests.length + " tests could match";
  if (conflict) return { headline: "Records disagree",
    why: run.evidenceDisputed ? "Studio reported different outcomes." : "Saved dates or results conflict.",
    next: "Check the original result in Studio." };
  if (run.possibleRetest) return { headline: "Possible retest",
    why: !advice && run.caseReason ? run.caseReason : "A previous test is closed. This finish may be new.",
    next: "Check for a later start date in Studio." };
  if (run.verificationStatus === "pending") return { headline: "Checking Studio",
    why: multiple ? count + " this notification." : "Studio reported a finish without a clear match.",
    next: "Wait for the check or verify in Studio." };
  if (!video) return { headline: "Check the video",
    why: "Studio reported a finish, but the video is uncertain.",
    next: "Find the exact video in Studio." };
  if (advice?.action === "Already handled" && match?.sheetLabel && ["title","thumbnail"].includes(match.testType) &&
      tests.every(test => test.closed) && Number.isFinite(Date.parse(match.finishDate))) {
    const date = new Date(match.finishDate).toLocaleDateString("en-US", {
      timeZone:"Europe/Istanbul", month:"short", day:"numeric", year:"numeric"
    });
    const type = match.testType === "title" ? "Title" : "Thumbnail";
    return { handled:true, headline:"Likely already handled", detail:type + " test ended " + date,
      why: multiple ? count + ". Studio’s timing and result point to this " + type.toLowerCase() + " test." :
        "Studio’s timing and result match this closed test, but a later test is possible.",
      brief: (multiple ? count + ". " : "") + type + " test ended " + date + " with a matching result.",
      next: "No later test? Choose Already handled.",
      result: [studio && "Studio: " + studio, "Sheet: " + match.sheetLabel].filter(Boolean).join(" · "),
      decision: match.decision?.label };
  }
  if (multiple) return { headline: "Which test finished?",
    why: tests.length + " tests on this video could match the notification.", next:"Compare test dates in Studio." };
  if (!tests.length) return { headline: "Possible finish",
    why: "Studio reported a finish with no clear sheet match.", next:"Verify the test in Studio." };
  if (!tests[0].closed) return { headline: "Finish not confirmed",
    why: "The matching test has no recorded completion.", next:"Check if it is still running in Studio." };
  return { headline: "Check the test dates",
    why: "The Studio notification may refer to a closed test.", next:"Check for a later test in Studio." };
}

function Brief({ summary }) {
  return <div className="fc-brief">
    <p>{summary.brief || summary.why}</p>
    <p>{summary.next}</p>
  </div>;
}

export function CaseDecision({ run, onResolve, busy, opened, onStudioOpen }) {
  const summary = glance(run);
  const destination = studioDestination(run);
  const count = run.candidateRanges?.length || 0;
  const Icon = summary.handled ? CheckCheck : CircleHelp;
  return <section className="fc-decision" data-handled={Boolean(summary.handled)} aria-label="Review possible finish">
    <div className="fc-glance">
      <strong><Icon size={19}/>{summary.headline}</strong>
      {summary.detail && <p>{summary.detail}</p>}
      {summary.result ? <p>{summary.result}</p> : run.recommendation?.studioResult && <p>Studio: {run.recommendation.studioResult}</p>}
      {summary.decision && <p>Saved: {summary.decision}</p>}
    </div>
    <div className="fc-explain">
      <strong>Why am I seeing this?</strong>
      <p>{summary.why}</p>
      {!summary.handled && <b>{summary.next}</b>}
    </div>
    <a className="fc-studio" href={destination} target="_blank" rel="noreferrer" onClick={()=>onStudioOpen?.(run)}>
      {opened ? <Check size={16}/> : <ExternalLink size={16}/>}
      {destination.includes("/video/") ? opened ? "Reopen Studio" : "Open Studio" :
        destination.includes("/channel/") ? "Open channel" : "Open Studio home"}
    </a>
    <CaseControls run={run} busy={busy} onResolve={onResolve} suggested={summary.handled}>
      {run.recommendation && <details className="fc-more">
        <summary>{count > 1 ? "Compare " + count + " tests" : count ? "Test history" : "Match details"}<ChevronDown size={16}/></summary>
        <CaseHistory run={run} handled={Boolean(summary.handled)}/>
      </details>}
      <FinishEvidence run={run} compact/>
    </CaseControls>
  </section>;
}

export function CaseFacts({ run }) {
  const confirmed = run.queueStatus !== "possible_finish" && run.firstConfirmedAt;
  const stamp = confirmed || run.firstObservedAt || run.finishEventAt;
  const summary = run.queueStatus === "possible_finish" && glance(run);
  return <div className="fc-facts">
    {summary ? <Brief summary={summary}/> : <p>{run.caseReason || run.signalResolution?.reason || "Finish confirmed."}</p>}
    <span>
      <strong>{verification[run.verificationStatus] || (confirmed ? "Confirmed finish" : "Unverified")}</strong>
      {Number.isFinite(Date.parse(stamp)) && <time dateTime={stamp}>{confirmed ? "Confirmed" : "First seen"} {new Date(stamp).toLocaleString("en-US",
        { month: "short", day: "numeric", year: "numeric", timeZone: "Europe/Istanbul" })}</time>}
    </span>
  </div>;
}

export function PossibleCard({ run, onDetails, onResolve, busy, board, opened, onStudioOpen }) {
  const destination = studioDestination(run);
  const video = destination.includes("/video/");
  const type = reviewType(run);
  const image = video && (run.currentYoutubeThumbnailUrl || run.inspectionThumbnailUrl);
  const summary = glance(run);
  return <article className={`fc-card ${board ? "fc-board" : ""}`} data-case-id={run.caseId}>
    <div className="fc-summary">
      <div className="fc-badges">
        <strong className={summary.handled ? "fc-likely" : ""}>
          {summary.handled ? <CheckCheck size={15}/> : <CircleHelp size={15}/>}{summary.headline}
        </strong>
        <span>{reviewChannel(run)}{type === "unknown" ? "" : type === "title" ? " · Title test" : " · Thumbnail test"}</span>
      </div>
      <div className="fc-video">
        {image && <img src={image} alt="" loading="lazy" onError={e => { e.currentTarget.hidden = true; }}/>}
        <div>
          <h4>{run.videoTitle || run.currentYoutubeTitle || run.videoId || "Unidentified Studio signal"}</h4>
          <Brief summary={summary}/>
        </div>
      </div>
    </div>
    <div className="fc-tools">
      <a href={destination} target="_blank" rel="noreferrer" className={`studio-button${opened ? " opened" : ""}`}
        onClick={() => onStudioOpen?.(run)}>
        {opened ? <Check size={16}/> : <ExternalLink size={16}/>}{video ? opened ? "Reopen Studio" : "Open Studio" :
          destination.includes("/channel/") ? "Open channel" : "Studio home"}
      </a>
      <button type="button" onClick={() => onDetails(run)} disabled={busy}><Info size={15}/>Review details</button>
    </div>
    <CaseControls compact run={run} onResolve={onResolve} busy={busy}/>
  </article>;
}

export function CaseControls({ run, busy, onResolve, compact = false, suggested = false, children }) {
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
    {!editing && run.queueStatus === "possible_finish" && <div role="group" aria-label="Resolve this signal" className={`fc-actions${compact ? "" : " fc-expanded"}`}>
      {choices.map(([action, Icon, hint]) => <button key={action} type="button" disabled={disabled}
        data-choice={action} title={hint}
        onClick={() => submit(action)}>
        <Icon size={compact ? 15 : 18}/><span>{saving === action ? "Saving..." : CASE_ACTIONS[action]}
          {suggested && action === "already_handled" && <small>Only if there was no later test</small>}</span>
      </button>)}
    </div>}
    {error && !editing && <p role="alert">{error}</p>}
    {!editing && children}
    {!compact && <>
      <button type="button" aria-expanded={editing} disabled={disabled} onClick={() => { setError(""); setEditing(!editing); }}>
        <Pencil size={14}/>{editing ? "Cancel correction" : "Advanced correction"}
      </button>
      {editing && <Correction run={run} disabled={disabled} submit={submit}/>}
    </>}
    {error && editing && <p role="alert">{error}</p>}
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
