import { filterQueue, verificationReady } from "./notification-rules.mjs";
import { jobCoverage } from "./channel-receipts.mjs";
import { stoppedCheckOperation } from "./scan-cancellation.mjs";
import { matchesScanFilters } from "./scan-scope.mjs";
import { reviewKey } from "./review-session.mjs";

const activeStatuses = new Set(["queued", "claimed", "running", "cancel_requested"]);

export function studioReceipt(job) {
  const status = job.status;
  const { checked, total: requested, pending, complete } = jobCoverage(job);
  const partial = status !== "completed" || job.partial || !complete;
  const detail = requested ? checked + " of " + requested + " channels verified." : "Channel coverage unverified.";
  if (status === "cancelled" || job.cancelled || job.cancelRequestedAt) {
    return { ok: false, cancelled: true, status: "cancelled", message: "Studio check cancelled." };
  }
  if (status === "failed" || (job.ok === false && status !== "partial") || activeStatuses.has(status)) {
    return { ok: false, status: status || "failed", message: job.error || job.progress?.message || "Studio check not verified." };
  }
  if (partial) {
    return {
      ok: false, partial: true, status: "partial",
      message: "Partial Studio check. " + detail + (pending ? " Delivery still pending." : "")
    };
  }
  return { ok: true, status: "completed", message: job.message || "Studio check completed. " + detail };
}

// A bridge reply is only a wake-up acknowledgement. The stored job is authoritative.
export async function followStudioJob({ jobId, read, wait, onProgress, signal }) {
  let failures = 0;
  let polls = 0;
  while (!signal.aborted) {
    let job;
    try {
      job = await read(jobId);
      if (signal.aborted) throw signal.reason;
      if (job?.jobId !== jobId || !job.status) throw new Error("Unexpected Studio job receipt.");
      failures = 0;
    } catch (error) {
      if (signal.aborted || [401, 403, 404].includes(error.status) || ++failures >= 5) throw error;
      await wait(failures * 2000);
      continue;
    }
    if (!activeStatuses.has(job.status)) {
      if (!["completed", "partial", "cancelled", "failed"].includes(job.status)) throw new Error("Unknown Studio job state.");
      return { ...studioReceipt(job), jobId };
    }
    onProgress?.(job);
    await wait(++polls < 10 ? 2000 : job.status === "queued" ? 10000 : 4000);
  }
  throw signal.reason;
}

export function isDetectorActionable(status) {
  return status === "confirmed_finished" || status === "action_conflict" || status === "possible_finish";
}

function detectorType(run) {
  return ["title", "thumbnail"].includes(run.testType) ? run.testType : "unknown";
}

export function matchesDetectorScope(run, type, filter, fallback) {
  if (type !== "all" && detectorType(run) !== type) return false;
  if (filter === "all") return true;
  if (filter === "actionable") return isDetectorActionable(run.queueStatus);
  if (filter === "possible_finish") return run.queueStatus === filter;
  if (filter === "studio_inbox") return Boolean(run.unregistered || ["app_registry", "studio_signal"].includes(run.sourceKind));
  if (filter === "past_due_check") return run.queueStatus === "past_due_check";
  if (filter === "monitoring") return ["watching", "uncovered"].includes(run.queueStatus);
  return fallback(run, filter);
}

export function notificationDelta(previous, runs, profiles, actorName) {
  const name = actorName?.trim().toLowerCase();
  if (!previous || !name) return [];
  const before = new Map(previous.map(run => [reviewKey(run), run]));
  const candidates = runs.filter(run => {
    const old = before.get(reviewKey(run));
    if (!reviewKey(run) || !isDetectorActionable(run.queueStatus) ||
        (run.caseId && !verificationReady(run))) return false;
    if (old?.queueStatus === run.queueStatus) return Boolean(run.caseId && !verificationReady(old));
    return !run.caseId || run.queueStatus !== "confirmed_finished" ||
      (!old?.firstConfirmedAt && firstConfirmationSince(run, previous.revision));
  }).map(run => ({ ...run, testType: detectorType(run) }));
  const matches = new Map();
  for (const profile of profiles) {
    if (!profile.enabled || profile.displayName?.trim().toLowerCase() !== name) continue;
    for (const run of filterQueue(candidates, profile.rules || {})) matches.set(reviewKey(run), run);
  }
  return [...matches.values()];
}

// Superseded readers follow the newest result, including its failure. Only that
// request can publish a snapshot or release the loading state.
export function createQueueReader() {
  let current;
  let revision = null;
  function read(load, publish) {
    current?.controller.abort();
    const request = { controller: new AbortController() };
    current = request;
    request.promise = Promise.resolve().then(() => load(request.controller.signal)).then((data) => {
      if (current !== request) return current?.promise || { ok: false, cancelled: true };
      const next = data.queueRevision;
      if (Number.isFinite(next) && revision !== null && next < revision) {
        throw new Error("Outdated queue response. Refresh again.");
      }
      publish(data);
      if (Number.isFinite(next)) revision = next;
      return { ok: true, runs: data.runs };
    }).catch((error) => {
      if (current !== request) return current?.promise || { ok: false, cancelled: true };
      return { ok: false, error: error.message || "Queue refresh failed." };
    });
    return request.promise;
  }
  return { read, cancel() { current?.controller.abort(); current = null; } };
}

async function attempt(task, message) {
  try {
    return await task();
  } catch (error) {
    return { ok: false, error: error?.message || message };
  }
}

function firstConfirmationSince(run, revision) {
  return Date.parse(run.firstConfirmedAt) >= (revision || 0);
}

function newlyConfirmed(before, after, channels, testType) {
  if (!Array.isArray(before) || !Array.isArray(after)) return null;
  const filters = { channels: channels.filter(name => name !== "all"), testType: testType === "all" ? "" : testType };
  const keys = rows => new Set(rows.map(reviewKey).filter(Boolean));
  const previous = keys(before.filter(run => run.queueStatus === "confirmed_finished" || run.firstConfirmedAt));
  const current = keys(after.filter(run => run.queueStatus === "confirmed_finished" &&
    (!run.caseId || firstConfirmationSince(run, before.revision)) && matchesScanFilters(run, filters)));
  return [...current].filter(id => !previous.has(id)).length;
}

export async function runFinishCheckWorkflow({
  initialRuns, channels = [], testType = "all",
  checkSignals, refreshQueue, refreshDashboard, publishStudio, onStage = () => {}, shouldStop = () => false
}) {
  let operation = { running: true, extension: "running", refresh: "pending", message: "Checking Studio finish signals..." };
  function stage(patch) {
    operation = { ...operation, ...patch };
    onStage(operation);
  }
  stage({});
  const signals = shouldStop() ? { ok: false, cancelled: true } : attempt(() => checkSignals((job) => {
    if (!shouldStop()) stage({ extensionStatus: job.status, extensionMessage: job.progress?.message || "Waiting for Studio." });
  }), "Studio signal check failed.");
  // With an independent dashboard read, the backend scan need not wait for Chrome.
  // A late receipt only requires another GET, never another full scan.
  let scan;
  let needsLateRead = false;
  let studioSettled = false;
  if (refreshDashboard && !shouldStop()) {
    stage({ refresh: "running" });
    scan = attempt(() => refreshQueue(() => { needsLateRead = !studioSettled; }), "Queue refresh failed.").then((result) => {
      if (!studioSettled && !shouldStop() && !result?.cancelled) {
        needsLateRead = true;
        stage({ refresh: result.ok ? "ok" : "error", message: result.ok
          ? "Queue updated. Waiting for Studio results." : "Queue refresh failed. Waiting for Studio results." });
      }
      return result;
    });
  }
  const extensionResult = await signals;
  studioSettled = true;
  const receipt = extensionResult?.response || extensionResult;
  const cancelled = extensionResult?.cancelled || receipt?.status === "cancelled";
  const partial = extensionResult?.partial || receipt?.status === "partial";
  const ok = extensionResult?.ok && !partial && !cancelled && !extensionResult.queued &&
    !activeStatuses.has(receipt?.status) && receipt?.status !== "failed";
  const extension = ok ? "ok" : "warn";
  const extensionMessage = extensionResult?.message || extensionResult?.error ||
    (partial ? "Partial Studio check." : ok ? "Studio signals checked." : "Live Studio check unavailable.");
  stage({
    extension, extensionMessage,
    extensionStatus: cancelled ? "cancelled" : partial ? "partial" : receipt?.status || (ok ? "completed" : "unavailable"),
    message: extensionMessage
  });
  let refreshResult;
  if (scan) {
    // A preview rebuild can outlast Studio. Publish the signal without waiting
    // for it; the normal queue reader supersedes this read when the scan commits.
    if (publishStudio && !needsLateRead && !shouldStop() && (ok || partial)) {
      void attempt(publishStudio, "Could not read Studio updates.");
    }
    refreshResult = await scan;
    if (!shouldStop() && !refreshResult.cancelled && !cancelled && (needsLateRead || !refreshResult.ok) &&
        (extensionResult?.jobId || ok || partial)) {
      stage({ refresh: "running", message: "Reading the queue after the Studio check..." });
      const dashboard = await attempt(refreshDashboard, "Dashboard refresh failed.");
      if (refreshResult.ok || refreshResult.committed) refreshResult = { ...dashboard, committed: true, payload: refreshResult.payload };
    }
  } else if (!shouldStop() && !cancelled) {
    stage({ refresh: "running" });
    refreshResult = await attempt(refreshQueue, "Queue refresh failed.");
  }
  if (shouldStop() || cancelled || !refreshResult || refreshResult.cancelled) {
    refreshResult ||= { ok: false, cancelled: true };
    const message = extensionResult?.status === "unverified" ? extensionMessage
      : refreshResult.committed || refreshResult.ok ? "Stop requested after the queue scan finished. Saved changes were retained."
        : refreshResult.detached ? "Stop requested. Server scan status is not yet verified." : undefined;
    stage(stoppedCheckOperation({ extension, message }));
  } else {
    const warnings = refreshResult.payload?.warnings?.length || 0;
    const message = refreshResult.ok
      ? warnings ? "Queue updated with warnings. See Activity for next steps." :
        ok ? "Finish signals checked and queue updated." : "Queue updated. " + extensionMessage
      : refreshResult.committed ? "Scan saved, but the dashboard could not reload the queue."
        : "The queue refresh failed. Previous results may be stale.";
    const newlyFinished = refreshResult.ok
      ? newlyConfirmed(initialRuns, refreshResult.runs, channels, testType) : null;
    stage({ running: false, refresh: refreshResult.ok ? "ok" : "error", warnings, newlyFinished,
      message: newlyFinished === null ? message :
        `${newlyFinished} new confirmation${newlyFinished === 1 ? "" : "s"} in the checked scope. ${message}` });
  }
  return { extensionResult, refreshResult, operation };
}
