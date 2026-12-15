import { isDetectorActionable } from "./finish-check-workflow.mjs";
import { istanbulDay } from "./manual-checks.mjs";

export { HISTORICAL_MANUAL_DAYS, istanbulDay, manualCheckView } from "./manual-checks.mjs";

function signalDay(run, includeSeen) {
  if (run.firstConfirmedAt || (run.caseId && isDetectorActionable(run.queueStatus))) {
    return istanbulDay(run.firstConfirmedAt || (includeSeen && run.firstObservedAt) || "");
  }
  if (run.finishEventValid !== false && run.finishEventSource !== "metadata") {
    const occurred = istanbulDay(run.finishEventOccurredAt);
    if (occurred) return occurred;
    if (includeSeen && run.finishEventAt) {
      const seen = istanbulDay(run.finishEventAt);
      if (seen) return seen;
    }
  }
  return istanbulDay(run.finishDate || run.effectiveFinishDate);
}

export function countNewToday(runs, today) {
  return runs.filter(run => run.queueStatus !== "possible_finish" && isDetectorActionable(run.queueStatus) &&
    signalDay(run, false) === today).length;
}

export function matchesFinishWindow(run, windowValue, today) {
  if (windowValue === "all") return true;
  const day = signalDay(run, true);
  if (windowValue === "missing") return !day;
  if (!day) return false;
  const days = (Date.parse(today) - Date.parse(day)) / 86400000;
  return windowValue === "older" ? days >= 30 : days >= 0 && days < Number(windowValue);
}
