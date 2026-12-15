import assert from "node:assert/strict";
import test from "node:test";
import { matchesDetectorSearch } from "../lib/detector-filters.mjs";
import { filterHistoryItems } from "../lib/history-filters.mjs";
import { buildHistoryExport } from "../lib/history-export.mjs";

const id = "aBc-def_123";
const row = {
  videoId: id, channel: "Apps", testType: "title", testId: "test", testRunId: "run",
  videoTitle: "Original", currentYoutubeTitle: "Published",
  options: { A: "First title", B: "フォームの作成", C: "An alternative" },
  action: { action: "B", actorName: "İpek", note: "review note" }
};
const rows = [row, ...["abc-def_123", "aBc_def_123", "aBc-def-123", "01234567890"].map(videoId => ({
  ...row, videoId, videoTitle: "Unrelated " + id, currentYoutubeTitle: "", options: {},
  action: { action: "A", actorName: "Other" }
}))];

function check(query, expected, items = rows) {
  assert.deepEqual(items.filter(item => matchesDetectorSearch(item, item.channel, query)), expected, "Detector: " + query);
  assert.deepEqual(filterHistoryItems(items, { search: query }), expected, "History: " + query);
}

test("raw video IDs and pasted video links select only the exact video", () => {
  for (const query of [
    id, "  " + id + "  ",
    "https://studio.youtube.com/video/" + id,
    "https://studio.youtube.com/video/" + id + "/edit?o=U&si=a#section",
    "studio.youtube.com/video/" + id + "/analytics/tab-overview/period-default",
    "https://studio.youtube.com/video/" + id + "/analytics/" + "period/".repeat(40) + "%A",
    "https://studio.youtube.com/video/" + id + "/comments/inbox?filter=%5B%5D&sort_by=1",
    "https://studio.youtube.com/channel/UCexample/video/" + id + "/editor",
    "https://studio.youtube.com/channel/UCexample/videos?videoId=" + id,
    "https://youtu.be/" + id + "?si=abc&t=3",
    "youtu.be/" + id + "/#t=3",
    "https://www.youtube.com/watch?v=" + id + "&list=playlist&index=3&lc=abc#t=4",
    "https://m.youtube.com/watch?feature=shared&v=" + id + "&t=90s",
    "https://www.youtube.com/watch?feature=shared&amp;v=" + id + "&amp;t=90s",
    "//music.youtube.com/watch?list=RD123&v=" + id,
    "youtube.com/watch?v=aBc%2Ddef%5F123",
    "http://youtube.com/shorts/" + id + "?feature=share",
    "https://www.youtube.com/live/" + id + "?si=foo",
    "www.youtube.com/embed/" + id + "?start=60",
    "https://www.youtube-nocookie.com/embed/" + id + "#t=60",
    "https://youtube.com/v/" + id
  ]) check(query, [row]);
  for (const item of rows.slice(1)) check(item.videoId, [item]);
  const letters = [{ videoId: "AbCdEfGhIjK" }, { videoId: "abcdefghijk" }];
  for (const item of letters) check(item.videoId, [item], letters);
});

test("non-video, malformed and unrelated links cannot borrow IDs from extras", () => {
  for (const query of [
    "https://studio.youtube.com/channel/" + id + "/videos",
    "https://youtube.com/playlist?list=" + id,
    "https://youtube.com/watch?list=" + id,
    "https://youtube.com/watch?v=" + id + "x",
    "https://youtu.be/%E0%A4%A",
    "https://www.youtube.com.example.org/watch?v=" + id,
    "https://example.org/?v=" + id,
    "https://youtu.be/short?si=" + id
  ]) check(query, []);
});

test("both views include variants, published titles and structured option text without stringifying objects", () => {
  for (const query of ["First title", "フォームの作成", "alternative", "Published"]) check(query, [row]);
  const structured = { ...row, options: {
    A: { title: "A new title" }, B: { text: "Café São Paulo" }, C: { label: "Third choice" }
  } };
  for (const query of ["new title", "Cafe\u0301 São", "third choice"]) check(query, [structured], [structured]);
  check("object Object", [], [structured]);
  assert.deepEqual(filterHistoryItems(rows, { search: "ipek", action: "B", channel: "Apps" }), [row]);
  assert.deepEqual(filterHistoryItems(rows, { search: "フォーム", action: "A" }), []);
});

test("241 synthetic History rows retain all 172 option-B-only matches", () => {
  const items = Array.from({ length: 241 }, (_, i) => {
    const options = { A: "Original " + i, B: "Alternate title " + i, C: "Third " + i };
    return { ...row, testRunId: String(i), options, videoTitle: i < 172 ? options.A : options.B };
  });
  const previouslyVisible = items.filter(item => item.videoTitle.includes("Alternate title"));
  assert.equal(previouslyVisible.length, 69);
  check("Alternate title", items, items);
  for (const item of items) check(item.options.B, [item], [item]);
});

function exported(search, { action = "all", includeReviewerNotes = false, old = {} } = {}) {
  const { action: decision, ...run } = row;
  const source = {
    tests: [{ testId: "test", primaryTestRunId: "new", videoId: id, testType: "title", lifecycleStatus: "finished" }],
    sourceRecords: [
      { ...run, status: "source_removed", ...old },
      { ...run, testRunId: "new", options: { A: "Original", B: "Replacement" } }
    ],
    actions: [
      { ...decision, actionId: "old", testId: "test", testRunId: "run", createdAt: "2026-12-01", undoneAt: "2026-12-02" },
      { action: "A", actionId: "new", testId: "test", testRunId: "new", createdAt: "2026-12-03" }
    ]
  };
  return buildHistoryExport({
    source, request: { rows: "current_view", filters: { search, action }, includeReviewerNotes },
    generatedAtUtc: "2026-12-15T12:00:00Z"
  }).datasets;
}

test("current-view export binds variants to the matching action without replacing the reconciled rows", () => {
  const result = exported("フォーム", { action: "B" });
  assert.equal(result.tests.length, 1);
  assert.equal(result.tests[0].primary_test_run_id, "new");
  assert.equal(result.variants.find(item => item.variant_slot === "B").variant_text, "Replacement");
  assert.equal(exported("フォーム", { action: "A" }).tests.length, 0);
  assert.equal(exported("Replacement", { action: "B" }).tests.length, 0);
  assert.equal(exported("Replacement", { action: "A" }).tests.length, 1);
  assert.equal(exported("https://studio.youtube.com/video/" + id + "/edit").tests.length, 1);
  assert.equal(exported("https://youtu.be/abc-def_123?si=foo").tests.length, 0);
  assert.equal(exported("review note").tests.length, 0);
  assert.equal(exported("review note", { includeReviewerNotes: true }).tests.length, 1);
  for (const old of [{ ignored: true }, { testId: "other" }, { videoId: "01234567890" },
    { sourceTabMode: "excluded" }, { testType: "thumbnail" }]) {
    assert.equal(exported("フォーム", { old }).tests.length, 0);
  }
});
