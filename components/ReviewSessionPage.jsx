"use client";

import { studioCandidateVideoId, studioDestination } from "@/lib/studio-url.mjs";
import { compareChannels } from "@/lib/channels.mjs";
import { readSavedInbox, saveInbox } from "@/lib/saved-inbox.mjs";
import { sheetPastes, sheetRowUrl } from "@/lib/sheet-url.mjs";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, Check, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, Clock3, Copy, ExternalLink, Image as ImageIcon, ListChecks, RefreshCw, RotateCcw, SkipForward, Table2, Type, Undo2 } from "lucide-react";
import AppShell from "@/components/AppShell.jsx";
import FinishEvidence from "@/components/FinishEvidence.jsx";
import { CaseControls, CaseDecision, CaseFacts } from "@/components/FinishCase.jsx";
import { caseSaveNotice, resolveFinishCase } from "@/lib/case-review.mjs";
import { evidenceTiming } from "@/lib/finish-evidence.mjs";
import { reviewActionLabel } from "@/lib/review-outcomes.mjs";
import OutcomePicker, { reportedOutcome } from "@/components/OutcomePicker.jsx";
import {
  buildReviewQueue, formatReviewShare, initialReviewChannel, initialReviewType, needsManualSwap, reviewChannel, reviewCursor,
  reviewShortcut,
  REVIEW_TYPES as TYPES, reviewType,
  retainedReviewSkips, reviewKey, reviewResultLabel, reviewSession, reviewVariants, reviewVideoPreview, verificationRefreshAt
} from "@/lib/review-session.mjs";
import { explicitOutcomeAction } from "@/lib/queue-status.mjs";

const REVIEW_CHANNEL_KEY = "youtube-ab-review-channel";
const REVIEW_TYPE_KEY = "youtube-ab-review-type";
const TYPE_FILTER_LABELS = { all: "All types", title: "Title tests", thumbnail: "Thumbnail tests", unknown: "Unknown type" };

export default function ReviewSessionPage({ session }) {
  const [runs, setRuns] = useState([]);
  const [channel, setChannel] = useState("all");
  const [testType, setTestType] = useState("all");
  const [skipped, setSkipped] = useState([]);
  const [handledRuns, setHandledRuns] = useState([]);
  const [selected, setSelected] = useState("");
  const [choice, setChoice] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState("");
  const [error, setError] = useState("");
  const [undoAction, setUndoAction] = useState(null);
  const [openedStudioRun, setOpenedStudioRun] = useState("");
  const [retestRun, setRetestRun] = useState("");
  const [copied, setCopied] = useState("");
  const [sheet, setSheet] = useState(null);
  const [notice, setNotice] = useState("");
  const [fresh, setFresh] = useState(false);
  const requestId = useRef(0);
  const queueVersion = useRef("");
  const reader = useRef(null);
  const pending = useRef(false);
  const caseRetry = useRef(null);
  const studioLink = useRef(null);
  const currentRun = useRef(null);

  useEffect(() => {
    let savedChannel = "";
    let savedType = "";
    try {
      savedChannel = window.localStorage.getItem(REVIEW_CHANNEL_KEY);
      savedType = window.localStorage.getItem(REVIEW_TYPE_KEY);
    } catch {}
    const scope = {
      channel: initialReviewChannel(window.location.search, savedChannel),
      testType: initialReviewType(window.location.search, savedType)
    };
    setChannel(scope.channel);
    setTestType(scope.testType);
    load("", false, scope);
    return () => {
      requestId.current += 1;
      reader.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (loading) return;
    try {
      window.localStorage.setItem(REVIEW_CHANNEL_KEY, channel);
      window.localStorage.setItem(REVIEW_TYPE_KEY, testType);
    } catch {}
  }, [channel, testType, loading]);

  useEffect(() => {
    if (!undoAction || undoAction.busy) return undefined;
    const timer = window.setTimeout(() => setUndoAction(null), 15000);
    return () => window.clearTimeout(timer);
  }, [undoAction]);

  async function load(preferred, restart = false, scope = { channel, testType }) {
    const id = ++requestId.current;
    reader.current?.abort();
    reader.current = new AbortController();
    setLoading(true);
    setError("");
    setChoice("");
    setRetestRun("");
    try {
      const response = await fetch("/api/queue", {
        cache: "no-store", signal: AbortSignal.any([reader.current.signal, AbortSignal.timeout(60000)])
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok || !Array.isArray(payload.runs)) throw new Error(payload.error || "Could not load review queue.");
      if (id !== requestId.current) return null;
      queueVersion.current = payload.stamp || "";
      const updated = payload.runs.map((item) => ({ ...item, testType: reviewType(item),
        channelLogo: payload.channelLogos?.[reviewChannel(item)] }));
      const open = new Set(buildReviewQueue(updated).map(reviewKey));
      const retained = restart ? [] : retainedReviewSkips(runs, updated, skipped);
      const next = reviewSession(updated, scope, retained, []).queue;
      setSelected(restart ? "" : reviewCursor(next, queue, preferred || reviewKey(run)));
      setSkipped(retained);
      setHandledRuns((items) => restart ? [] : items.filter((item) => !open.has(reviewKey(item))));
      setRuns(updated);
      setFresh(true);
      void saveInbox(payload);
      return updated;
    } catch (loadError) {
      const saved = runs.length ? null : await readSavedInbox();
      if (id !== requestId.current) return null;
      if (saved) setRuns(saved.runs.map(item => ({ ...item, testType: reviewType(item), channelLogo: saved.channelLogos?.[reviewChannel(item)] })));
      setFresh(false);
      setError((loadError.name === "TimeoutError" ? "Review queue timed out." : loadError.message || "Could not load review queue.") +
        (saved?.note || ""));
      return null;
    } finally {
      if (id === requestId.current) setLoading(false);
    }
  }

  const channels = useMemo(
    () => Array.from(new Set([
      ...(channel === "all" ? [] : [channel]),
      ...buildReviewQueue(runs).map(reviewChannel),
      ...handledRuns.map(reviewChannel)
    ])).sort(compareChannels),
    [runs, channel, handledRuns]
  );
  const { queue, deferred, handled, total } = useMemo(
    () => reviewSession(runs, { channel, testType }, skipped, handledRuns),
    [runs, channel, testType, skipped, handledRuns]
  );
  const safeIndex = Math.max(0, queue.findIndex((item) => reviewKey(item) === selected));
  const run = queue[safeIndex] || null;
  const possible = run?.queueStatus === "possible_finish";
  const destination = run && studioDestination(run);
  const candidateEditor = run && Boolean(studioCandidateVideoId(run));
  const needsRetest = Boolean(!possible && run?.possibleRetest && !run.latestAction);
  const busy = Boolean(saving || loading);
  const locked = busy || !fresh;
  const disabled = locked || possible || !run?.testRunId || (needsRetest && retestRun !== run.testRunId);
  const nextRun = queue[safeIndex + 1] || null;
  const progressPercent = total ? Math.round(handled / total * 100) : 0;

  useEffect(() => {
    setOpenedStudioRun("");
    setRetestRun("");
    setCopied("");
    setSheet(null);
  }, [run?.testRunId, run?.caseId]);

  useEffect(() => {
    if (locked || !possible || run.verificationStatus !== "pending") return;
    const controller = new AbortController();
    let checking = false;
    const timer = window.setInterval(async () => {
      if (document.hidden || pending.current || checking || controller.signal.aborted) return;
      checking = true;
      try {
        const response = await fetch("/api/queue/stamp", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
        });
        const data = await response.json();
        if (!controller.signal.aborted && !document.hidden && !pending.current && response.ok && data.stamp &&
            (data.stamp !== queueVersion.current || Date.now() >= verificationRefreshAt(run))) {
          await load(reviewKey(run));
        }
      } catch {
        // Keep the current case visible; retry the inexpensive check next time.
      } finally {
        checking = false;
      }
    }, 15000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [locked, possible, run, channel, testType]);

  useEffect(() => {
    if (!nextRun || typeof window === "undefined") return;
    [reviewVideoPreview(nextRun)?.src, ...Object.values(nextRun.thumbnailPreviews || {})].filter(Boolean).forEach((src) => {
      const image = new window.Image();
      image.src = src;
    });
  }, [nextRun?.testRunId]);

  async function complete(action) {
    if (!action || !run || disabled || pending.current) return;
    pending.current = true;
    setSaving(action);
    setError("");
    setNotice("");
    setUndoAction(null);
    try {
      const response = await fetch("/api/actions/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          testRunId: run.testRunId,
          action,
          operationId: crypto.randomUUID(),
          expectedActionId: run.latestActionId || run.currentActionId || "",
          retestConfirmed: needsRetest && retestRun === run.testRunId,
          replacePrevious: run.queueStatus === "action_conflict"
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not verify the save. Check History.");
      const standalone = run.testRunId.startsWith("finish_event:");
      if (payload.test?.testRunId !== run.testRunId || (!payload.duplicate &&
          (!payload.undoToken || !(standalone ? payload.resolutionId : payload.actionId)))) {
        throw new Error("Could not verify the save receipt. Check History.");
      }
      setRetestRun("");
      const updated = await load();
      const stillOpen = payload.conflict || updated?.some((item) =>
        reviewKey(item) === reviewKey(run) &&
        ["confirmed_finished", "action_conflict", "possible_finish"].includes(item.queueStatus));
      const counted = Boolean(updated && !payload.duplicate && !stillOpen);
      if (counted) setHandledRuns((items) => [...items, {
        caseId: run.caseId, testId: run.testId, testRunId: run.testRunId, channel: run.channel,
        youtubeChannelTitle: run.youtubeChannelTitle, testType: run.testType
      }]);
      if (!payload.duplicate) {
        setUndoAction({
          actionId: standalone ? "" : payload.actionId, resolutionId: standalone ? payload.resolutionId : "",
          undoToken: payload.undoToken, action, key: reviewKey(run), title: videoName(run)
        });
      }
      if (stillOpen) setNotice("The decision still conflicts with the recorded result.");
      else if (payload.duplicate) setNotice("This decision was already recorded.");
      else if (!updated) setNotice("Decision saved. The queue could not be refreshed.");
    } catch (saveError) {
      await load();
      setError(saveError.message || "Could not save outcome.");
    } finally {
      pending.current = false;
      setSaving("");
    }
  }

  async function resolveCase(current, action, changes) {
    if (locked || pending.current) return;
    pending.current = true;
    setSaving(action);
    setNotice("");
    setError("");
    setUndoAction(null);
    const key = reviewKey(current);
    try {
      const receipt = await resolveFinishCase(current, action, changes, caseRetry);
      const updated = await load(key);
      if (updated && ["already_handled", "still_running"].includes(action) &&
          !buildReviewQueue(updated).some(item => reviewKey(item) === key)) {
        setHandledRuns(items => [...items, current]);
      }
      setUndoAction({ ...receipt, key, title: videoName(current) });
      setNotice(caseSaveNotice(current, action, changes, updated));
    } catch (err) {
      if (err.stale) await load(key);
      setError(err.message);
    } finally {
      pending.current = false;
      setSaving("");
    }
  }

  async function undoComplete() {
    if (pending.current || !undoAction?.undoToken) return;
    pending.current = true;
    setSaving("UNDO");
    setNotice("");
    const current = undoAction;
    setUndoAction((value) => value ? { ...value, busy: true } : value);
    setError("");
    try {
      const response = await fetch("/api/actions/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actionId: current.actionId, resolutionId: current.resolutionId, undoToken: current.undoToken })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not undo outcome.");
      if (current.resolutionId ? payload.resolutionId !== current.resolutionId : payload.actionId !== current.actionId) {
        throw new Error("Could not verify the undo receipt. Check History.");
      }
      setHandledRuns((items) => items.filter((item) => reviewKey(item) !== current.key));
      await load(current.key);
      setNotice("Decision undone.");
    } catch (undoError) {
      await load();
      setError(undoError.message || "Could not undo outcome.");
    } finally {
      pending.current = false;
      setSaving("");
      setUndoAction(null);
    }
  }

  function navigate(item) {
    if (pending.current || locked) return;
    setSelected(reviewKey(item));
    setChoice("");
    setRetestRun("");
    setError("");
    setNotice("");
  }

  function copy(name, text) {
    navigator.clipboard.writeText(text).then(() => setCopied(name), () => setCopied(""));
  }

  async function pasteIntoSheet({ cell, text }) {
    await navigator.clipboard.writeText(text);
    window.open(sheetRowUrl(run, cell), "_blank", "noopener");
  }

  async function copyResult() {
    const target = run;
    setSheet({ busy: true });
    try {
      const response = await fetch(`/api/tests/${encodeURIComponent(run.testRunId)}`, { cache: "no-store" });
      const { test } = await response.json();
      if (!response.ok) throw new Error();
      const pastes = sheetPastes(test.emptyResultColumns, target, target.rowNumber);
      if (reviewKey(target) !== reviewKey(currentRun.current)) return;
      setSheet({ pastes });
      if (pastes.length === 1) await pasteIntoSheet(pastes[0]);
    } catch {
      setSheet({ error: "Could not copy the result. Try again." });
    }
  }

  function skipCurrent() {
    if (!run || locked || pending.current) return;
    setSkipped((current) => [...current, reviewKey(run)]);
    navigate(nextRun || queue[safeIndex - 1]);
  }

  function restore(items) {
    if (locked || pending.current) return;
    const keys = new Set(items.map(reviewKey));
    setSkipped((current) => current.filter((key) => !keys.has(key)));
    navigate(items[0]);
  }

  function resetSession() {
    if (busy || pending.current) return;
    setUndoAction(null);
    setNotice("");
    setRetestRun("");
    load("", true);
  }

  // Keys go through the same guarded functions as the buttons.
  useEffect(() => {
    function onKey(event) {
      const key = reviewShortcut(event);
      if (key === "undo") return void undoComplete();
      if (!key || !run) return;
      if (key === "studio") return void studioLink.current?.click();
      if (locked) return;
      if (key === "previous" || key === "next") {
        const item = key === "next" ? nextRun : queue[safeIndex - 1];
        if (item) navigate(item);
      } else if (key === "skip") skipCurrent();
      else if (possible) return;
      else if (key === "save") complete(choice);
      else if (variants.includes(key)) setChoice(key);
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  currentRun.current = run;
  const conflict = run?.queueStatus === "action_conflict";
  const recorded = run && !run.evidenceDisputed ? explicitOutcomeAction(run) : "";
  const verified = run && !possible && !run.evidenceDisputed && !conflict &&
    ["studio_explicit", "sheet_explicit"].includes(run.resultEvidence) &&
    ["winner", "performed_same", "inconclusive"].includes(run.result);
  const variants = run ? reviewVariants(run) : [];
  const gallery = variants.some(key => run.thumbnailPreviews?.[key]);
  const hasShares = variants.some(slot => formatReviewShare(run.watchTimeShare?.[slot]));
  const reported = reportedOutcome(run);
  const timing = run && !possible ? evidenceTiming(run).filter(([name]) => name !== "Observed by detector") : [];

  return (
    <AppShell session={session} active="review">
      <main className="workspace review-workspace rs" aria-busy={busy}>
        <header className="rs-heading">
          <h1><ListChecks size={24}/>Review session</h1>
          <div className="rs-progress">
            <div className="rs-counts">
              <span><b>{queue.length}</b> remaining</span>
              <span><Clock3 size={13}/><b>{deferred.length}</b> skipped</span>
              <span><CheckCircle2 size={13}/><b>{handled}</b> handled</span>
            </div>
            <div className="rs-track" role="progressbar" aria-label="Session progress"
              aria-valuenow={progressPercent} aria-valuetext={`${handled} of ${total} handled`}>
              <span style={{ width: `${progressPercent}%` }} />
            </div>
          </div>
          <div className="rs-tools">
            <button type="button" title="Refresh queue" aria-label="Refresh queue" disabled={busy}
              onClick={() => { setNotice(""); load(); }}>
              <RefreshCw className={loading ? "rs-spin" : ""} size={16} />
            </button>
            <button type="button" title="Restart session" aria-label="Restart session" disabled={busy}
              onClick={resetSession}><RotateCcw size={16} /></button>
          </div>
        </header>

        <div className="rs-toolbar">
          <div className="rs-filter">
            <label htmlFor="rs-channel-filter">Channel</label>
            <div className="rs-scope">
              <select id="rs-channel-filter" value={channel} disabled={busy}
                onChange={(event) => { setChannel(event.target.value); navigate(null); }}>
                <option value="all">All channels</option>
                {channels.map((item) => <option key={item} value={item}>{item}</option>)}
              </select>
              <ChevronDown size={15} aria-hidden="true"/>
            </div>
          </div>
          <div className="rs-filter rs-type-filter">
            <span id="rs-type-label">Test type</span>
            <div className="rs-types" role="group" aria-labelledby="rs-type-label">
              {TYPES.map((type) => (
                <button key={type} type="button" disabled={busy} aria-pressed={testType === type}
                  onClick={() => { if (type !== testType) { setTestType(type); navigate(null); } }}>
                  {type === "title" ? <Type size={15}/> : type === "thumbnail" ? <ImageIcon size={15}/> : null}
                  {TYPE_FILTER_LABELS[type]}
                </button>
              ))}
            </div>
          </div>
          {run ? (
            <nav aria-label="Review queue" className="rs-nav">
              <button type="button" disabled={locked || safeIndex === 0} title="Previous test" aria-label="Previous test"
                onClick={() => navigate(queue[safeIndex - 1])}><ChevronLeft size={18} /></button>
              <span aria-live="polite">{safeIndex + 1} of {queue.length}</span>
              <button type="button" disabled={locked || !nextRun} title="Next test" aria-label="Next test"
                onClick={() => navigate(nextRun)}><ChevronRight size={18} /></button>
            </nav>
          ) : null}
        </div>

        {notice ? <p className="rs-message" role="status">{notice}</p> : null}
        {error ? <div className="rs-message rs-warning" role="alert">
          <AlertTriangle size={17} /><span>{error}</span>
          {!fresh ? <button type="button" disabled={busy} onClick={() => load()}>Retry refresh</button> : null}
        </div> : null}
        {loading && !run ? <div className="rs-empty" role="status">Loading review queue...</div> : null}
        {!busy && fresh && !run ? (
          <section className="rs-empty">
            {deferred.length ? <Clock3 size={28} /> : <CheckCircle2 size={28} />}
            <h2>{deferred.length ? "Only skipped tests remain" : handled ? "Review complete" : "No tests to review"}</h2>
            {deferred.length ? (
              <button type="button" className="rs-primary" onClick={() => restore(deferred)}>Review skipped tests</button>
            ) : channel !== "all" || testType !== "all" ? (
              <button type="button" onClick={() => { setChannel("all"); setTestType("all"); navigate(null); }}>Show all tests</button>
            ) : <a className="rs-link" href="/">Return to Detector</a>}
          </section>
        ) : null}

        {run ? (
          <article className="rs-review" aria-labelledby="rs-title">
            <header className="rs-meta">
              <ReviewChannel run={run} key={reviewChannel(run)}/>
              <span className={"rs-kind rs-" + run.testType + "-test"}>
                {run.testType === "title" ? <Type size={15}/> : run.testType === "thumbnail" ? <ImageIcon size={15}/> : null}
                {run.testType === "unknown" ? "Unknown test type" : `${titleCase(run.testType)} test`}
              </span>
              {!possible && (run.unregistered || run.sourceKind === "app_registry") && <span>Studio only</span>}
              <strong className={`rs-result ${possible || run.evidenceDisputed || conflict ? "rs-warning" :
                verified ? run.result === "inconclusive" ? "rs-warning" : "rs-verified" : ""}`}>
                {possible || run.evidenceDisputed || conflict ? <AlertTriangle size={15} /> : verified ? <CheckCircle2 size={15} /> : null}
                {verified && run.result !== "winner" && <span>{run.resultEvidence === "studio_explicit" ? "Studio" : "Sheet"}</span>}
                {conflict ? "Decision conflict" : reviewResultLabel(run)}
              </strong>
            </header>

            <div className="rs-comparison" key={reviewKey(run)}>
              <section className="rs-video">
                <VideoPreview run={run}/>
                <h2 id="rs-title" aria-live="polite">{videoName(run)}</h2>
                {!possible && <>
                {(run.uncertainVideo || candidateEditor) && <p className="rs-message rs-warning">
                  {candidateEditor ? "The editor link opens the likely video. Verify the test in Studio before saving."
                    : "Studio reported a finish, but the video ID is unverified. Check the exact title in the channel before saving a decision."}
                </p>}
                <dl className="rs-timing">
                  {timing.map(([label, value]) => (
                    <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                  ))}
                </dl>
                <a className="rs-link" ref={studioLink} href={destination} target="_blank" rel="noreferrer"
                  onClick={() => setOpenedStudioRun(reviewKey(run))}>
                  <ExternalLink size={16} />{destination.includes("/channel/") ? "Open channel in Studio" :
                    !destination.includes("/video/") ? "Studio home" : candidateEditor ? "Open candidate video in Studio" :
                    openedStudioRun === reviewKey(run) ? "Reopen video in Studio" : "Open video in Studio"}
                </a>
                {sheetRowUrl(run) ? <a className="rs-link" href={sheetRowUrl(run)} target="_blank" rel="noreferrer">
                  <Table2 size={16} />Open row {run.rowNumber} in the sheet
                </a> : null}
                {sheetRowUrl(run) && (run.reportFinishDate || hasShares) ? <div className="rs-sheet" role="status">
                  <button type="button" disabled={sheet?.busy} onClick={copyResult}><Copy size={14} />Copy result for the sheet</button>
                  {sheet?.pastes ? <p>{sheet.pastes.length === 1 ? `Copied. Check the title in row ${run.rowNumber}, then paste into ${sheet.pastes[0].cell}.` :
                    sheet.pastes.length ? "Check the row’s title, then paste each part:" : "The sheet already has this result."}</p> : null}
                  {sheet?.pastes?.length > 1 ? sheet.pastes.map(paste => <button type="button" key={paste.cell}
                    onClick={() => pasteIntoSheet(paste).catch(() => setSheet({ error: "Could not copy the result. Try again." }))}>
                    {paste.cell}: {paste.text.replaceAll("\t", "  ")}</button>) : null}
                  {sheet?.error ? <p>{sheet.error}</p> : null}
                </div> : null}
                </>}
              </section>

              <section className="rs-choices" aria-label="Review decision">
                {possible ? <CaseDecision key={run.caseRevision} run={run} busy={locked} onResolve={resolveCase}
                  opened={openedStudioRun === reviewKey(run)} onStudioOpen={() => setOpenedStudioRun(reviewKey(run))}/> : <>
                {run.evidenceDisputed || conflict ? (
                  <div className="rs-message rs-warning">
                    <AlertTriangle size={16} />
                    <span>{run.evidenceDisputed ? "Verify the conflicting results in Studio."
                      : `Saved: ${run.latestAction || "unknown"}. ${run.resultEvidence === "studio_explicit" ? "Studio" : "Sheet"}: ${recorded || "check result"}.`}</span>
                    {conflict && recorded ? <button type="button" aria-pressed={choice === recorded} disabled={locked}
                      onClick={() => setChoice(current => current === recorded ? "" : recorded)}>Use {recorded}</button> : null}
                  </div>
                ) : null}
                <div className="rs-choices-title">
                  <h3>{verified && run.resultEvidence === "studio_explicit" &&
                    ["inconclusive", "performed_same"].includes(run.result) ? "Which variant will you use?" : "Record outcome"}</h3>
                  {hasShares ? <span>Watch time share{run.sharesFromStudio ? ", read from Studio" : ""}</span> : null}
                </div>
                <div role="group" aria-label="Select variant" className={`rs-variants${gallery ? " rs-gallery" : ""}`}>
                  {variants.map((slot) => {
                    const preview = run.thumbnailPreviews?.[slot];
                    const share = formatReviewShare(run.watchTimeShare?.[slot]);
                    return (
                      <button key={slot} type="button" className={`rs-variant option-${slot.toLowerCase()}`} disabled={locked}
                        aria-pressed={choice === slot} onClick={() => setChoice(current => current === slot ? "" : slot)}>
                        <b>{slot}</b>
                        {gallery && <VariantPreview key={preview} src={preview} slot={slot}/>}
                        <span>{run.options?.[slot] || (!gallery ? `Variant ${slot}` : "")}</span>
                        {reported === slot && <small>{run.resultEvidence === "studio_explicit" ? "Studio" : "Sheet"}</small>}
                        {share ? <strong>{share}</strong> : null}
                        {choice === slot ? <Check size={17} /> : <i />}
                      </button>
                    );
                  })}
                </div>
                {run.reportShares && !hasShares ? <p className="op-guidance">
                  Watch time share in Studio’s order: {run.reportShares.map(item =>
                    [formatReviewShare(item.share), item.title && `“${item.title}”`].filter(Boolean).join(" ")).join(" · ")}
                </p> : null}
                <OutcomePicker run={run} value={choice} onChange={setChoice} disabled={locked}/>
                {needsManualSwap(run, choice) ? (
                  <div className="rs-message rs-warning" role="status">
                    <AlertTriangle size={16} />
                    <span>YouTube keeps A when it declares no winner. Set {choice} in Studio yourself. History checks {run.testType === "title" ? "that it went live" : "it next to the live thumbnail"}.</span>
                    {run.testType === "title" && run.options?.[choice] ? <button type="button"
                      onClick={() => copy(choice, run.options[choice])}>
                      {copied === choice ? "Copied" : `Copy title ${choice}`}</button> : null}
                  </div>
                ) : null}
                {needsRetest ? (
                  <label className="rs-retest">
                    <input type="checkbox" checked={retestRun === run.testRunId} disabled={locked}
                      onChange={(event) => setRetestRun(event.target.checked ? run.testRunId : "")} />
                    I verified this is a separate retest in Studio.
                  </label>
                ) : null}
                <div className="rs-footer">
                  <button type="button" disabled={locked} onClick={skipCurrent}><SkipForward size={16} />Skip for now</button>
                  <button type="button" className="rs-primary" disabled={disabled || !choice} onClick={() => complete(choice)}>
                    <Check size={17} />{saving && saving !== "UNDO" ? "Saving..." : conflict ? "Save correction" : "Save decision"}
                  </button>
                </div>
                <p className="rs-keys">
                  {[[variants.join(" "), "choose"], ["S", "save"], ["K", "skip"], ["← →", "move"], ["O", "Studio"], ["U", "undo"]]
                    .map(([key, label]) => <span key={label}><kbd>{key}</kbd> {label}</span>)}
                </p>
                </>}
              </section>
            </div>

            {possible ? <footer className="rs-defer">
              <button type="button" disabled={locked} onClick={skipCurrent}><SkipForward size={16} />Skip for now</button>
            </footer> : <footer className="rs-secondary" key={"details:" + reviewKey(run)}>
              <FinishEvidence run={run} compact expandedFacts>
                {run.caseReason && <CaseFacts run={run}/>}
                {run.sheetName && <p>Sheet linked</p>}
              </FinishEvidence>
              {run.caseId && <CaseControls key={run.caseRevision} run={run} onResolve={resolveCase} busy={locked}/>}
            </footer>}
          </article>
        ) : null}

        {undoAction ? (
          <div className="rs-receipt" role="status">
            <span><strong>{undoAction.label || reviewActionLabel(undoAction.action)}</strong> saved for {undoAction.title}</span>
            <button type="button" onClick={undoComplete} disabled={busy}>
              <Undo2 size={16} />{undoAction.busy ? "Undoing..." : "Undo"}
            </button>
          </div>
        ) : null}

        {deferred.length ? (
          <details className="rs-skipped" open={!run || undefined}>
            <summary>Skipped ({deferred.length})</summary>
            {deferred.map((item) => (
              <button key={reviewKey(item)} type="button" disabled={locked} onClick={() => restore([item])}>
                <span><small>{reviewChannel(item)} / {titleCase(item.testType)}</small>{videoName(item)}</span>
                <strong>Restore</strong>
              </button>
            ))}
          </details>
        ) : null}
      </main>
    </AppShell>
  );
}

function ReviewChannel({ run }) {
  const [failed, setFailed] = useState([]);
  const src = [run.channelLogo, run.youtubeChannelThumbnailUrl].find(url => url && !failed.includes(url));
  return <div className="rs-channel">
    {src ? <img src={src} alt="" onError={() => setFailed(previous => [...previous, src])}/> :
      <span>{channelInitials(reviewChannel(run))}</span>}
    <strong>{reviewChannel(run)}</strong>
  </div>;
}

function VideoPreview({ run }) {
  const { src, candidate } = reviewVideoPreview(run) || {};
  const [failed, setFailed] = useState("");
  if (!src || src === failed) return null;
  const image = <img className="rs-thumbnail" src={src}
    alt={candidate ? "Candidate video's thumbnail" : "Current YouTube thumbnail"} onError={() => setFailed(src)}/>;
  return candidate ? <figure className="rs-candidate-preview">{image}<figcaption>Candidate video preview</figcaption></figure> : image;
}

function VariantPreview({ src, slot }) {
  const [failed, setFailed] = useState(false);
  return failed || !src ? <span className="rs-no-preview">Preview unavailable</span> :
    <img src={src} alt={`Thumbnail ${slot}`} onError={() => setFailed(true)}/>;
}

function videoName(run) {
  return run.videoTitle || run.currentYoutubeTitle || run.videoId || run.finishEventText || "Untitled Studio signal";
}

function channelInitials(value) {
  return String(value || "?").split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
}

function titleCase(value) {
  return String(value || "").replace(/_/g, " ").replace(/\b\w/g, (char) => char.toUpperCase());
}
