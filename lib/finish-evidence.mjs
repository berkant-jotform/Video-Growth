import { reviewTiming } from "./review-session.mjs";
import { resultDisplayLabel } from "./result-semantics.mjs";

const sources = new Map([
  ["studio_bell", "Studio notification"],
  ["notification_row", "Studio notification row"],
  ["studio_accessibility_label", "Studio notification (accessibility label)"],
  ["studio_page_status", "Studio edit page status"],
  ["visible_text_block", "Visible Studio text"],
  ["detector_modal", "Detector entry"],
  ["manual_bell_text", "Manually entered Studio notification"],
  ["metadata", "Public YouTube metadata"]
]);

const matches = new Map([
  ["video_id", "Video ID"],
  ["title_channel", "Title and channel"],
  ["title_channel_alias", "Title and channel alias"],
  ["title_channel_id", "Title and channel ID"],
  ["manual", "Manual match"],
  ["metadata_exact", "Metadata match"],
  ["app_registry", "Studio-only record"],
  ["unmatched", "No unique match"],
  ["ambiguous", "Multiple possible matches"]
]);

function matchLabel(value) {
  if (!value) return "Not recorded";
  const method = String(value).replace(/^(rematch|revalidated)_/, "");
  const key = method.replace(/^youtube_search_/, "");
  const label = matches.get(key) || key.replaceAll("_", " ");
  return [method !== value && (String(value).startsWith("rematch_") ? "Rematched" : "Revalidated"),
    method !== key && "YouTube search", label].filter(Boolean).join(" / ");
}

function origin(run) {
  if (run.unregistered || run.sourceKind === "studio_signal") return "Studio signal without a unique test match";
  if (run.sourceKind === "app_registry") return "Studio only (app registry)";
  const sheet = run.sourceKind === "title" ? "Title sheet" : run.sourceKind === "thumbnail" ? "Thumbnail sheet" : "";
  const row = Number(run.rowNumber);
  return [sheet, run.sheetName, Number.isInteger(row) && row > 0 && `Row ${row}`].filter(Boolean).join(" / ") || "Not recorded";
}

export function resultSource(run) {
  if (run.resultEvidence === "studio_explicit") return "Studio";
  if (run.resultEvidence === "sheet_explicit") return "Sheet";
  return "";
}

export function evidenceResultLabel(run) {
  if (run.evidenceDisputed) return "Conflicting results";
  if (run.result !== "winner") return resultDisplayLabel(run.result, run);
  const source = run.resultEvidence === "studio_explicit" ? "YouTube" : resultSource(run) || "Reported";
  return [source, "winner", run.explicitWinnerVariant].filter(Boolean).join(" ");
}

function explanation(run, source) {
  if (run.queueStatus === "possible_finish") return "This signal does not yet confirm which test finished.";
  if (run.evidenceDisputed) return "Studio reports disagree. The result is unresolved; verify it in Studio.";
  if (run.queueStatus === "action_conflict") {
    return `Saved decision: ${run.latestAction || "unknown"}. ${resultSource(run) || "Recorded"} winner ${run.explicitWinnerVariant || "unspecified"}. The conflict is unresolved.`;
  }
  if (run.resultEvidence === "inferred_legacy") return "An older record suggests this outcome. No explicit result confirms it.";
  if (resultSource(run) && run.result && run.result !== "unknown") {
    const from = resultSource(run) === "Sheet" ? "The sheet" : "Studio";
    if (run.result === "winner") return run.explicitWinnerVariant
      ? `${from} names variant ${run.explicitWinnerVariant} as the winner.`
      : `${from} reports a winner without naming the variant.`;
    if (run.result === "performed_same") return `${from} reports similar performance across variants.`;
    return `${from} reports: ${evidenceResultLabel(run)}.`;
  }
  if (source === "metadata" || run.queueStatus === "applied_change_observed") {
    const variant = run.youtubeAppliedVariant || String(run.finishEventOutcome).match(/^applied_([abc])$/i)?.[1]?.toUpperCase();
    return `${variant ? `Variant ${variant} was observed` : "A change was observed"} on YouTube. That does not establish a winner.`;
  }
  if (run.highestShareVariant) return `${run.highestShareVariant} has the highest watch-time share. Share alone does not establish a winner.`;
  if (run.queueStatus === "confirmed_finished") return "The test finished, but no explicit result is recorded.";
  if (run.status === "sheet_marked_done") return "The sheet marks the test done without an explicit result.";
  if (run.queueStatus === "past_due_check") return "The test age triggered a check. It does not confirm a finish.";
  return "No explicit result is recorded.";
}

// Never substitute an effective deadline or a detector read for a finish date.
export function evidenceTiming(run) {
  const source = run.finishEventValid !== false && run.finishEventSource;
  const observed = source && run.finishEventAt;
  const occurred = source && source !== "metadata" && run.finishEventOccurredAt;
  const facts = reviewTiming({ startDate: run.startDate, finishDate: run.finishDate });
  if (run.queueStatus === "possible_finish" && run.recommendation?.from) {
    const { from, until, estimated } = run.recommendation;
    facts.push([estimated ? "Estimated Studio window" : "Studio signal", from === until ? from : from + " to " + until]);
  } else if (source && run.reportFinishDate) {
    facts.push(...reviewTiming({ finishEventSource:source, reportFinishDate:run.reportFinishDate }));
  } else if (occurred && (run.finishEventNotificationAge || Date.parse(occurred) !== Date.parse(observed))) {
    const timing = reviewTiming({
      finishEventSource: source, finishEventOccurredAt: occurred,
      finishEventNotificationAge: run.finishEventNotificationAge
    });
    facts.push(...(run.queueStatus === "possible_finish"
      ? timing.map(([label, date]) => [label.replace("Studio finish", "Studio signal"), date]) : timing));
  }
  if (observed) {
    const date = new Date(observed);
    if (date.getUTCFullYear() >= 2005) facts.push(["Observed by detector", date.toLocaleString("en-US", {
      month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit"
    })]);
  }
  return facts;
}

export function finishEvidence(run) {
  const source = run.finishEventValid === false ? "" : run.finishEventSource;
  const warning = Boolean(run.evidenceDisputed || run.queueStatus === "action_conflict" || run.queueStatus === "possible_finish");
  const facts = [["Origin", origin(run)]];
  if (source) facts.push(["Signal", sources.get(source) || String(source).replaceAll("_", " ")]);
  if (source || run.unregistered) {
    facts.push(["Match basis", run.unregistered ? "No unique match" : matchLabel(run.matchedConfidence)]);
  }
  const confidence = run.queueStatus === "possible_finish" ? "Unconfirmed match" : run.evidenceDisputed ? "Unresolved" :
    run.resultEvidence === "inferred_legacy" ? "Legacy inference" :
    resultSource(run) && run.result && run.result !== "unknown" ? `Explicit ${resultSource(run)} result` :
    source === "metadata" ? "Observation only" : "No explicit result";
  facts.push(["Result confidence", confidence]);
  return {
    warning, facts, reason: explanation(run, source),
    quote: source && typeof run.finishEventText === "string" ? run.finishEventText.trim() : ""
  };
}
