import assert from "node:assert/strict";
import test from "node:test";
import { formatDateOnly, testDay } from "../lib/date-only.mjs";

test("keeps SQL-style local-midnight dates on their calendar day", () => {
  const localMidnight = new Date(2026, 6, 10, 0, 0, 0);
  assert.equal(formatDateOnly(localMidnight), "2026-07-10");
});

test("keeps an ISO date string without timezone shifting it", () => {
  assert.equal(formatDateOnly("2026-07-10T00:00:00.000Z"), "2026-07-10");
});

test("rejects invalid date-only values", () => {
  assert.equal(formatDateOnly("not-a-date"), "");
});

test("a running test shows its calendar day and stops at the two-week limit", () => {
  const now = new Date(2026, 11, 25, 0, 30);
  assert.deepEqual(["2026-12-25", "2026-12-24", "2026-12-12", "2026-11-01", "2026-12-26", "", null].map(start => testDay(start, now)),
    [1, 2, 14, 14, 0, 0, 0]);
});
