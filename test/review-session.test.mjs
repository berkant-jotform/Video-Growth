import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildReviewQueue, formatReviewShare, initialReviewChannel, reviewCursor, reviewKey,
  retainedReviewSkips, reviewSession, reviewTiming, reviewVariants
} from "../lib/review-session.mjs";

const pending = (testRunId, overrides = {}) => ({
  testRunId, channel: "Apps", testType: "title", queueStatus: "confirmed_finished", ...overrides
});

test("a mismatched metadata label cannot put the same test in two review channels", () => {
  const item = pending("one", {channel:"Workflow", youtubeChannelTitle:"Jotform"});
  assert.equal(buildReviewQueue([item], {channel:"Jotform"}).length, 0);
  assert.equal(buildReviewQueue([item], {channel:"Workflow"}).length, 1);
});

test("review distinguishes a read, an age estimate and a calendar date", () => {
  const item = {finishEventAt:"2026-12-14T13:00:00Z", finishEventSource:"notification_row"};
  assert.equal(reviewTiming(item)[0][0], "Seen by detector");
  assert.deepEqual(reviewTiming({...item,finishEventValid:false,finishDate:"1899-12-30"}), []);
  assert.deepEqual(reviewTiming({...item,finishEventSource:"metadata",effectiveFinishDate:"2026-12-12"}), []);
  const facts = reviewTiming({...item, startDate:"2026-12-01", finishDate:"2026-12-11",
    finishEventOccurredAt:"2026-12-11T13:00:00Z", finishEventNotificationAge:"3 days ago"});
  assert.deepEqual(facts.map(([label])=>label), ["Started","Estimated Studio finish","Sheet finish"]);
  assert.equal(facts[0][1], "Dec 1, 2026");
});

test("reordering keeps the selected logical test; removal advances to a surviving neighbor", () => {
  const a = pending("a");
  const b = pending("b", { testId: "logical" });
  const c = pending("c");
  const queue = [a, b, c];
  assert.equal(reviewCursor([c, a, { ...b, testRunId: "replacement" }], queue, reviewKey(b)), reviewKey(b));
  assert.equal(reviewCursor([a, c], queue, reviewKey(b)), "c");
  assert.equal(reviewCursor([a], queue, reviewKey(b)), "a");
  assert.equal(reviewCursor([], queue, "c"), "");
  assert.equal(reviewCursor(queue, [a, c], reviewKey(b)), reviewKey(b));
});

test("skipped-only is not complete, and other scopes cannot inflate counts", () => {
  const items = [pending("a"), pending("b", { channel: "Sign" }), pending("c", { testType: "thumbnail" })];
  const scope = { channel: "Apps", testType: "title" };
  const done = [pending("saved"), pending("other", { channel: "Sign" })];
  const view = reviewSession(items, scope, ["a", "b", "stale"], done);
  assert.equal(view.total, 2);
  assert.equal(view.handled, 1);
  assert.deepEqual(view.deferred, [items[0]]);
  assert.deepEqual(view.queue, []);
  const restored = reviewSession(items, scope, ["b"], done);
  assert.deepEqual(restored.queue, [items[0]]);
  assert.equal(restored.total, view.total);
});

test("a reopened logical test replaces its handled count, with conflicts prioritized", () => {
  const original = pending("one", { testId: "x" });
  const reopened = pending("two", { testId: "x", queueStatus: "action_conflict" });
  const view = reviewSession([original, reopened], {}, [], [original]);
  assert.equal(view.handled, 0);
  assert.equal(view.total, 1);
  assert.deepEqual(view.queue, [reopened]);
});

test("refresh expires stale skips but keeps an unchanged skip across source-row changes", () => {
  const old = pending("a", { testId: "logical", latestActionId: "v1" });
  const key = reviewKey(old);
  const retained = (updated) => retainedReviewSkips([old], updated, [key]);
  assert.deepEqual(retained([{ ...old, testRunId: "b" }]), [key]);
  assert.deepEqual(retained([]), []);
  for (const change of [{ latestActionId: "v2" }, { queueStatus: "action_conflict" },
    { queueStatus: "done" }, { evidenceDisputed: true }]) {
    assert.deepEqual(retained([{ ...old, ...change }]), []);
  }
});

test("unknown types sort deterministically and aliases match a linked channel", () => {
  const items = [pending("u", { testType: "unknown" }), pending("t"), pending("s", { testType: "thumbnail" })];
  for (const input of [items, [...items].reverse()]) {
    assert.deepEqual(buildReviewQueue(input).map(reviewKey), ["s", "t", "u"]);
  }
  assert.equal(buildReviewQueue([pending("other", { channel: "Jotform Apps Channel" })], { channel: "Apps" }).length, 1);
});

test("missing shares stay blank, zero is a value, and standalone signals support variant C", () => {
  for (const missing of ["", " ", undefined, null, NaN, 45, -1]) assert.equal(formatReviewShare(missing), "");
  assert.equal(formatReviewShare(0), "0.0%");
  assert.equal(formatReviewShare(0.315), "31.5%");
  assert.deepEqual(reviewVariants({ watchTimeShare: { C: "" } }), ["A", "B"]);
  for (const item of [{ unregistered: true }, { sourceKind: "app_registry" }, { watchTimeShare: { C: 0 } }]) {
    assert.deepEqual(reviewVariants(item), ["A", "B", "C"]);
  }
});

test("Review uses the linked channel before saved preferences and keeps an empty scope", () => {
  assert.equal(initialReviewChannel("?channel=AI+Agents+Podcast", "Apps"), "AI Agents Podcast");
  assert.equal(initialReviewChannel("?channel=all", "Apps"), "all");
  assert.equal(initialReviewChannel("", "Sign"), "Sign");
  const signal = { testRunId: "finish_event:ambiguous", unregistered: true, queueStatus: "confirmed_finished",
    channel: "Apps", testType: "unknown" };
  assert.deepEqual(buildReviewQueue([signal], { channel: "Sign" }), []);
  assert.deepEqual(buildReviewQueue([signal], { channel: "Apps" }), [signal]);
});

test("review session includes only actionable confirmed work", () => {
  const runs = [
    { testRunId: "watch", queueStatus: "watching", channel: "Jotform", testType: "title" },
    { testRunId: "done", queueStatus: "confirmed_finished", channel: "Jotform", testType: "title" },
    { testRunId: "observed", queueStatus: "applied_change_observed", channel: "Jotform", testType: "thumbnail" }
  ];
  assert.deepEqual(buildReviewQueue(runs).map((run) => run.testRunId), ["done"]);
});

test("review session prioritizes conflicts and thumbnails", () => {
  const runs = [
    { testRunId: "title", queueStatus: "confirmed_finished", channel: "Jotform", testType: "title" },
    { testRunId: "thumb", queueStatus: "confirmed_finished", channel: "Jotform", testType: "thumbnail" },
    { testRunId: "conflict", queueStatus: "action_conflict", channel: "AI Agents", testType: "title" }
  ];
  assert.deepEqual(buildReviewQueue(runs).map((run) => run.testRunId), ["conflict", "thumb", "title"]);
});

test("review session respects filters and local skips", () => {
  const runs = [
    { testRunId: "one", queueStatus: "confirmed_finished", channel: "Jotform", testType: "title" },
    { testRunId: "two", queueStatus: "confirmed_finished", channel: "Apps", testType: "thumbnail" }
  ];
  assert.deepEqual(buildReviewQueue(runs, { channel: "Apps", testType: "thumbnail" }).map((run) => run.testRunId), ["two"]);
  assert.deepEqual(buildReviewQueue(runs, { skippedIds: ["one"] }).map((run) => run.testRunId), ["two"]);
});
