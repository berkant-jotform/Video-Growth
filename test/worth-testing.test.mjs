import test from "node:test";
import assert from "node:assert/strict";
import { dailyViews, worthTesting } from "../lib/worth-testing.mjs";

test("a video is judged by the past tests with the most similar daily views", () => {
  const past = [...Array(40)].flatMap((_, i) => [{ perDay: 2 + i / 100, answered: false }, { perDay: 900 + i, answered: true }]);
  const small = worthTesting(3, past);
  assert.deepEqual([small.rate.hits, small.rate.total, small.rate.verdict], [0, 30, "below"]);
  assert.equal(worthTesting(1000, past).rate.verdict, "above");
  assert.equal(worthTesting(0, past).rate.verdict, "below");
  assert.equal(worthTesting(3, past.slice(0, 6)).rate.verdict, "few");
  assert.equal(worthTesting(3, []).rate, null);
});

test("daily views need a real count and date, and a new video counts as one day", () => {
  const now = Date.parse("2026-12-25T00:00:00Z");
  assert.equal(dailyViews({ views: 1000, publishedAt: "2026-12-15T00:00:00Z" }, now), 100);
  assert.equal(dailyViews({ views: 50, publishedAt: "2026-12-24T23:00:00Z" }, now), 50);
  assert.equal(dailyViews({ views: NaN, publishedAt: "2026-12-15T00:00:00Z" }, now), null);
  assert.equal(dailyViews({ views: 5, publishedAt: "" }, now), null);
});
