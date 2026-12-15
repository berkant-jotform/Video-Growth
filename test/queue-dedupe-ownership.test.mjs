import assert from "node:assert/strict";
import { test } from "node:test";
import { dedupeQueueRuns } from "../lib/queue-dedupe.mjs";

const spanish = "Jotform Español";
const stale = Object.freeze({
  videoId: "oa1u2VoujZs", testType: "title", startDate: "2026-08-01", optionFingerprint: "same-options",
  sourceKind: "title", spreadsheetId: "book", sheetName: "Jotform", rowNumber: 1,
  channel: "Jotform", youtubeChannelTitle: spanish, youtubeChannelId: "UCSpanish",
  queueStatus: "watching", connectorCovered: true, connectorActorName: "reviewer",
  connectorLastSeenAt: "2026-12-15T10:00:00Z", testRunId: "august", updatedAt: "2026-08-15T00:00:00Z",
  currentYoutubeTitle: "Old title", currentYoutubeThumbnailUrl: "old-thumb", youtubeChannelThumbnailUrl: "old-logo"
});
const newer = Object.freeze({
  ...stale, channel: spanish, testRunId: "november", rowNumber: 2, updatedAt: new Date("2026-11-01T00:00:00Z"),
  currentYoutubeTitle: "November", currentYoutubeThumbnailUrl: "newer-thumb", youtubeChannelThumbnailUrl: "newer-logo"
});
const fresh = Object.freeze({
  ...newer, testRunId: "december", rowNumber: 3, updatedAt: "2026-12-15T00:00:00Z",
  currentYoutubeTitle: "December", currentYoutubeThumbnailUrl: "fresh-thumb", youtubeChannelThumbnailUrl: "fresh-logo"
});

function orders(a, b, c) {
  return [[a,b,c], [a,c,b], [b,a,c], [b,c,a], [c,a,b], [c,b,a]];
}

test("Spanish ownership and fresh card are independent of name order for all three copies", () => {
  for (const rows of orders(stale, newer, fresh)) {
    const queue = dedupeQueueRuns(rows);
    assert.equal(queue.length, 1);
    const [run] = queue;
    assert.equal(run.testRunId, fresh.testRunId);
    assert.equal(run.channel, spanish);
    assert.equal(run.currentYoutubeTitle, fresh.currentYoutubeTitle);
    assert.equal(run.currentYoutubeThumbnailUrl, fresh.currentYoutubeThumbnailUrl);
    assert.equal(run.youtubeChannelThumbnailUrl, fresh.youtubeChannelThumbnailUrl);
    assert.equal(run.duplicateCount, 2);
    assert.equal(run.duplicateSources.length, 3);
    assert.equal(run.possibleRetest, false);
    assert.equal(run.connectorCovered, true);
    assert.equal(run.connectorActorName, "reviewer");
  }
});

test("a single stale label and undated ties use the YouTube owner, not the sheet", () => {
  const old = { ...stale, updatedAt: undefined };
  assert.equal(dedupeQueueRuns([old])[0].channel, spanish);
  const [run] = dedupeQueueRuns([old, { ...fresh, updatedAt: "invalid" }]);
  assert.equal(run.testRunId, fresh.testRunId);
  assert.equal(run.channel, spanish);
  assert.equal(dedupeQueueRuns([{ ...old, youtubeChannelTitle: "Jotform Apps" }])[0].channel, "Apps");
});

test("fresh video metadata does not steal review priority, row identity or individual finish fields", () => {
  const conflict = { ...stale, queueStatus: "action_conflict", latestActionId: "review", finishEventId: "" };
  const finished = { ...newer, queueStatus: "confirmed_finished", finishEventId: "finish", finishEventText: "Evidence" };
  const [run] = dedupeQueueRuns([finished, conflict, fresh]);
  assert.equal(run.queueStatus, "action_conflict");
  assert.equal(run.latestActionId, "review");
  assert.equal(run.testRunId, conflict.testRunId);
  assert.equal(run.channel, spanish);
  assert.equal(run.currentYoutubeTitle, fresh.currentYoutubeTitle);
  assert.equal(run.finishEventId, "");
  assert.equal(run.finishEventText, undefined);
  const [signal] = dedupeQueueRuns([fresh, finished]);
  assert.equal(signal.queueStatus, "confirmed_finished");
  assert.equal(signal.finishEventId, "finish");
  assert.equal(signal.finishEventText, "Evidence");
  assert.equal(signal.currentYoutubeThumbnailUrl, fresh.currentYoutubeThumbnailUrl);
});

test("exact ID and Unicode title conflicts cannot merge through a sparse third row", () => {
  const sparse = { ...newer, youtubeChannelId: "", youtubeChannelTitle: "", currentYoutubeTitle: "" };
  for (const conflict of [{ youtubeChannelId: "UCspanish" }, { youtubeChannelTitle: "Jotform Português" },
    { youtubeChannelTitle: "Jotform 日本語" }]) {
    for (const rows of orders(stale, sparse, { ...fresh, ...conflict })) {
      const queue = dedupeQueueRuns(rows);
      assert.equal(queue.length, 3);
      assert.equal(queue.find(row => row.testRunId === "august").currentYoutubeTitle, stale.currentYoutubeTitle);
      assert.ok(queue.every(row => !row.possibleRetest && !row.duplicateCount));
    }
  }
});

test("same-video retests and different test types share current metadata but never review or coverage", () => {
  const retest = { ...newer, startDate: "2026-09-01", queueStatus: "confirmed_finished", finishEventId: "one" };
  const thumbnail = { ...fresh, testType: "thumbnail", connectorCovered: false, queueStatus: "uncovered" };
  const [first, next, other] = dedupeQueueRuns([stale, retest, thumbnail]);
  assert.deepEqual([first, next, other].map(r => r.possibleRetest), [true, true, false]);
  assert.equal(first.currentYoutubeTitle, fresh.currentYoutubeTitle);
  assert.equal(first.connectorCovered, true);
  assert.equal(first.finishEventId, undefined);
  assert.equal(other.connectorCovered, false);
  assert.equal(other.queueStatus, "uncovered");
  assert.equal(next.finishEventId, "one");
  const separated = dedupeQueueRuns([stale, { ...retest, youtubeChannelId: "UCAnother" }]);
  assert.ok(separated.every(row => !row.possibleRetest));
});

test("name-only proof never follows a corrected channel, but exact owner proof survives", () => {
  const old = { ...stale, youtubeChannelId: "", youtubeChannelTitle: "", queueStatus: "past_due_check" };
  const missing = { ...fresh, connectorCovered: false, connectorLastSeenAt: "", connectorActorName: "" };
  const [run] = dedupeQueueRuns([old, missing]);
  assert.equal(run.channel, spanish);
  assert.equal(run.queueStatus, "past_due_check");
  assert.equal(run.connectorCovered, false);
  assert.equal(run.connectorLastSeenAt, "");
  assert.equal(run.connectorActorName, "");
  const [covered] = dedupeQueueRuns([old, { ...fresh, connectorActorName: "Spanish reviewer" }]);
  assert.equal(covered.connectorCovered, true);
  assert.equal(covered.connectorActorName, "Spanish reviewer");
  assert.equal(covered.connectorLastSeenAt, fresh.connectorLastSeenAt);
});

test("unregistered and registry signals do not supply sheet metadata or bridge conflicting registry owners", () => {
  const signal = { ...fresh, sourceKind: "app_registry", finishEventId: "same" };
  const other = { ...signal, youtubeChannelTitle: "Other" };
  const queue = dedupeQueueRuns([stale, signal, other, { ...fresh, unregistered: true }]);
  assert.equal(queue.length, 4);
  assert.equal(queue[0].currentYoutubeTitle, stale.currentYoutubeTitle);
});

test("a later sparse workbook update cannot override verified metadata or erase previews", () => {
  const sparse = { ...stale, updatedAt: "2026-12-16", youtubeChannelId: "", youtubeChannelTitle: "",
    currentYoutubeTitle: "Worksheet fallback", thumbnailPreviews: { A: "preview-a", B: "" } };
  const authoritative = { ...fresh, thumbnailPreviews: { A: "", B: "preview-b" } };
  const [run] = dedupeQueueRuns([sparse, authoritative]);
  assert.equal(run.testRunId, fresh.testRunId);
  assert.equal(run.currentYoutubeTitle, fresh.currentYoutubeTitle);
  assert.deepEqual(run.thumbnailPreviews, { A: "preview-a", B: "preview-b" });
  const [bare] = dedupeQueueRuns([{ videoId: fresh.videoId, channel: "Jotform", youtubeChannelTitle: spanish }]);
  assert.equal(bare.channel, spanish);
  assert.equal(Object.hasOwn(bare, "connectorCovered"), false);
});
