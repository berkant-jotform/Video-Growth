import assert from "node:assert/strict";
import { test } from "node:test";
import { dedupeQueueRuns } from "../lib/queue-dedupe.mjs";

const base = {
  videoId: "video-1",
  testType: "title",
  startDate: "2026-07-01",
  optionFingerprint: "options-1",
  queueStatus: "confirmed_finished",
  options: { A: "One", B: "Two" },
  troubles: []
};

test("collapses the same logical run copied across workbook sources", () => {
  const result = dedupeQueueRuns([
    { ...base, testRunId: "main", spreadsheetId: "main-book", sheetName: "AI Agents", rowNumber: 4 },
    { ...base, testRunId: "linked", spreadsheetId: "linked-book", sheetName: "AI Agents", rowNumber: 9 }
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].duplicateCount, 1);
  assert.equal(result[0].duplicateSources.length, 2);
  assert.equal(result[0].possibleRetest, false);
});

test("preserves real retests when date or options change", () => {
  const result = dedupeQueueRuns([
    { ...base, testRunId: "first", spreadsheetId: "main", sheetName: "Jotform", rowNumber: 4 },
    { ...base, testRunId: "later", spreadsheetId: "main", sheetName: "Jotform", rowNumber: 14, startDate: "2026-07-08" },
    { ...base, testRunId: "new-options", spreadsheetId: "linked", sheetName: "Jotform", rowNumber: 20, optionFingerprint: "options-2" }
  ]);
  assert.equal(result.length, 3);
  assert.equal(result.every((run) => run.possibleRetest), true);
});

test("collapses separate rows from the same source tab when material identity is identical", () => {
  const result = dedupeQueueRuns([
    { ...base, testRunId: "row-4", spreadsheetId: "main", sheetName: "Jotform", rowNumber: 4 },
    { ...base, testRunId: "row-5", spreadsheetId: "main", sheetName: "Jotform", rowNumber: 5 }
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].duplicateCount, 1);
});

test("collapses stale IDs for the exact same source row", () => {
  const result = dedupeQueueRuns([
    { ...base, testRunId: "old-id", spreadsheetId: "main", sheetName: "Apps", rowNumber: 56 },
    { ...base, testRunId: "current-id", spreadsheetId: "main", sheetName: "Apps", rowNumber: 56, finishEventId: "event-1" }
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].testRunId, "current-id");
  assert.equal(result[0].duplicateCount, 1);
});

test("keeps the most actionable duplicate as the visible card", () => {
  const result = dedupeQueueRuns([
    { ...base, testRunId: "watching", spreadsheetId: "main", sheetName: "Apps", rowNumber: 4, queueStatus: "watching" },
    { ...base, testRunId: "confirmed", spreadsheetId: "linked", sheetName: "Apps", rowNumber: 7, finishEventId: "event-1" }
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].testRunId, "confirmed");
  assert.equal(result[0].finishEventId, "event-1");
});

test("keeps distinct registry finish events for the same video visible", () => {
  const result = dedupeQueueRuns([
    {
      ...base,
      testRunId: "app-old",
      sourceKind: "app_registry",
      spreadsheetId: "",
      sheetName: "App registry",
      rowNumber: 0,
      startDate: "",
      optionFingerprint: "",
      finishEventId: "event-old"
    },
    {
      ...base,
      testRunId: "app-new",
      sourceKind: "app_registry",
      spreadsheetId: "",
      sheetName: "App registry",
      rowNumber: 0,
      startDate: "",
      optionFingerprint: "",
      finishEventId: "event-new",
      finishEventAt: "2026-07-10T12:00:00Z"
    }
  ]);
  assert.deepEqual(result.map((row) => row.finishEventId), ["event-old", "event-new"]);
  assert.ok(result.every((row) => !row.possibleRetest && !row.duplicateCount));
});

test("registry dedupe requires shared occurrence evidence and compatible identities", () => {
  const app = { ...base, sourceKind: "app_registry", testRunId: "first" };
  const other = { ...app, testRunId: "second" };
  assert.equal(dedupeQueueRuns([app, other]).length, 2);
  const same = { occurrenceId: "bell-1", finishEventId: "one", testId: "test-one" };
  for (const change of [{ occurrenceId: "bell-2" }, { testId: "test-two" },
    { finishEventId: "two" }, { videoId: "other" }, { testType: "thumbnail" }]) {
    assert.equal(dedupeQueueRuns([{ ...app, ...same }, { ...other, ...same, ...change }]).length, 2);
  }
  assert.equal(dedupeQueueRuns([{ ...app, ...same }, { ...other, ...same }]).length, 1);
});

test("app-managed signals do not make a sheet run look like a retest", () => {
  const result = dedupeQueueRuns([
    { ...base, testRunId: "sheet", sourceKind: "title", spreadsheetId: "main", sheetName: "Jotform", rowNumber: 4 },
    {
      ...base,
      testRunId: "app",
      sourceKind: "app_registry",
      spreadsheetId: "",
      sheetName: "App registry",
      rowNumber: 0,
      startDate: "",
      optionFingerprint: ""
    }
  ]);
  assert.equal(result.find((run) => run.testRunId === "sheet").possibleRetest, false);
  assert.equal(result.find((run) => run.testRunId === "app").possibleRetest, false);
});

test("merges a title-only app signal after YouTube later resolves its video ID", () => {
  const result = dedupeQueueRuns([
    {
      ...base,
      testRunId: "title-only",
      finishEventId: "shared",
      videoId: "",
      videoTitle: "Introducing Jotform AI App Builder",
      channel: "Jotform",
      sourceKind: "app_registry",
      startDate: "",
      optionFingerprint: ""
    },
    {
      ...base,
      testRunId: "resolved",
      finishEventId: "shared",
      videoId: "resolved-video",
      videoTitle: "Introducing Jotform AI App Builder",
      channel: "Jotform",
      sourceKind: "app_registry",
      startDate: "",
      optionFingerprint: ""
    }
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].videoId, "resolved-video");
  assert.equal(result[0].possibleRetest, false);
});

test("merges app signals when current YouTube metadata improves the stored title", () => {
  const result = dedupeQueueRuns([
    {
      ...base,
      testRunId: "resolved",
      finishEventId: "shared",
      videoId: "resolved-video",
      videoTitle: "Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder",
      currentYoutubeTitle: "June 2026 | Announcing Jotform AI App Builder",
      channel: "Jotform",
      sourceKind: "app_registry",
      startDate: "",
      optionFingerprint: ""
    },
    {
      ...base,
      testRunId: "legacy-title",
      finishEventId: "shared",
      videoId: "",
      videoTitle: "Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder",
      currentYoutubeTitle: "",
      channel: "Unknown source",
      sourceKind: "app_registry",
      startDate: "",
      optionFingerprint: ""
    }
  ]);
  assert.equal(result.length, 1);
  assert.equal(result[0].possibleRetest, false);
});

test("never merges conflicting channel IDs even with shared registry evidence", () => {
  const title = "Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder";
  const result = dedupeQueueRuns([
    {
      ...base,
      testRunId: "resolved",
      videoId: "resolved-video",
      videoTitle: title,
      currentYoutubeTitle: title,
      channel: "Jotform",
      youtubeChannelId: "actual-channel",
      finishEventId: "shared",
      sourceKind: "app_registry",
      startDate: "",
      optionFingerprint: ""
    },
    {
      ...base,
      testRunId: "unknown",
      videoId: "",
      videoTitle: title,
      currentYoutubeTitle: title,
      channel: "Unknown source",
      youtubeChannelId: "stale-watcher-id",
      finishEventId: "shared",
      sourceKind: "app_registry",
      startDate: "",
      optionFingerprint: ""
    }
  ]);
  assert.equal(result.length, 2);
  assert.equal(result[0].videoId, "resolved-video");
});
