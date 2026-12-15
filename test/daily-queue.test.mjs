import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { countNewToday, istanbulDay, matchesFinishWindow } from "../lib/detector-dates.mjs";
import { matchesDetectorSearch } from "../lib/detector-filters.mjs";
import { filterHistoryItems } from "../lib/history-filters.mjs";
import { evidenceResultLabel, resultSource } from "../lib/finish-evidence.mjs";
import { matchesDetectorScope, isDetectorActionable } from "../lib/finish-check-workflow.mjs";
import { highestShareDescription, resultDisplayLabel } from "../lib/result-semantics.mjs";
import {
  initialReviewChannel, initialReviewType, reviewHref, reviewSession, reviewVariants, scopedTests
} from "../lib/review-session.mjs";

const detector = await readFile(new URL("../components/DetectorPage.jsx", import.meta.url), "utf8");
const { matchesQueueView, quickActionOptions } = vm.runInNewContext(
  detector.slice(detector.indexOf("function matchesQueueView("), detector.indexOf("function suggestRunsForEvent(")) +
  detector.slice(detector.indexOf("function cardResult("), detector.indexOf("function quickActionLabel(")) +
  "\n({ matchesQueueView, quickActionOptions })",
  { matchesDetectorScope, isActionableQueueStatus: isDetectorActionable, reviewVariants,
    resultSource, evidenceResultLabel, highestShareDescription, resultDisplayLabel }
);

const base = { queueStatus: "confirmed_finished", channel: "Apps", testType: "title",
  testId: "logical", testRunId: "original", result: "unknown", finishDate: "2026-12-15" };

test("Result unknown includes confirmed and Studio-only unknowns, not ongoing or disputed tests", () => {
  const studio = { ...base, unregistered: true, sourceKind: "studio_signal" };
  const rows = [base, studio, { ...base, result: "winner" }, { ...studio, result: "inconclusive" },
    { ...base, evidenceDisputed: true }, { ...base, queueStatus: "watching" }];
  assert.deepEqual(rows.filter(row => matchesQueueView(row, "unknown_result")), [base, studio]);
});

test("linked channel and type override saved filters, direct review preserves preferences", () => {
  for (const type of ["all", "title", "thumbnail", "unknown"]) {
    const query = new URL(reviewHref("AI Agents Podcast", type), "https://example.invalid").search;
    assert.equal(initialReviewChannel(query, "Apps"), "AI Agents Podcast");
    assert.equal(initialReviewType(query, "thumbnail"), type);
  }
  assert.equal(initialReviewType("?channel=Apps", "thumbnail"), "all");
  assert.equal(initialReviewType("", "thumbnail"), "thumbnail");
  assert.equal(initialReviewType("?testType=typo", "title"), "all");
  const channel = initialReviewChannel("?channel=Unknown+channel");
  assert.equal(reviewSession([{ ...base, channel: "" }], { channel }, [], []).total, 1);
});

test("dashboard and review choose the same logical targets regardless of row order", () => {
  const conflict = { ...base, testRunId: "conflict", queueStatus: "action_conflict", explicitWinnerVariant: "C" };
  const other = { ...base, channel: "", youtubeChannelTitle: "Jotform Apps Channel",
    testId: "other", testRunId: "other", testType: "other" };
  const rows = [base, conflict, other, { ...base, testRunId: "copy", queueStatus: "watching" },
    { ...base, testId: "watch", testRunId: "watch", queueStatus: "watching" },
    { ...base, testRunId: "thumb", testType: "thumbnail" }];
  for (const input of [rows, [...rows].reverse()]) {
    for (const [testType, expected] of [["all", [conflict, other]], ["title", [conflict]],
      ["unknown", [other]], ["thumbnail", [rows[5]]]]) {
      const scope = { channel: "Apps", testType };
      const active = scopedTests(input, scope);
      const ready = active.filter(run => matchesQueueView(run, "actionable"));
      const session = reviewSession(input, scope, [], []);
      assert.deepEqual(session.queue, expected);
      assert.deepEqual(new Set(ready), new Set(expected));
      assert.equal(countNewToday(active, "2026-12-15"), session.total);
    }
    assert.equal(scopedTests(input).length, 3);
  }
  assert.equal(reviewSession([], {}, [], [base, conflict]).handled, 1);
});

test("quick actions agree with review variants including standalone C and blank shares", () => {
  for (const run of [{ unregistered: true }, { sourceKind: "app_registry" }, { explicitWinnerVariant: "C" },
    { watchTimeShare: { C: 0 } }, { watchTimeShare: { C: "" } }]) {
    assert.deepEqual([...quickActionOptions(run)], [...reviewVariants(run), "NO_CLEAR"]);
  }
});

test("Istanbul windows cover exactly N calendar days, including today with no gap at 30", () => {
  const today = istanbulDay("2026-12-14T21:00:00Z");
  assert.equal(today, "2026-12-15");
  const rows = Array.from({ length: 32 }, (_, age) => ({
    finishEventOccurredAt: new Date(Date.UTC(2026, 11, 14 - age, 22, 30)).toISOString()
  }));
  for (const n of [7, 14, 30]) {
    assert.deepEqual(rows.filter(run => matchesFinishWindow(run, String(n), today)), rows.slice(0, n));
  }
  assert.deepEqual(rows.filter(run => matchesFinishWindow(run, "older", today)), rows.slice(30));
  assert.equal(matchesFinishWindow({ finishDate: "2026-12-16" }, "7", today), false);
  assert.equal(matchesFinishWindow({ finishDate: "invalid" }, "missing", today), true);
  const seen = { ...base, finishDate: "", finishEventAt: rows[0].finishEventOccurredAt };
  assert.equal(matchesFinishWindow(seen, "7", today), true);
  assert.equal(countNewToday([base, seen, { ...base, ...rows[0] },
    { ...base, finishEventOccurredAt: "2026-12-14T20:59:59Z" }], today), 2);
});

test("Detector and History preserve Unicode, case-sensitive IDs, and punctuation", () => {
  const rows = [
    { videoId: "Abc-def1234", videoTitle: "フォーム İstanbul" },
    { videoId: "Abc_def1234", videoTitle: "Café integrations Jotform2026" },
    { videoId: "abc-def1234", videoTitle: "Контакт" }
  ];
  for (const [query, expected] of [["フォーム", [rows[0]]], ["不存在", []], ["istanbul", [rows[0]]],
    ["Cafe\u0301", [rows[1]]], ["Jotform2026", [rows[1]]], ["КОНТАКТ", [rows[2]]], ["???", []],
    ...rows.map(row => [" " + row.videoId + " ", [row]])]) {
    assert.deepEqual(rows.filter(row => matchesDetectorSearch(row, "", query)), expected);
    assert.deepEqual(filterHistoryItems(rows, { search: query }), expected);
  }
});
