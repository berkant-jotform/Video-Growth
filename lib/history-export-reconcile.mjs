import { canonicalChannelName } from "./channels.mjs";
import { formatDateOnly } from "./date-only.mjs";
import { classifySheetResult, classifyStudioResult, explicitFinishEventTestType, RESULT_SEMANTICS_VERSION } from "./result-semantics.mjs";
import { verifiedStatusRange } from "./finish-events.mjs";
import { dateQuality, resolveTiming } from "./history-export-time.mjs";

const slots = ["A", "B", "C"];
const terminal = new Set(["winner", "performed_same", "inconclusive", "cancelled"]);
export const appManaged = (kind) => ["app", "app_registry", "studio", "studio_only"].includes(kind);
const type = (value) => ["title", "thumbnail"].includes(value) ? value : "unknown";
const differs = (a, b) => Boolean(a && b && a !== b);
const distinct = (values) => [...new Set(values.filter(Boolean))];
const byTest = (items) => {
  const groups = new Map();
  for (const item of items) {
    if (!groups.has(item.testId)) groups.set(item.testId, []);
    groups.get(item.testId).push(item);
  }
  return groups;
};

function compatible(test, record) {
  return !differs(test.videoId, record.videoId) &&
    !(type(test.testType) !== "unknown" && type(record.testType) !== "unknown" &&
      test.testType !== record.testType) &&
    !differs(test.channelId, record.channelId);
}

export function eligibleHistorySource(test, record) {
  return compatible(test, record) && !record.ignored &&
    !["ignore", "excluded", "quarantined", "disqualified"].includes(record.sourceTabMode) &&
    !["quarantined", "disqualified"].includes(record.status);
}

function resolveRows(logical, records, runMap, issues) {
  const pointer = runMap.get(logical.primaryTestRunId);
  if (!pointer) issues.push("missing_primary");
  else if (pointer.testId !== logical.testId) issues.push("cross_test_primary");
  else if (!compatible(logical, pointer)) issues.push("incompatible_primary");
  else if (pointer.status === "source_removed") issues.push("removed_primary");

  const eligible = records.filter((r) => eligibleHistorySource(logical, r));
  if (eligible.length < records.length) issues.push("excluded_source");
  const current = eligible.filter((r) => r.status !== "source_removed" && r.sourceTabMode !== "archive");
  const historical = !current.length;
  const pool = historical ? eligible : current;
  const sheets = pool.filter((r) => !appManaged(r.sourceKind));
  const candidates = sheets.length ? sheets : historical ? [] : pool;
  const seen = (r) => Date.parse(r.seenAt) || 0;
  const newest = Math.max(0, ...candidates.map(seen));
  const rows = candidates.filter((r) => seen(r) === newest)
    .sort((a, b) => Object.values(b.watchTimeShare || {}).filter(Number.isFinite).length -
      Object.values(a.watchTimeShare || {}).filter(Number.isFinite).length ||
      Number(Boolean(b.finishDate)) - Number(Boolean(a.finishDate)) ||
      (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
      a.testRunId.localeCompare(b.testRunId));
  if (distinct(rows.map((r) => r.videoId)).length > 1 ||
      distinct(rows.map((r) => r.channelId)).length > 1 ||
      distinct(rows.map((r) => r.testType).filter((v) => type(v) !== "unknown")).length > 1) {
    issues.push("conflicting_source_identity");
    rows.length = 0;
  }
  const row = rows[0];
  const test = {
    ...logical, storedPrimary: logical.primaryTestRunId, primaryTestRunId: row?.testRunId || "",
    sourceSelection: !row ? "none" : historical ? "historical" : "current",
    sourceKind: row?.sourceKind === "sheet" ? logical.sourceKind : row?.sourceKind || logical.sourceKind,
    testType: type(logical.testType || row?.testType),
    videoId: logical.videoId || row?.videoId, channelId: row?.channelId,
    sourceRows: rows, provenance: {}, issues
  };
  if (row && historical) issues.push("historical_source_only");
  if (row && row !== pointer) issues.push("primary_reselected");
  if (!row && !logical.independent) issues.push("no_usable_source");

  // Older callers supply a prejoined primary and only a thin audit record.
  // Never inherit joined fields after a pointer change or a failed identity check.
  const thin = row && row === pointer && rows.every((r) => !("options" in r) && !("watchTimeShare" in r));
  for (const field of ["channel", "videoTitle", "currentYoutubeTitle", "possibleRetest", "driftedAt", "driftReason"]) {
    test[field] = row?.[field] ?? (thin || logical.independent ? logical[field] : "");
  }
  for (const field of ["startDate", "finishDate"]) {
    const dated = rows.filter((r) => r[field]);
    const conflict = distinct(dated.map((r) => formatDateOnly(r[field]))).length > 1;
    if (conflict) issues.push(field === "startDate" ? "conflicting_starts" : "conflicting_finishes");
    test[field] = conflict ? "" : thin && field in logical ? logical[field] : dated[0]?.[field] || "";
    if (test[field]) test.provenance[field] = thin ? row.testRunId : dated[0].testRunId;
  }
  for (const field of ["watchTimeShare", "options", "thumbnailPreviews"]) {
    const filled = (value) => field === "watchTimeShare" ? Number.isFinite(value) : Boolean(value);
    const populated = (r) => slots.filter((key) => filled(r[field]?.[key]));
    const ranked = rows.filter((r) => populated(r).length)
      .sort((a, b) => populated(b).length - populated(a).length);
    const best = ranked[0];
    // Never splice partial distributions across runs, even if their sum would be 1.
    const conflict = ranked.some((r) => populated(r).some((key) =>
      JSON.stringify(r[field][key]) !== JSON.stringify(best[field][key])));
    if (conflict) issues.push(field === "watchTimeShare" ? "conflicting_shares" : "conflicting_" + field);
    test[field] = thin ? logical[field] || {} : conflict ? {} : best?.[field] || {};
    if (Object.keys(test[field]).length) test.provenance[field] = thin ? row.testRunId : best.testRunId;
  }
  if (issues.includes("conflicting_options")) {
    test.watchTimeShare = {};
    delete test.provenance.watchTimeShare;
  }
  return test;
}

function resolveResult(test, events) {
  const sheetResults = test.sourceRows.flatMap((row) => {
    if (appManaged(row.sourceKind)) return [];
    const result = row.resultEvidence === "sheet_explicit" ? row :
      classifySheetResult({ shares: row.watchTimeShare });
    return terminal.has(result.result) ? [{ ...result, testRunId: row.testRunId }] : [];
  });
  const explicit = [...events.filter((event) => terminal.has(event.result)), ...sheetResults];
  const outcomes = distinct(explicit.map((item) => item.result));
  const winners = distinct(explicit.map((item) => item.explicitWinnerVariant).filter((v) => slots.includes(v)));
  const conflict = outcomes.length > 1 || winners.length > 1;
  if (conflict) test.issues.push("conflicting_results");
  const evidence = conflict ? null : explicit[0];
  const result = evidence?.result || (test.result === "running" && test.sourceRows.length ? "running" : "unknown");
  if (test.result && test.result !== result) test.issues.push("stored_result_mismatch");
  const applied = distinct(events.map((item) => item.youtubeAppliedVariant).filter((v) => slots.includes(v)));
  if (applied.length > 1) test.issues.push("conflicting_applied_variants");
  const reason = events.find(item => item.reportRange && item.result === "inconclusive") ||
    explicit.find(item => item.inconclusiveReason);
  const sheetDone = test.sourceRows.some((r) => !appManaged(r.sourceKind) &&
    ["sheet_marked_done", "result_logged", "result_entered", "winner_found", "no_clear"].includes(r.status));
  const historicalFinish = test.lifecycleStatus === "finished" && test.sourceRows.length &&
    !appManaged(test.sourceKind) && (!test.discardedOnly || test.timing.finish ||
      Object.values(test.watchTimeShare).some(Number.isFinite));
  const finished = Boolean(events.length || sheetResults.length || sheetDone || historicalFinish);
  if (finished !== (test.lifecycleStatus === "finished")) test.issues.push("lifecycle_mismatch");
  Object.assign(test, {
    storedResult: test.result, storedLifecycle: test.lifecycleStatus,
    lifecycleStatus: finished ? "finished" : test.lifecycleStatus === "finished" ? "unknown" : test.lifecycleStatus,
    dataQualityFlag: finished && /^missing_.*finish_evidence$/.test(test.dataQualityFlag) ? "" : test.dataQualityFlag,
    result, resultEvidence: evidence?.resultEvidence || "unknown",
    resultSourceId: evidence?.eventId || evidence?.testRunId || "",
    explicitWinnerVariant: result === "winner" ? winners[0] || "" : "",
    youtubeAppliedVariant: !conflict && applied.length === 1 ? applied[0] : "",
    inconclusiveReason: result === "inconclusive" ? reason?.inconclusiveReason || "" : "",
    inconclusiveReasonEvidence: result === "inconclusive" && reason?.inconclusiveReason ? reason.resultEvidence : ""
  });
}

export function reconcileHistory(source, asOf) {
  const tests = [...(source.tests || [])];
  const records = source.sourceRecords || [];
  const runMap = new Map(records.map((r) => [r.testRunId, r]));
  const actions = (source.actions || []).map((item) => ({ ...item, effective: false }));
  const finishSignals = (source.finishSignals || []).map(item => {
    const event = { ...item, testType: explicitFinishEventTestType(item), active: false };
    if (item.resultEvidence === "studio_explicit" && item.result === "inconclusive") {
      const parsed = classifyStudioResult(item.rawText);
      if (parsed.result === "inconclusive") {
        event.inconclusiveReason = parsed.inconclusiveReason;
        event.inconclusiveReasonEvidence = parsed.inconclusiveReasonEvidence;
      }
    }
    return event;
  });
  const signals = new Map(finishSignals.map((item) => [item.eventId, item]));
  // A decision on an unlinked Studio notification has no persisted logical ID.
  // Preserve its event identity without attaching it to a video-based guess.
  for (const action of actions) {
    const event = signals.get(action.eventId);
    if (!event || action.testId) continue;
    if (!event.testId) {
      event.testId = "finish_event:" + event.eventId;
      tests.push({
        testId: event.testId, independent: true, videoId: event.videoId, videoTitle: event.videoTitle,
        channel: event.channel, testType: type(event.testType), sourceKind: "app_registry",
        resultSemanticsVersion: RESULT_SEMANTICS_VERSION
      });
    }
    action.testId = event.testId;
  }
  const runs = byTest(records);
  const decisions = byTest(actions);
  const signalsByTest = byTest(finishSignals);
  const resolved = tests.map((logical) => {
    const issues = [];
    const test = resolveRows(logical, runs.get(logical.testId) || [], runMap, issues);
    if (test.independent) issues.push("independent_studio_decision");
    if (test.testType === "unknown") issues.push("unknown_test_type");
    const linked = signalsByTest.get(test.testId) || [];
    const events = linked.filter((event) => {
      if (test.independent || event.processingStatus !== "matched" || event.ignored || !event.source ||
          event.source === "metadata" ||
          !(event.resultEvidence === "studio_explicit" && terminal.has(event.result) ||
          /^test finished\.\s*ran from .{8,180}? to .{8,180}?\.$/i.test(event.rawText || ""))) return false;
      const run = runMap.get(event.testRunId);
      const range = verifiedStatusRange(event);
      if (range && terminal.has(event.result)) {
        if (!test.videoId || test.videoId !== event.videoId || !test.channelId || test.channelId !== event.channelId ||
            event.testType !== test.testType || range.startDate !== formatDateOnly(test.startDate) ||
            (test.finishDate && range.finishDate !== formatDateOnly(test.finishDate))) {
          issues.push("incompatible_signal");
          return false;
        }
        event.reportRange = range;
      }
      if ((run && (run.testId !== test.testId || run.ignored || !compatible(test, run))) ||
          !compatible(test, event) || (event.channel && test.channel && !(event.channelId && test.channelId) &&
            canonicalChannelName(event.channel) !== canonicalChannelName(test.channel)) ||
          Date.parse(event.observedAt) > Date.parse(asOf)) {
        issues.push("incompatible_signal");
        return false;
      }
      return true;
    });
    for (const event of events) event.active = true;
    test.timing = resolveTiming(test, linked, asOf);
    const verified = events.filter((event) => event.active).sort((a,b) =>
      Number(Boolean(b.reportRange)) - Number(Boolean(a.reportRange)));
    test.discardedOnly = !verified.length && logical.resultEvidence === "studio_explicit";
    resolveResult(test, verified);
    if (issues.includes("conflicting_results")) {
      for (const event of verified) event.active = false;
      test.timing = resolveTiming(test, linked, asOf);
    }
    if (!test.channel) test.channel = verified[0]?.channel || "";
    if (!test.videoTitle) test.videoTitle = verified[0]?.videoTitle || "";
    const active = (decisions.get(test.testId) || []).filter((action) => {
      if (action.undoneAt) return false;
      const run = runMap.get(action.testRunId);
      if (run && run.testId !== test.testId) {
        issues.push("cross_test_action");
        return false;
      }
      return true;
    }).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      String(b.actionId).localeCompare(String(a.actionId)));
    if (active.length > 1) issues.push("multiple_active_actions");
    if (active[0]) active[0].effective = true;
    test.operationalDecision = active[0]?.action || "";
    if (logical.operationalDecision && logical.operationalDecision !== test.operationalDecision) {
      issues.push("decision_mismatch");
    }
    if (!test.sourceRows.length && !verified.length && !active.length) issues.push("orphan_history");
    test.previousTestId = "";
    return test;
  });

  const previous = new Map();
  for (const test of [...resolved].sort((a, b) =>
    formatDateOnly(a.startDate).localeCompare(formatDateOnly(b.startDate)) ||
    (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0) || a.testId.localeCompare(b.testId))) {
    if (!test.videoId || dateQuality(formatDateOnly(test.startDate), asOf) !== "source_date" ||
        test.testType === "unknown") continue;
    const key = [test.videoId, test.testType].join(":");
    test.previousTestId = previous.get(key) || "";
    previous.set(key, test.testId);
  }
  return { ...source, tests: resolved, actions, finishSignals };
}
