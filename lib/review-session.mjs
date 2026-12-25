import { canonicalChannelName, compareChannels } from "./channels.mjs";
import { displayInconclusiveReason, highestShareDescription, resultDisplayLabel } from "./result-semantics.mjs";

const REVIEW_STATUSES = new Set(["action_conflict", "confirmed_finished", "possible_finish"]);
const TYPE_ORDER = ["thumbnail", "title", "unknown"];
export const REVIEW_TYPES = ["all", "title", "thumbnail", "unknown"];

export const VERIFICATION_WAIT_MS = 5 * 60000;

export function verificationRefreshAt(run) {
  if (run?.queueStatus !== "possible_finish" || run.verificationStatus !== "pending") return Infinity;
  const observed = Date.parse(run.firstObservedAt);
  return Number.isFinite(observed) ? observed + VERIFICATION_WAIT_MS : Infinity;
}

export function reviewType(run) {
  return TYPE_ORDER.includes(run.testType) ? run.testType : "unknown";
}

export function reviewKey(run) {
  if (run?.caseId) return `case:${run.caseId}`;
  return run?.testId ? `test:${run.testId}` : run?.testRunId || "";
}

export function reviewChannel(run) {
  return canonicalChannelName(run.channel) || canonicalChannelName(run.youtubeChannelTitle) || "Unknown channel";
}

function matchesScope(run, { channel = "all", testType = "all" }) {
  return (channel === "all" || reviewChannel(run) === channel) &&
    (testType === "all" || reviewType(run) === testType);
}

// Sheet dates have no time zone. A fetch timestamp is never a finish date.
export function reviewTiming(run) {
  const facts = [];
  function add(label, value, dateOnly = false) {
    if (!value) return;
    const time = new Date(dateOnly ? value + "T00:00:00Z" : value);
    if (!Number.isFinite(time.valueOf()) || time.getUTCFullYear() < 2005) return;
    if (dateOnly && time.toISOString().slice(0, 10) !== value) return;
    const options = dateOnly ? { timeZone: "UTC" } : { hour: "numeric", minute: "2-digit" };
    facts.push([label, time.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", ...options })]);
  }
  add("Started", run.startDate, true);
  if (run.finishEventValid !== false && run.finishEventSource && run.finishEventSource !== "metadata") {
    if (run.reportFinishDate) {
      add("Studio finish", run.reportFinishDate, true);
    } else if (run.finishEventOccurredAt) {
      add(run.finishEventNotificationAge ? "Estimated Studio finish" : "Studio finish", run.finishEventOccurredAt);
    } else {
      add("Seen by detector", run.finishEventAt);
    }
  }
  add("Sheet finish", run.finishDate, true);
  return facts;
}

export function initialReviewChannel(search, saved = "") {
  const channel = new URLSearchParams(search).get("channel")?.trim() || saved || "all";
  if (channel === "Unknown channel") return channel;
  return canonicalChannelName(channel) || channel;
}

export function initialReviewType(search, saved = "") {
  const params = new URLSearchParams(search);
  const type = params.get("testType") ?? (params.has("channel") ? "all" : saved);
  return REVIEW_TYPES.includes(type) ? type : "all";
}

export function reviewHref(channel, testType) {
  return "/review?" + new URLSearchParams({ channel: channel || "all", testType: testType || "all" });
}

function compareRuns(left, right) {
  return Number(reviewChannel(right) === "Jotform") - Number(reviewChannel(left) === "Jotform") ||
    statusRank(left.queueStatus) - statusRank(right.queueStatus) ||
    compareChannels(reviewChannel(left), reviewChannel(right)) ||
    TYPE_ORDER.indexOf(reviewType(left)) - TYPE_ORDER.indexOf(reviewType(right)) ||
    signalTime(right) - signalTime(left) || reviewKey(left).localeCompare(reviewKey(right));
}

// Scope first, then choose one row per test, prioritizing actionable work.
export function scopedTests(runs, scope = {}) {
  const byKey = new Map();
  for (const run of runs) {
    if ((!run.testRunId && !run.caseId) || !matchesScope(run, scope)) continue;
    const key = reviewKey(run);
    const previous = byKey.get(key);
    if (!previous || (statusRank(run.queueStatus) - statusRank(previous.queueStatus) ||
        compareRuns(run, previous)) < 0) byKey.set(key, run);
  }
  return [...byKey.values()];
}

export function buildReviewQueue(runs = [], { channel = "all", testType = "all", skippedIds = [] } = {}) {
  const skipped = new Set(skippedIds);
  return scopedTests(runs, { channel, testType })
    .filter((run) => REVIEW_STATUSES.has(run.queueStatus) && !skipped.has(run.testRunId))
    .sort(compareRuns);
}

export function reviewSession(runs, scope, skippedKeys, handledRuns) {
  const skipped = new Set(skippedKeys);
  const queue = [];
  const deferred = [];
  const open = new Set(buildReviewQueue(runs).map(reviewKey));
  for (const item of buildReviewQueue(runs, scope)) {
    const key = reviewKey(item);
    (skipped.has(key) ? deferred : queue).push(item);
  }
  const handled = new Set(handledRuns.filter((item) => !open.has(reviewKey(item)) && matchesScope(item, scope)).map(reviewKey)).size;
  return { queue, deferred, handled, total: queue.length + deferred.length + handled };
}

// Keep the selected test across reordering. When it disappears, prefer its
// next surviving neighbor, then the closest earlier test.
export function reviewCursor(queue, previous, selected) {
  const available = new Set(queue.map(reviewKey));
  if (available.has(selected)) return selected;
  const index = previous.findIndex((item) => reviewKey(item) === selected);
  if (index >= 0) {
    const neighbors = [...previous.slice(index + 1), ...previous.slice(0, index).reverse()];
    const next = neighbors.find((item) => available.has(reviewKey(item)));
    if (next) return reviewKey(next);
  }
  return reviewKey(queue[0]);
}

export function reviewVariants(run) {
  const hasC = run.configuredVariantCount === 3 || run.unregistered || run.sourceKind === "app_registry" || run.options?.C ||
    run.thumbnailPreviews?.C || formatReviewShare(run.watchTimeShare?.C) || run.explicitWinnerVariant === "C";
  return hasC ? ["A", "B", "C"] : ["A", "B"];
}

export function reviewOutcomeGuidance(run, variants) {
  if (run?.queueStatus !== "confirmed_finished" || run.evidenceDisputed ||
      run.resultEvidence !== "studio_explicit" || run.result !== "inconclusive") return "";
  const reason = displayInconclusiveReason(run);
  if (/^insufficient_(views|impressions|data|traffic)$/.test(reason)) {
    return "A is the usual choice. Pick B if you prefer it. Studio’s result stays on record either way.";
  }
  if (reason) return "";
  const slots = variants || reviewVariants(run);
  if (slots.length < 2) return "";
  const shares = slots.map(slot => [slot, run.watchTimeShare?.[slot]]);
  if (!shares.every(([, value]) => Number.isFinite(value) && value >= 0 && value <= 1) ||
      Math.abs(shares.reduce((sum, [, value]) => sum + value, 0) - 1) > 0.01) return "";
  shares.sort((a, b) => b[1] - a[1]);
  const [[slot, top], [, next]] = shares;
  if (formatReviewShare(top) === formatReviewShare(next)) return "";
  return `Consider ${slot}: highest watch-time share (${formatReviewShare(top)}). YouTube did not declare a winner.`;
}

// YouTube keeps the first option when it declares no winner, so this choice changes nothing by itself.
export function needsManualSwap(run, choice) {
  return ["B", "C"].includes(choice) && run?.youtubeAppliedVariant !== choice &&
    !(run?.result === "winner" && run.explicitWinnerVariant === choice) &&
    !(run?.testType === "title" && run.options?.[choice] && run.options[choice].trim() === String(run.currentYoutubeTitle || "").trim());
}

const SHORTCUTS = { a: "A", b: "B", c: "C", s: "save", k: "skip", o: "studio", u: "undo", arrowleft: "previous", arrowright: "next" };
export function reviewShortcut(event) {
  if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey ||
      event.target?.closest?.("input, select, textarea, [contenteditable], dialog")) return "";
  return SHORTCUTS[String(event.key).toLowerCase()] || "";
}

export function reviewVideoPreview(run) {
  if (run.currentYoutubeThumbnailUrl) {
    return { src: run.currentYoutubeThumbnailUrl, candidate: false };
  }
  return run.verificationVideoId && (!run.videoId || run.videoId === run.verificationVideoId) && run.inspectionThumbnailUrl
    ? { src: run.inspectionThumbnailUrl, candidate: true }
    : null;
}

export function retainedReviewSkips(previous, updated, skipped) {
  const before = new Map(buildReviewQueue(previous).map((item) => [reviewKey(item), item]));
  const open = new Map(buildReviewQueue(updated).map((item) => [reviewKey(item), item]));
  return skipped.filter((key) => {
    const next = open.get(key);
    const old = before.get(key);
    return next && old && next.caseRevision === old.caseRevision && next.latestActionId === old.latestActionId &&
      next.queueStatus === old.queueStatus && next.evidenceDisputed === old.evidenceDisputed;
  });
}

export function reviewResultLabel(run) {
  if (run.queueStatus === "possible_finish") return run.possibleRetest ? "Possible retest" : "Possible finish";
  if (run.evidenceDisputed) return "Conflicting results";
  if (run.result === "winner") {
    const source = run.resultEvidence === "sheet_explicit" ? "Sheet winner" :
      run.resultEvidence === "studio_explicit" ? "YouTube winner" : "Reported winner";
    return run.explicitWinnerVariant ? `${source} ${run.explicitWinnerVariant}` : source;
  }
  if (run.result && run.result !== "unknown") return resultDisplayLabel(run.result, run);
  if (run.highestShareVariant) return highestShareDescription(run.highestShareVariant);
  return run.queueStatus === "action_conflict" ? "Action conflict" : "Confirmed finished";
}

export function formatReviewShare(value) {
  if (value == null || String(value).trim() === "") return "";
  const share = Number(value);
  if (!Number.isFinite(share) || share < 0 || share > 1) return "";
  return `${(share * 100).toFixed(1)}%`;
}

function statusRank(value) {
  return value === "action_conflict" ? 0 : value === "confirmed_finished" ? 1 : value === "possible_finish" ? 2 : 3;
}

function signalTime(run) {
  const value = run.firstConfirmedAt || run.firstObservedAt || run.finishEventOccurredAt || run.finishEventAt || run.effectiveFinishDate || run.finishDate || run.startDate;
  const parsed = value ? new Date(value).valueOf() : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}
