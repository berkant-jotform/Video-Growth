import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { buildHistoryExport, normalizeHistoryExportRequest } from "../lib/history-export.mjs";
import { historyIntegritySummary } from "../lib/history-export-integrity.mjs";
import { readHistorySnapshot } from "../lib/history-export-repository.js";

const asOf = "2026-12-14T12:00:00.000Z";
const fixture = () => ({
  tests: [{
    testId: "t", videoId: "v", primaryTestRunId: "r", sourceKind: "title", testType: "title",
    result: "performed_same", resultEvidence: "studio_explicit", resultSemanticsVersion: "2.0",
    lifecycleStatus: "finished", highestShareVariant: "B"
  }],
  sourceRecords: [{
    testId: "t", videoId: "v", testRunId: "r", sourceKind: "title", testType: "title",
    startDate: "2026-12-01", channel: "Jotform", status: "watching",
    options: { A: "one", B: "two" }, watchTimeShare: { A: 0.814, B: 0.186 }
  }],
  finishSignals: [{
    testId: "t", videoId: "v", eventId: "e", testRunId: "r", source: "studio_bell",
    result: "performed_same", resultEvidence: "studio_explicit", processingStatus: "matched",
    occurredAt: "2026-12-08T08:00:00Z", observedAt: "2026-12-08T10:00:00Z"
  }],
  actions: []
});
const build = (source, request = {}) => buildHistoryExport({
  source, generatedAtUtc: asOf, request: { rows: "everything", ...request }
});

test("export separates reviewer choices, legacy reason repair, unavailable shares and channel rates", async () => {
  const s = fixture();
  Object.assign(s.tests[0], {result:"inconclusive"});
  Object.assign(s.sourceRecords[0], {watchTimeShare:{A:null,B:"—"},channelId:"channel"});
  Object.assign(s.finishSignals[0], {result:"inconclusive",inconclusiveReason:"insufficient_views",
    rawText:"A/B test inconclusive Example: Not enough views to declare a winner"});
  s.finishSignals.push({...s.finishSignals[0],eventId:"report",source:"studio_page_status",channelId:"channel",
    verifiedStatusElement:true,rawText:"Title test finished. Ran from December 1, 2026 to December 8, 2026. Not enough impressions to declare a winner."});
  s.actions.push({actionId:"decision",testId:"t",action:"NO_CLEAR",createdAt:asOf,
    note:"Review reason: Not enough data\nprivate note"});
  const data = build(s);
  const row = data.datasets.tests[0];
  assert.equal(row.inconclusive_reason,"insufficient_impressions");
  assert.equal(data.datasets.actions[0].review_outcome,"INSUFFICIENT_DATA");
  assert.equal(data.datasets.actions[0].reviewer_note,"");
  assert.ok(data.datasets.variants.every(v=>v.watch_time_share === null));
  assert.deepEqual(data.coverage.sampleSizeByChannel,[{channel:"Jotform",completed:1,insufficient:1,rate:1,
    views:0,impressions:1,data:0,traffic:0}]);
  const {buildHistoryWorkbook} = await import("../lib/history-export-workbook.js");
  const {default:ExcelJS} = await import("exceljs");
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(await buildHistoryWorkbook(data));
  const sheet = book.getWorksheet("Essential Results");
  const cell = name => sheet.getCell(2,sheet.getRow(1).values.indexOf(name)).value;
  assert.equal(cell("Review Decision"),"Not enough data");
  assert.equal(cell("Result Detail"),"Insufficient Impressions");
  assert.ok(!cell("A Share") && cell("A Share") !== 0);
  assert.ok(!cell("B Share") && cell("B Share") !== 0);
  s.sourceRecords[0].startDate = "2026-12-02";
  assert.equal(build(s).datasets.tests[0].inconclusive_reason,"insufficient_views");
});

test("read-only snapshot: no schema initializer, direct stored times, no primary join or implicit notes", async () => {
  const sql = (parts, ...values) => ({ sql: parts.join("?"), values });
  sql.transaction = (queries, opts) => {
    assert.deepEqual(opts, { readOnly: true, isolationLevel: "RepeatableRead" });
    for (const query of queries) assert.match(query.sql, /^\s*SELECT/i);
    assert.doesNotMatch(queries[0].sql, /join/i);
    assert.deepEqual(queries[2].values, [false, false]);
    return [[], [], [], [{ event_id: "e", observed_at: asOf, notification_age: "1 day ago" }], [], [], [], []];
  };
  const { finishSignals } = await readHistorySnapshot(sql, "true");
  assert.equal(finishSignals[0].occurredAt, undefined);
  assert.equal(finishSignals[0].notificationAge, "1 day ago");
});

test("cross-test pointer cannot leak content, stale shares, dates or outcomes into either scope", () => {
  const s = fixture();
  s.sourceRecords.push({ ...s.sourceRecords[0], testRunId: "foreign", testId: "other",
    videoId: "foreign", videoTitle: "foreign title", status: "source_removed" });
  s.tests[0].primaryTestRunId = "foreign";
  s.sourceRecords[0].finishDate = "2026-12-08";
  for (const rows of ["everything", "all_completed"]) {
    const { tests: [row], variants } = build(s, { rows }).datasets;
    assert.equal(row.primary_test_run_id, "r");
    assert.match(row.integrity_flags, /cross_test_primary/);
    assert.equal(row.video_title, "");
    assert.equal(row.highest_share_variant, "A");
    assert.equal(row.finish_date, "2026-12-08");
    assert.equal(JSON.parse(row.source_provenance_json).watchTimeShare, "r");
    assert.deepEqual(variants.map((v) => v.watch_time_share), [0.814, 0.186]);
    assert.ok(!variants.some((v) => v.is_youtube_winner));
  }
});

test("current rows supersede removed ones; conflicting fields are withheld, not averaged", () => {
  const s = fixture();
  const old = s.sourceRecords[0];
  old.status = "source_removed";
  old.finishDate = "2026-12-10";
  const current = { ...old, status: "result_logged", testRunId: "fresh", finishDate: "2026-12-08" };
  s.sourceRecords.push(current);
  assert.equal(build(s).datasets.tests[0].primary_test_run_id, "fresh");
  s.sourceRecords.push({ ...current, testRunId: "competing", finishDate: "2026-12-09",
    watchTimeShare: { A: 0.3, B: 0.7 } });
  const { tests: [row], sourceRecords } = build(s).datasets;
  assert.equal(sourceRecords.length, 3);
  assert.equal(row.finish_date, "");
  assert.equal(row.test_duration_hours, null);
  assert.equal(row.share_present, false);
  assert.match(row.integrity_flags, /conflicting_shares/);
  s.sourceRecords = [old];
  assert.equal(build(s).datasets.tests[0].source_selection, "historical");
});

test("discarded, metadata, cross-video and contradictory events are audit only", () => {
  const s = fixture();
  for (const extra of [{ processingStatus: "superseded" }, { processingStatus: "disqualified" },
    { processingStatus: "unmatched" }, { source: "metadata" }, { videoId: "wrong" }, { ignored: true }]) {
    s.finishSignals.push({ ...s.finishSignals[0], eventId: String(s.finishSignals.length),
      occurredAt: asOf, observedAt: asOf, result: "winner", ...extra });
  }
  const { tests: [t], finishSignals } = build(s).datasets;
  assert.equal(finishSignals.length, 7);
  assert.deepEqual(finishSignals.filter((e) => e.active_for_analysis).map((e) => e.event_id), ["e"]);
  assert.equal(t.finish_signal_at_utc, "2026-12-08T08:00:00.000Z");
  s.finishSignals.push({ ...s.finishSignals[0], eventId: "other", result: "inconclusive" });
  const conflict = build(s);
  assert.equal(conflict.datasets.tests[0].result, "unknown");
  assert.equal(conflict.datasets.tests[0].test_duration_hours, null);
  assert.equal(conflict.coverage.population.strictEligibleN, 0);
  assert.ok(conflict.datasets.finishSignals.every((e) => !e.active_for_analysis));
});

test("relative ages use capture bounds, never exact occurrence, even with rounded days", () => {
  const s = fixture();
  const e = s.finishSignals[0];
  e.notificationAge = { days: 0, label: "2 hours ago" };
  const row = build(s).datasets.tests[0];
  assert.equal(row.finish_signal_at_utc, "");
  assert.equal(row.finish_time_quality, "relative_age");
  assert.equal(row.detection_delay_earliest_hours, 2);
  assert.equal(row.detection_delay_latest_hours, 3);
  assert.equal(row.test_duration_quality, "bounded_relative_age");
  e.notificationAge = "3 days ago";
  const mismatch = build(s).datasets.tests[0];
  assert.match(mismatch.integrity_flags, /age_occurrence_mismatch/);
  assert.equal(mismatch.test_duration_hours, null);
  e.notificationAge = "";
  e.occurredAt = e.observedAt;
  assert.equal(build(s).datasets.tests[0].finish_signal_at_utc, "");
  e.observedAt = e.occurredAt = null;
  assert.equal(build(s).datasets.tests[0].test_duration_hours, null);
});

test("dates and durations reject impossible ordering, missing and future dates and invalid shares", () => {
  const s = fixture();
  s.finishSignals = [];
  const run = s.sourceRecords[0];
  run.finishDate = "2026-11-30";
  run.watchTimeShare = { A: -0.1, B: 1.1 };
  const { tests: [row] } = build(s).datasets;
  assert.equal(row.test_duration_hours, null);
  assert.equal(row.finish_date_quality, "finish_before_start");
  assert.equal(row.share_sum_valid, false);
  assert.equal(row.highest_share_variant, "");
  run.finishDate = "";
  Object.assign(s.tests[0], { lifecycleStatus: "unknown", dataQualityFlag: "missing_finish_evidence" });
  for (const value of ["2001-01-01", "2026-02-30", "2027-01-01", ""]) {
    run.startDate = value;
    const data = build(s);
    assert.equal(data.coverage.population.widerEligibleN, 0);
    assert.equal(data.datasets.tests[0].days_open, null);
    assert.equal(data.preview.dateSpan.start, "");
  }
});

test("Studio-only unknown types survive, orphan outcomes do not count, independent decisions retain event identity", () => {
  const s = fixture();
  Object.assign(s.tests[0], { sourceKind: "app_registry", testType: "" });
  s.sourceRecords = [];
  const completed = build(s, { rows: "all_completed", filters: { testType: "unknown" } });
  assert.equal(completed.datasets.tests[0].test_type, "unknown");
  assert.equal(completed.coverage.population.strictEligibleN, 0);
  s.finishSignals[0].processingStatus = "superseded";
  assert.equal(build(s, { rows: "all_completed" }).datasets.tests.length, 0);
  assert.deepEqual(build(s).coverage.resultDistribution, {});
  s.finishSignals[0].testId = null;
  s.actions.push({ actionId: "a", action: "B", eventId: "e", createdAt: asOf });
  const decision = build(s, { rows: "current_view" }).datasets.tests[0];
  assert.equal(decision.test_id, "finish_event:e");
  assert.equal(decision.operational_decision, "B");
  assert.equal(decision.result, "unknown");
});

test("consent requires literal true; filters bind to one action and invalid scope never widens", () => {
  const s = fixture();
  s.actions = [
    { actionId: "a", testId: "t", action: "A", actorName: "first", note: "hidden", createdAt: "2026-12-10" },
    { actionId: "b", testId: "t", action: "B", actorName: "second", createdAt: "2026-12-11" }
  ];
  for (const value of [false, "false", "true", 1, {}]) {
    assert.equal(build(s, { includeReviewerNotes: value }).datasets.actions[0].reviewer_note, "");
  }
  assert.equal(build(s, { includeReviewerNotes: true }).datasets.actions[0].reviewer_note, "hidden");
  assert.deepEqual(build(s).datasets.actions.map((a) => a.active_for_analysis), [false, true]);
  assert.equal(build(s, { rows: "current_view", filters: { action: "A", search: "second" } }).preview.logicalTests, 0);
  assert.throws(() => normalizeHistoryExportRequest({ rows: "typo" }), { status: 400 });
  assert.throws(() => normalizeHistoryExportRequest({ filters: { testType: "bad" } }), { status: 400 });
});

test("offline CLI compares both scopes by ID without mutating the snapshot or printing private content", () => {
  const s = fixture();
  s.finishSignals[0].processingStatus = "superseded";
  s.finishSignals[0].rawText = "private notification";
  s.actions.push({ actionId: "a", testId: "t", action: "A", note: "private note", createdAt: asOf });
  const original = structuredClone(s);
  const report = historyIntegritySummary(s, asOf);
  assert.deepEqual(s, original);
  const cli = spawnSync(process.execPath, ["lib/history-export-integrity.mjs", "--stdin", asOf],
    { input: JSON.stringify(s), encoding: "utf8", env: {} });
  assert.equal(cli.status, 0, cli.stderr);
  assert.deepEqual(JSON.parse(cli.stdout), report);
  assert.doesNotMatch(cli.stdout, /private/);
  for (const scope of Object.values(report.scopes)) {
    assert.equal(scope.counts.finish_timestamp_changed, 1);
    assert.equal(scope.affected[0].testId, "t");
  }
});
