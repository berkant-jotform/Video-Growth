import { canonicalChannelName, compareChannels } from "./channels.mjs";
import { highestShareDescription, resultDisplayLabel } from "./result-semantics.mjs";

const REVIEW_STATUSES = new Set(["action_conflict", "confirmed_finished"]);
const TYPE_ORDER = ["thumbnail", "title", "unknown"];

export function reviewKey(run) {
  return run?.testId ? `test:${run.testId}` : run?.testRunId || "";
}

export function reviewChannel(run) {
  return canonicalChannelName(run.channel) || canonicalChannelName(run.youtubeChannelTitle) || "Unknown channel";
}

function matchesScope(run, { channel = "all", testType = "all" }) {
  return (channel === "all" || reviewChannel(run) === channel) &&
    (testType === "all" || (run.testType || "unknown") === testType);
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
    if (run.finishEventOccurredAt) {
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
  return canonicalChannelName(channel) || channel;
}

export function buildReviewQueue(runs = [], { channel = "all", testType = "all", skippedIds = [] } = {}) {
  const skipped = new Set(skippedIds);
  return runs
    .filter((run) => run.testRunId && REVIEW_STATUSES.has(run.queueStatus))
    .filter((run) => matchesScope(run, { channel, testType }))
    .filter((run) => !skipped.has(run.testRunId))
    .sort((left, right) => {
      const statusDifference = statusRank(left.queueStatus) - statusRank(right.queueStatus);
      if (statusDifference) return statusDifference;
      const channelDifference = compareChannels(reviewChannel(left), reviewChannel(right));
      if (channelDifference) return channelDifference;
      const typeDifference = TYPE_ORDER.indexOf(left.testType || "unknown") - TYPE_ORDER.indexOf(right.testType || "unknown");
      return typeDifference || signalTime(right) - signalTime(left) || left.testRunId.localeCompare(right.testRunId);
    });
}

export function reviewSession(runs, scope, skippedKeys, handledRuns) {
  const skipped = new Set(skippedKeys);
  const queue = [];
  const deferred = [];
  const open = new Set();
  for (const item of buildReviewQueue(runs)) {
    const key = reviewKey(item);
    if (open.has(key)) continue;
    open.add(key);
    if (matchesScope(item, scope)) (skipped.has(key) ? deferred : queue).push(item);
  }
  const handled = handledRuns.filter((item) => !open.has(reviewKey(item)) && matchesScope(item, scope)).length;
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
  const hasC = run.unregistered || run.sourceKind === "app_registry" || run.options?.C ||
    run.thumbnailPreviews?.C || formatReviewShare(run.watchTimeShare?.C) || run.explicitWinnerVariant === "C";
  return hasC ? ["A", "B", "C"] : ["A", "B"];
}

export function retainedReviewSkips(previous, updated, skipped) {
  const before = new Map(previous.map((item) => [reviewKey(item), item]));
  const open = new Map(buildReviewQueue(updated).reverse().map((item) => [reviewKey(item), item]));
  return skipped.filter((key) => {
    const next = open.get(key);
    const old = before.get(key);
    return next && old && next.latestActionId === old.latestActionId &&
      next.queueStatus === old.queueStatus && next.evidenceDisputed === old.evidenceDisputed;
  });
}

export function reviewResultLabel(run) {
  if (run.evidenceDisputed) return "Conflicting results";
  if (run.result === "winner") {
    const source = run.resultEvidence === "sheet_explicit" ? "Sheet winner" :
      run.resultEvidence === "studio_explicit" ? "YouTube winner" : "Reported winner";
    return run.explicitWinnerVariant ? `${source} ${run.explicitWinnerVariant}` : source;
  }
  if (run.result && run.result !== "unknown") return resultDisplayLabel(run.result);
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
  return value === "action_conflict" ? 0 : 1;
}

function signalTime(run) {
  const value = run.finishEventOccurredAt || run.finishEventAt || run.effectiveFinishDate || run.finishDate || run.startDate;
  const parsed = value ? new Date(value).valueOf() : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}
