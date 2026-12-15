import assert from "node:assert/strict";
import test from "node:test";
import {
  createQueueReader, followStudioJob, matchesDetectorScope, notificationDelta,
  runFinishCheckWorkflow, studioReceipt
} from "../lib/finish-check-workflow.mjs";

const checked = {
  channel: "Sign", status: "checked", expectedChannelId: "sign-id", observedChannelId: "sign-id",
  committed: true, readVerified: true, jobId: "owned", readMethod: "empty", scanId: "capture",
  checkedAt: new Date().toISOString()
};
const completed = { jobId: "owned", status: "completed", result: { scanId: "capture", coverage: [checked] } };
const signal = new AbortController().signal;

test("a slow stale read cannot replace newer data, even if it ignores abort", async () => {
  const reader = createQueueReader();
  const seen = [];
  let release;
  let firstSignal;
  const publish = (value) => seen.push(value.queueRevision);
  const old = reader.read((signal) => {
    firstSignal = signal;
    return new Promise((resolve) => { release = resolve; });
  }, publish);
  await Promise.resolve();
  const fresh = await reader.read(async () => ({ queueRevision: 5, runs: ["new"] }), publish);
  assert.ok(firstSignal.aborted);
  release({ queueRevision: 4, runs: ["old"] });
  assert.deepEqual(await old, fresh);
  const stale = await reader.read(async () => ({ queueRevision: 3 }), publish);
  assert.equal(stale.ok, false);
  assert.deepEqual(seen, [5]);
});

test("a superseded scan read follows failure of the current request", async () => {
  const reader = createQueueReader();
  const first = reader.read(async () => ({ runs: [] }), assert.fail);
  const failure = await reader.read(async () => { throw new Error("queue offline"); }, assert.fail);
  assert.deepEqual(await first, { ok: false, error: "queue offline" });
  assert.equal(failure.ok, false);
});

test("committed scan with failed dashboard GET never reports queue updated", async () => {
  const { operation } = await runFinishCheckWorkflow({
    checkSignals: async () => ({ ok: true }),
    refreshQueue: async () => ({ ok: false, committed: true }),
    refreshDashboard: async () => { throw new Error("offline"); }
  });
  assert.equal(operation.refresh, "error");
  assert.match(operation.message, /saved.*could not reload/i);
});

test("late receipt after 120 seconds, retry, wrong job, partial and no second scan", async () => {
  let elapsed = 0;
  let reads = 0;
  let scans = 0;
  let dashboards = 0;
  const { operation } = await runFinishCheckWorkflow({
    checkSignals: (onProgress) => followStudioJob({
      jobId: "owned", signal, onProgress,
      wait: async (ms) => { elapsed += ms; },
      read: async (jobId) => {
        if (++reads === 1) throw new Error("offline");
        if (reads === 2) return { ...completed, jobId: "wrong" };
        if (elapsed < 125000) return { jobId, status: reads < 6 ? "queued" : "running" };
        return { jobId, status: "partial", result: { scanId: "capture", coverage: [checked, { status: "missing_tab" }] } };
      }
    }),
    refreshQueue: async (reading) => { scans++; reading(); return { ok: true }; },
    refreshDashboard: async () => { dashboards++; return { ok: true }; }
  });
  assert.ok(elapsed >= 125000);
  assert.equal(scans, 1);
  assert.equal(dashboards, 1);
  assert.equal(operation.extension, "warn");
  assert.equal(operation.extensionStatus, "partial");
  assert.match(operation.extensionMessage, /1 of 2/);
  assert.equal(operation.refresh, "ok");
});

test("early Studio receipt needs no second dashboard read", async () => {
  let dashboardReads = 0;
  const { operation } = await runFinishCheckWorkflow({
    checkSignals: async () => ({ ...studioReceipt(completed), jobId: "owned" }),
    refreshQueue: async (reading) => {
      await new Promise((resolve) => setImmediate(resolve));
      reading();
      return { ok: true };
    },
    refreshDashboard: async () => { dashboardReads++; }
  });
  assert.equal(operation.extension, "ok");
  assert.equal(dashboardReads, 0);
});

test("partial bridge success, empty scope, missing channel or delayed delivery cannot claim full coverage", async () => {
  for (const job of [
    { ok: true, status: "partial", coverage: [checked] },
    { ...completed, result: {} },
    { ...completed, result: { coverage: [{ status: "checked" }] } },
    { ...completed, result: { coverage: [{ ...checked, observedChannelId: "wrong" }] } },
    { ...completed, result: { coverage: [{ ...checked, jobId: "wrong" }] } },
    { ...completed, channels: ["Sign", "Apps"] },
    { ...completed, result: { coverage: [checked], totals: { queued: 2 } } },
    { ...completed, result: { coverage: [{ ...checked, committed: false }] } }
  ]) assert.equal(studioReceipt(job).status, "partial");
  const { operation } = await runFinishCheckWorkflow({
    checkSignals: async () => ({ ok: true, response: { status: "partial" } }),
    refreshQueue: async () => ({ ok: true })
  });
  assert.equal(operation.extension, "warn");
  assert.match(operation.message, /partial/i);
});

test("cancel_requested is not terminal; cancellation stops without re-running the scan", async () => {
  const statuses = ["cancel_requested", "cancelled"];
  const { operation } = await runFinishCheckWorkflow({
    checkSignals: () => followStudioJob({
      jobId: "owned", signal, wait: async () => {},
      read: async (jobId) => ({ jobId, status: statuses.shift() })
    }),
    refreshQueue: async () => ({ ok: false, cancelled: true }),
    refreshDashboard: assert.fail
  });
  assert.equal(statuses.length, 0);
  assert.equal(operation.stopped, true);
  assert.equal(operation.extensionStatus, "cancelled");
});

test("filter groups distinguish Studio, manual checks, monitoring, actionable and unknown types", () => {
  const manual = { queueStatus: "past_due_check" };
  assert.equal(matchesDetectorScope(manual, "all", "actionable"), false);
  assert.equal(matchesDetectorScope(manual, "all", "past_due_check"), true);
  for (const queueStatus of ["watching", "uncovered"]) {
    assert.equal(matchesDetectorScope({ queueStatus }, "all", "monitoring"), true);
    assert.equal(matchesDetectorScope({ queueStatus }, "all", "actionable"), false);
  }
  for (const run of [{ sourceKind: "app_registry" }, { unregistered: true }, { sourceKind: "studio_signal", testType: "unknown" }]) {
    assert.equal(matchesDetectorScope(run, "unknown", "studio_inbox"), true);
    assert.equal(matchesDetectorScope(run, "title", "studio_inbox"), false);
  }
  assert.equal(matchesDetectorScope({ testType: "title" }, "title", "confirmed", () => true), true);
});

test("profile alerts count only new actionable logical transitions, not the initial queue or scope changes", () => {
  const base = { testId: "a", channel: "Sign", testType: "title", queueStatus: "confirmed_finished" };
  const previous = [base, { ...base, testId: "b", queueStatus: "watching" }];
  const runs = [
    { ...base, testRunId: "another-source" },
    { ...base, testId: "b" }, { ...base, testId: "b" },
    { ...base, testId: "c", testType: "thumbnail" },
    { ...base, testId: "d", testType: null },
    { ...base, testId: "e", channel: "Apps" },
    { ...base, testId: "f", queueStatus: "past_due_check" },
    { ...base, testId: "g", queueStatus: "action_conflict" }
  ];
  const profile = { displayName: " BG ", enabled: true, rules: { channels: ["Sign"], testTypes: ["title"], statuses: ["confirmed_finished"] } };
  const profiles = [profile, profile, { ...profile, enabled: false, rules: {} }, { ...profile, displayName: "someone else", rules: {} }];
  assert.deepEqual(notificationDelta(null, runs, profiles, "bg"), []);
  assert.deepEqual(notificationDelta(previous, runs, profiles, "bg").map((run) => run.testId), ["b"]);
  assert.deepEqual(notificationDelta(previous, runs, [{ ...profile, rules: { testTypes: ["unknown"] } }], "BG").map((run) => run.testId), ["d"]);
  assert.deepEqual(notificationDelta(previous, runs, [{ ...profile, rules: {} }], "BG").map((run) => run.testId), ["b", "c", "d", "e", "g"]);
  assert.deepEqual(notificationDelta(runs, runs, profiles, "bg"), []);
  assert.deepEqual(notificationDelta(previous, runs, profiles, "nobody"), []);
});
