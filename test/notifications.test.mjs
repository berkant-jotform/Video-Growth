import test from "node:test";
import assert from "node:assert/strict";
import { emailSubject, filterQueue } from "../lib/notification-rules.mjs";

test("daily manual digests exclude historical checks without losing them from explicit history", () => {
  const older = { queueStatus: "past_due_check", startDate: "2011-03-01" };
  const recent = { queueStatus: "past_due_check", startDate: new Date(Date.now() - 20 * 86400000).toISOString() };
  const queue = [older, recent];
  assert.deepEqual(filterQueue(queue, { statuses: ["past_due_check"] }), [recent]);
  assert.deepEqual(filterQueue(queue, { statuses: ["historical_manual"] }), [older]);
  assert.deepEqual(filterQueue(queue), queue);
  assert.match(emailSubject({ historicalManual: 192 }), /192 historical checks/);
});

test("notification rules filter by channel, test type, and status", () => {
  const queue = [
    {
      channel: "Jotform",
      testType: "thumbnail",
      queueStatus: "confirmed_finished",
      videoTitle: "A"
    },
    {
      channel: "AI Agents Podcast",
      testType: "title",
      queueStatus: "watching",
      videoTitle: "B"
    },
    {
      channel: "Jotform Apps",
      testType: "thumbnail",
      queueStatus: "applied_change_observed",
      videoTitle: "C"
    }
  ];

  const filtered = filterQueue(queue, {
    channels: ["Jotform"],
    testTypes: ["Thumbnail"],
    statuses: ["confirmed finished"]
  });

  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].videoTitle, "A");
});

test("empty notification rules include the full shared queue", () => {
  const queue = [
    { channel: "Jotform", testType: "title", queueStatus: "watching" },
    { channel: "AI Agents", testType: "thumbnail", queueStatus: "confirmed_finished" }
  ];

  assert.equal(filterQueue(queue, {}).length, 2);
});

test("email subject prioritizes action count over noisy total", () => {
  const subject = emailSubject(
    {
      total: 63,
      confirmedFinished: 1,
      appliedChangeObserved: 0,
      pastDueCheck: 62
    },
    { displayName: "BG" }
  );

  assert.equal(subject, "YouTube A/B Tests for BG: 1 ready to check");
});
