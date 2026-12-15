import assert from "node:assert/strict";
import { test } from "node:test";
import { runFinishCheckWorkflow } from "../lib/finish-check-workflow.mjs";

test("a late Studio receipt counts only unique new confirmations in the checked scope", async () => {
  const run = { testId:"old", channel:"Jotform", testType:"title", queueStatus:"confirmed_finished" };
  const fresh = { ...run, testId:"fresh" };
  let deliver;
  const { operation } = await runFinishCheckWorkflow({
    channels:["Jotform"], testType:"title", initialRuns:[run, {...fresh,queueStatus:"watching"}],
    checkSignals: () => new Promise(resolve => { deliver = resolve; }),
    refreshQueue: async onRead => {
      onRead();
      deliver({ok:true});
      return {ok:true,runs:[run],payload:{summary:{newlyFinished:0},warnings:["cache"]}};
    },
    refreshDashboard: async () => ({ok:true,runs:[
      run, fresh, {...fresh,testRunId:"sibling"}, {...fresh,testId:"other",channel:"Apps"},
      {...fresh,testId:"image",testType:"thumbnail"}, {...fresh,testId:"manual",queueStatus:"past_due_check"}
    ]})
  });
  assert.equal(operation.newlyFinished, 1);
  assert.match(operation.message, /1 new confirmation.*warnings/);
});

test("finish check refreshes the queue after a successful Studio check", async () => {
  const calls = [];
  const stages = [];
  const result = await runFinishCheckWorkflow({
    checkSignals: async () => { calls.push("signals"); return { ok: true }; },
    refreshQueue: async () => { calls.push("refresh"); return { ok: true }; },
    onStage: (stage) => stages.push(stage)
  });
  assert.deepEqual(calls, ["signals", "refresh"]);
  assert.equal(result.operation.extension, "ok");
  assert.equal(result.operation.refresh, "ok");
  assert.equal(stages.at(-1).running, false);
});

test("finish check still refreshes the queue when the extension is offline", async () => {
  let refreshed = false;
  const result = await runFinishCheckWorkflow({
    checkSignals: async () => { throw new Error("Extension bridge offline."); },
    refreshQueue: async () => { refreshed = true; return { ok: true }; }
  });
  assert.equal(refreshed, true);
  assert.equal(result.operation.extension, "warn");
  assert.equal(result.operation.refresh, "ok");
});

test("finish check preserves extension success when the queue refresh fails", async () => {
  const result = await runFinishCheckWorkflow({
    checkSignals: async () => ({ ok: true }),
    refreshQueue: async () => ({ ok: false, error: "Database unavailable" })
  });
  assert.equal(result.operation.extension, "ok");
  assert.equal(result.operation.refresh, "error");
});

test("finish check stops before queue refresh when requested during Studio check", async () => {
  let stopRequested = false;
  let refreshed = false;
  const result = await runFinishCheckWorkflow({
    checkSignals: async () => {
      stopRequested = true;
      return { ok: true };
    },
    refreshQueue: async () => {
      refreshed = true;
      return { ok: true };
    },
    shouldStop: () => stopRequested
  });

  assert.equal(refreshed, false);
  assert.equal(result.refreshResult.cancelled, true);
  assert.equal(result.operation.stopped, true);
  assert.equal(result.operation.refresh, "stopped");
});

test("finish check reports a cooperatively cancelled queue refresh as stopped", async () => {
  const result = await runFinishCheckWorkflow({
    checkSignals: async () => ({ ok: true }),
    refreshQueue: async () => ({ ok: false, cancelled: true })
  });

  assert.equal(result.operation.stopped, true);
  assert.equal(result.operation.refresh, "stopped");
  assert.match(result.operation.message, /existing queue remains available/i);
});
