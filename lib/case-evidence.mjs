import { eventOccurrenceWindow } from "./finish-events.mjs";
import { istanbulDay } from "./manual-checks.mjs";
import { isActionConflict } from "./queue-status.mjs";
import { classifySheetResult, resultDisplayLabel } from "./result-semantics.mjs";

const terminal = new Set(["sheet_marked_done", "result_logged", "winner_found", "no_clear"]);
const types = { title: "title", thumbnail: "thumbnail" };
const unique = values => [...new Set(values.filter(Boolean))];
const newest = (a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
  || String(a.testRunId).localeCompare(String(b.testRunId));

function dates(rows, field) {
  return unique(rows.map(row => istanbulDay(row[field])).filter(day => day >= "2005-01-01")).sort();
}

function resultLabel(result) {
  if (result.result === "winner") return result.explicitWinnerVariant ? "Winner " + result.explicitWinnerVariant : "Winner not named";
  if (result.result === "inconclusive" && !result.inconclusiveReason) return "No clear winner";
  return resultDisplayLabel(result.result, result);
}

function sheetEvidence(row) {
  const evidence = row.sheetResult || classifySheetResult({ shares: row.sheetShares });
  return evidence.resultEvidence === "sheet_explicit" ? evidence : null;
}

// Source copies may lack fields. Never cross a logical test boundary, combine
// different snapshots' share columns, or pick a date by array position.
function attempt(rows) {
  rows.sort(newest);
  const row = rows[0];
  const starts = dates(rows, "startDate");
  const ends = dates(rows, "finishDate");
  const startDate = starts.length === 1 ? starts[0] : "";
  const finishDate = ends.length === 1 ? ends[0] : "";
  const decisions = rows.map(r => r.reviewerDecision).filter(Boolean)
    .sort((a,b) => Date.parse(b.at) - Date.parse(a.at));
  const decision = decisions[0] || null;
  const result = sheetEvidence(row);
  const outcomes = unique(rows.map(sheetEvidence).filter(Boolean).map(resultLabel));
  const sheetClosed = terminal.has(row.status);
  const problems = [];
  if (starts.length > 1 || ends.length > 1 || (startDate && finishDate && startDate > finishDate)) {
    problems.push("Conflicting dates. Starts: " + (starts.join(", ") || "unknown") + "; ends: " + (ends.join(", ") || "unknown") + ".");
  }
  if (outcomes.length > 1) problems.push("Sheet copies disagree: " + outcomes.join(" / ") + ".");
  if (rows.some(r => terminal.has(r.status) !== sheetClosed)) problems.push("Sheet copies disagree about completion.");
  if (unique(rows.map(r => r.videoId)).length > 1 || unique(rows.map(r => r.testType)).length > 1) {
    problems.push("Sheet copies identify different videos or test types.");
  }
  if (decision && result && isActionConflict({ latestAction: decision.action, ...result })) {
    problems.push("The saved choice differs from the sheet winner.");
  }
  const variants = [];
  for (const key of ["A","B","C"]) {
    const share = row.sheetShares?.[key];
    const percent = Number.isFinite(share) && share >= 0 && share <= 1 ? (share * 100).toFixed(2) + "%" : "";
    const title = row.testType === "title" && typeof row.options?.[key] === "string" ? row.options[key] : "";
    if (percent || title) variants.push({ key, title, percent });
  }
  return {
    testType: row.testType, videoId: row.videoId, startDate, finishDate, decision, variants, problems,
    sheetName: row.sheetName, rowNumber: row.rowNumber, sheetDone: row.status === "sheet_marked_done",
    result: result?.result || "", winner: result?.explicitWinnerVariant || "", reason: result?.inconclusiveReason || "",
    sheetLabel: result ? resultLabel(result) : "No explicit result",
    closed: rows.some(r => r.reviewedAt || r.reviewerDecision || terminal.has(r.status))
  };
}

function agrees(test, signal) {
  if (!test.result || test.result !== signal.result) return false;
  if (test.result === "winner") return !test.winner || !signal.explicitWinnerVariant || test.winner === signal.explicitWinnerVariant;
  if (test.result === "inconclusive") return !test.reason || !signal.inconclusiveReason || test.reason === signal.inconclusiveReason;
  return test.result === "performed_same";
}

export function caseEvidence(choices, signal, target, retest) {
  const groups = new Map();
  for (const row of choices) {
    const key = row.testId || row.testRunId;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const tests = [...groups.values()].map(attempt);
  const range = eventOccurrenceWindow(signal);
  const from = istanbulDay(range.earliest);
  const until = istanbulDay(range.latest);
  const matches = tests.filter(t => from && t.finishDate >= from && t.finishDate <= until && agrees(t,signal));
  const supported = matches.length === 1 && matches[0];
  let reason;
  let action = "Open Studio";
  if (tests.some(t => t.problems.length)) {
    reason = "The saved records disagree. Check the original result in Studio before choosing an action.";
  } else if (retest) {
    reason = "This could be a later test. Compare the Studio dates with the earlier decision before recording a new finish.";
  } else if (!target || !tests.length || tests.some(t => t.videoId !== target)) {
    reason = "No single video and test can be verified. Check the notification and video before dismissing it.";
  } else if (!tests.every(t => t.closed)) {
    reason = "At least one test has no recorded completion. Check whether it ended or is still running.";
  } else if (supported && types[supported.testType]) {
    supported.bestFit = true;
    action = "Already handled";
    reason = "The " + types[supported.testType] + " test ended within the notification window and its sheet result agrees with Studio. " +
      (tests.length === 1 ? "This test is closed." : "All listed tests are closed.") +
      " Dismiss only if you did not start another test.";
  } else {
    reason = "The listed tests are closed, but the dates and results do not identify one match. Check for a later test in Studio.";
  }
  const current = target && choices.filter(c => c.videoId === target && c.currentYoutubeTitle).sort(newest)[0];
  return { tests, advice: { action, reason, from, until, estimated: range.precision !== "exact",
    studioResult: signal.resultEvidence === "studio_explicit" ? resultLabel(signal) : "",
    currentTitle: current?.currentYoutubeTitle || "" } };
}
