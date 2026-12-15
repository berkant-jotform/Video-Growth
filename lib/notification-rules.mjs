import { istanbulDay, manualCheckView } from "./manual-checks.mjs";

export const deliveryModes = ["daily", "immediate", "both"];

export function verificationReady(run) {
  if (run.cancelled || run.ignored || run.action || run.latestActionId || run.latestAction ||
      run.caseResolutionId || run.repair || run.backfill ||
      run.alertEligible === false || run.actionable === false) return false;
  if (["pending", "running", "cancelled"].includes(run.verificationStatus)) return false;
  if (run.queueStatus !== "possible_finish") return true;
  return ["verified", "inconclusive", "unresolved", "failed", "timeout", "timed_out",
    "unavailable"].includes(run.verificationStatus);
}

export function filterQueue(queue, rule = {}) {
  const today = istanbulDay(new Date());
  const channels = normalizeSet(rule.channels);
  const testTypes = normalizeSet(rule.testTypes);
  const statuses = normalizeSet(rule.statuses);
  return queue.filter((run) => {
    if (channels.size && (!normalize(run.channel) || ["unknown", "unknown source", "unknown channel"].includes(normalize(run.channel)) ||
        !channels.has(normalize(run.channel)))) return false;
    if (testTypes.size && !testTypes.has(normalize(run.testType))) return false;
    const status = manualCheckView(run, today) || run.queueStatus || run.status;
    if (statuses.size && !statuses.has(normalize(status))) return false;
    return true;
  });
}

export function emailSubject(summary, profile) {
  const actionCount = Number(summary?.confirmedFinished || 0) + Number(summary?.appliedChangeObserved || 0);
  const prefix = profile?.displayName ? `YouTube A/B Tests for ${profile.displayName}` : "YouTube A/B Tests";
  if (summary?.possibleFinishes) return `${prefix}: ${summary.confirmedFinished || 0} confirmed, ${summary.possibleFinishes} possible`;
  if (!actionCount && summary?.alreadyAlerted) return `${prefix}: ${summary.alreadyAlerted} previously alerted`;
  if (actionCount) return `${prefix}: ${actionCount} ready to check`;
  if (summary?.pastDueCheck) return `${prefix}: ${summary.pastDueCheck} manual checks`;
  if (summary?.historicalManual) return `${prefix}: ${summary.historicalManual} historical checks`;
  return `${prefix}: no urgent finished tests`;
}

function normalizeSet(items = []) {
  return new Set((items || []).map(normalize).filter(Boolean));
}

function normalize(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
