import test from "node:test";
import assert from "node:assert/strict";
import { persistConnectorEventGroups } from "../lib/connector-event-batch.mjs";

test("batch writes preserve logical-test order and a bounded concurrency", async () => {
  let active = 0;
  let peak = 0;
  const completed = [];
  await persistConnectorEventGroups([
    { knownTestId: "one", testRunId: "row1", value: "A" },
    { knownTestId: "two", testRunId: "row2", value: "C" },
    { knownTestId: "one", testRunId: "row3", value: "B" },
    { knownTestId: "three", value: "D" }
  ], async (entry) => {
    active++;
    peak = Math.max(peak, active);
    await Promise.resolve();
    completed.push(entry.value);
    active--;
  }, 2);
  assert.equal(peak, 2);
  assert.ok(completed.indexOf("A") < completed.indexOf("B"));
  assert.deepEqual([...completed].sort(), ["A", "B", "C", "D"]);
});

test("a failed batch waits for in-flight persistence before rejecting", async () => {
  let finishOther;
  let otherStarted;
  const started = new Promise((resolve) => { otherStarted = resolve; });
  const gate = new Promise((resolve) => { finishOther = resolve; });
  let otherFinished = false;
  let rejected = false;
  const batch = persistConnectorEventGroups([{ testRunId: "one" }, { testRunId: "two" }], async (entry) => {
    if (entry.testRunId === "one") {
      await started;
      throw new Error("database unavailable");
    }
    otherStarted();
    await gate;
    otherFinished = true;
  }).catch((error) => { rejected = true; throw error; });
  const assertion = assert.rejects(batch, /database unavailable/);
  await started;
  await Promise.resolve();
  assert.equal(rejected, false);
  finishOther();
  await assertion;
  assert.equal(otherFinished, true);
});
