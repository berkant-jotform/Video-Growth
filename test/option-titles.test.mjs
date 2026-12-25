import test from "node:test";
import assert from "node:assert/strict";
import { liveCheck, sharesByOption } from "../lib/option-titles.mjs";

const item = changes => ({
  testType: "title", options: { A: "Form Builder", B: "The Best Form Builder", C: "Form Builder!" }, troubles: [],
  currentYoutubeTitle: "Form Builder", checkedAt: "2026-12-02T10:00:00Z",
  action: { action: "B", status: "current", createdAt: "2026-12-01T10:00:00Z" }, ...changes
});
const choose = (action, createdAt = "2026-12-01T10:00:00Z", status = "current") => ({ action: { action, status, createdAt } });

test("a chosen title is live only when YouTube shows it after the decision", () => {
  assert.deepEqual(liveCheck(item()), { state: "not_live", shows: "A" });
  assert.deepEqual(liveCheck(item({ currentYoutubeTitle: " The  Best Form Builder " })), { state: "live" });
  assert.deepEqual(liveCheck(item({ currentYoutubeTitle: "Form Builder for 2027" })), { state: "changed" });
  assert.deepEqual(liveCheck(item({ checkedAt: "2026-12-01T09:00:00Z" })), { state: "pending" });
  assert.deepEqual(liveCheck(item({ checkedAt: "" })), { state: "pending" });
  assert.deepEqual(liveCheck(item(choose("A"))), { state: "live" });
});

test("titles that differ only in punctuation keep their own letter", () => {
  assert.deepEqual(liveCheck(item(choose("C"))), { state: "not_live", shows: "A" });
  assert.deepEqual(liveCheck(item({ ...choose("C"), currentYoutubeTitle: "Form Builder!" })), { state: "live" });
  assert.deepEqual(liveCheck(item({ ...choose("C"), currentYoutubeTitle: "form builder?" })), { state: "live" });
});

test("no claim without a current choice and a fresh title for the same test", () => {
  for (const changes of [choose("NO_CLEAR"), choose("B", undefined, "undone"), choose("B", undefined, "superseded"),
    { retested: true }, { currentYoutubeTitle: "" }, { options: { A: "Form Builder" } }, { options: undefined },
    { troubles: [{ code: "youtube_check_failed" }] }, { testType: "unknown" }]) {
    assert.equal(liveCheck(item(changes)), null, JSON.stringify(changes));
  }
});

test("thumbnails are never called wrong automatically", () => {
  const thumbnail = { testType: "thumbnail", options: {}, currentYoutubeTitle: "" };
  assert.deepEqual(liveCheck(item(thumbnail)), { state: "compare" });
  assert.deepEqual(liveCheck(item({ ...thumbnail, youtubeAppliedVariant: "B" })), { state: "live" });
  assert.equal(liveCheck(item({ ...thumbnail, ...choose("A") })), null);
});

test("Studio shares get a letter only when every title names a different option", () => {
  const shares = [{ title: "Second title", share: 0.6 }, { title: "First title", share: 0.4 }];
  const options = { A: "First title", B: "Second  title" };
  assert.deepEqual(sharesByOption(shares, { testType: "title", options }), { A: 0.4, B: 0.6 });
  assert.deepEqual(sharesByOption(shares, { testType: "title", options: { ...options, C: "Third" } }), { A: 0.4, B: 0.6 });
  assert.equal(sharesByOption(shares, { testType: "thumbnail", options }), null);
  assert.equal(sharesByOption(shares, { testType: "title", options: { A: "First title", B: "Renamed" } }), null);
  assert.equal(sharesByOption(shares, { testType: "title", options: { A: "First title", B: "Second title", C: "Second title" } }), null);
  assert.equal(sharesByOption(undefined, { testType: "title", options }), null);
});
