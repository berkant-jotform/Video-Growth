// node lib/history-export-integrity.mjs --stdin [as-of ISO] < snapshot.json
// node lib/history-export-integrity.mjs --database [as-of ISO]  (explicit DATABASE_URL)
import { pathToFileURL } from "node:url";
import { text } from "node:stream/consumers";
import { buildHistoryExport } from "./history-export.mjs";
import { iso, dayMs } from "./history-export-time.mjs";

function group(items) {
  const result = new Map();
  for (const item of items) {
    if (!result.has(item.testId)) result.set(item.testId, []);
    result.get(item.testId).push(item);
  }
  return result;
}

// Replay the old priority and label calculation only for the comparison.
// Never invent a missing observation time or read a foreign primary's data.
function priorFinish(events) {
  const candidates = events.filter((e) => e.source !== "metadata" &&
    (["winner", "performed_same", "inconclusive", "cancelled"].includes(e.result) ||
      e.resultEvidence === "studio_explicit")).map((e) => {
    const age = String(e.notificationAge?.label || e.notificationAge || "")
      .match(/^(\d+)\s+(minute|hour|day|week|month)s?\s+ago$/i);
    const unit = { minute: 60000, hour: 3600000, day: dayMs, week: 7 * dayMs, month: 30 * dayMs };
    const time = age && e.observedAt
      ? iso(Date.parse(e.observedAt) - Number(age[1]) * unit[age[2].toLowerCase()])
      : iso(e.occurredAt || e.observedAt);
    return { id: e.eventId, time, explicit: ["studio_explicit", "sheet_explicit"].includes(e.resultEvidence) };
  });
  return candidates.sort((a, b) => Number(b.explicit) - Number(a.explicit) ||
    b.time.localeCompare(a.time))[0];
}

function priorDuration(run, finish) {
  if (!run || !run.startDate || run.startDate < "2005-02-14") return null;
  const start = Date.parse(run.startDate);
  const end = Date.parse(finish || run.finishDate);
  if (!Number.isFinite(start + end) || end < Date.parse("2005-02-14")) return null;
  const low = Math.max(0, end - start - dayMs);
  const high = Math.max(0, end - start + (finish ? 0 : dayMs));
  return Math.round((low + high) / 7200000 * 10000) / 10000;
}

const shares = (values) => ["A", "B", "C"].map((slot) =>
  Number.isFinite(values?.[slot]) ? values[slot] : null);

export function historyIntegritySummary(source, generatedAtUtc = new Date().toISOString()) {
  if (!Array.isArray(source.tests) || !iso(generatedAtUtc)) throw new Error("Invalid snapshot or as-of time.");
  const registry = new Map(source.tests.map((t) => [t.testId, t]));
  const runs = new Map((source.sourceRecords || []).map((r) => [r.testRunId, r]));
  const records = group(source.sourceRecords || []);
  const events = group(source.finishSignals || []);
  const actions = group(source.actions || []);
  const scopes = {};
  for (const rows of ["everything", "all_completed"]) {
    const { datasets, coverage } = buildHistoryExport({ source, request: { rows }, generatedAtUtc });
    const priorIds = new Set(source.tests.filter((t) => rows === "everything" ||
      t.lifecycleStatus === "finished" || actions.get(t.testId)?.some((a) => !a.eventId && !a.undoneAt))
      .map((t) => t.testId));
    const after = new Map(datasets.tests.map((t) => [t.test_id, t]));
    const variants = new Map();
    for (const v of datasets.variants) {
      if (!variants.has(v.test_id)) variants.set(v.test_id, {});
      variants.get(v.test_id)[v.variant_slot] = v.watch_time_share;
    }
    const affected = [];
    const counts = {};
    for (const id of new Set([...priorIds, ...after.keys()])) {
      const current = after.get(id);
      const pointer = registry.get(id)?.primaryTestRunId;
      const primary = runs.get(pointer);
      const run = primary?.testId === id ? primary : null;
      const previous = priorFinish(events.get(id) || []);
      const flags = new Set(current?.integrity_flags.split(";").filter(Boolean));
      if (current) {
        for (const quality of [current.start_date_quality, current.finish_date_quality]) {
          if (["invalid_pre_youtube", "invalid_calendar", "future_date"].includes(quality)) flags.add(quality);
        }
        if (["invalid_sum", "out_of_range"].includes(current.share_quality)) flags.add(current.share_quality);
      }
      if (!priorIds.has(id)) flags.add("entered_scope");
      if (!current) flags.add("left_scope");
      if (current && priorIds.has(id)) {
        if (JSON.stringify(shares(run?.watchTimeShare)) !== JSON.stringify(shares(variants.get(id)))) {
          flags.add("shares_changed");
        }
        if ((run?.finishDate || "") !== current.finish_date) flags.add("sheet_finish_changed");
        if ((previous?.time || "") !== current.finish_signal_at_utc) flags.add("finish_timestamp_changed");
        if (Math.abs(Date.parse(previous?.time) - Date.parse(current.finish_signal_at_utc)) > dayMs) {
          flags.add("shift_over_24h");
        }
        if (previous?.time && !current.finish_signal_at_utc) flags.add("exact_timestamp_removed");
        if (priorDuration(run, previous?.time) !== current.test_duration_hours) flags.add("duration_changed");
      }
      if (!flags.size) continue;
      for (const flag of flags) counts[flag] = (counts[flag] || 0) + 1;
      affected.push({
        testId: id, storedPrimary: pointer || "", selectedRun: current?.primary_test_run_id || "",
        fieldSources: JSON.parse(current?.source_provenance_json || "{}"),
        runIds: (records.get(id) || []).map((r) => r.testRunId),
        actionIds: (actions.get(id) || []).map((a) => a.actionId),
        previousSignal: previous?.id || "", selectedSignal: current?.finish_signal_event_id || "",
        eventIds: (events.get(id) || []).map((e) => e.eventId), flags: [...flags]
      });
    }
    scopes[rows] = {
      previousCount: priorIds.size, reconciledCount: after.size, affectedCount: affected.length,
      coverage: coverage.population, counts, affected
    };
  }
  return {
    dryRun: true, generatedAtUtc, scopes,
    unassignedRuns: [...runs.values()].filter((r) => !registry.has(r.testId)).map((r) => r.testRunId),
    unassignedSignals: (source.finishSignals || []).filter((e) => !registry.has(e.testId)).map((e) => e.eventId),
    unassignedActions: (source.actions || []).filter((a) => !registry.has(a.testId)).map((a) => a.actionId)
  };
}

async function main([mode, asOf]) {
  let source;
  if (mode === "--stdin") source = JSON.parse(await text(process.stdin));
  else if (mode === "--database") {
    const { loadHistoryExportSource } = await import("./history-export-repository.js");
    source = await loadHistoryExportSource({ skipSchema: true });
  } else throw new Error("Expected --stdin or --database.");
  console.log(JSON.stringify(historyIntegritySummary(source, asOf), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(() => {
    console.error("Dry run failed. Check --stdin (snapshot JSON) or --database (DATABASE_URL), schema and as-of ISO.");
    process.exitCode = 1;
  });
}
