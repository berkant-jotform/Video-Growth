import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { reviewKey } from "../lib/review-session.mjs";

const route = await readFile(new URL("../app/api/scan/progress/route.js", import.meta.url), "utf8");
const detector = await readFile(new URL("../components/DetectorPage.jsx", import.meta.url), "utf8");

// Execute only the actual handlers in isolated contexts; all I/O is supplied by the fixture.
test("progress authenticates first, binds one scan ID and omits diagnostics", async () => {
  const calls = [];
  const get = vm.runInNewContext("(" + route.slice(route.indexOf("async function GET")) + ")", {
    URL,
    requireSession: async () => { calls.push("auth"); },
    badRequest: (message) => Object.assign(new Error(message), { status: 400 }),
    errorJson: (error) => ({ status: error.status || 500 }),
    json: (value, init) => Response.json(value, init),
    getSql: () => async (parts, id) => {
      assert.match(parts.join("?"), /FROM scan_runs WHERE scan_id = \?/);
      calls.push(id);
      return id === "known_id" ? [{
        scan_id: id, status: "running", progress: {
          stage: "read_sheets", updatedAt: "t1", extra: "ignore", counts: { titleRows: 3, sheetTabs: ["omit"] }
        },
        summary: { heavy: true }, warnings: ["internal"]
      }] : [];
    }
  });
  const request = (id) => get({ url: "https://example.invalid/api/scan/progress?scanId=" + id });
  assert.equal((await request("bad")).status, 400);
  assert.equal((await request("missing_id")).status, 404);
  const response = await request("known_id");
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.deepEqual(await response.json(), {
    ok: true, revision: "t1",
    scan: { scanId: "known_id", status: "running", progress: { stage: "read_sheets", updatedAt: "t1", counts: { titleRows: 3 } } }
  });
  assert.deepEqual(calls, ["auth", "auth", "missing_id", "auth", "known_id"]);
});

function actions(responses) {
  const calls = [];
  const context = {
    quickActionPending: { current: false },
    reviewKey,
    crypto: { randomUUID: () => "unique-operation" },
    requiresRetestConfirmation: (run) => run.possibleRetest,
    actionLabel: (value) => value,
    setQuickSaving() {}, setNotice(message) { context.notice = message; }, setModalRun() {}, setModalInitialAction() {},
    setError(message) { context.error = message; },
    undoAction: null,
    setUndoAction(value) {
      context.undoAction = typeof value === "function" ? value(context.undoAction) : value;
    },
    fetch: async (url, init) => {
      calls.push({ url, ...JSON.parse(init.body) });
      return responses.shift();
    },
    refresh: async () => { calls.push("refresh"); return { ok: true, runs: [] }; },
    calls
  };
  vm.runInNewContext(detector.slice(detector.indexOf("  async function quickComplete("),
    detector.indexOf("  function markStudioOpened(")), context);
  return context;
}

test("duplicate responses never enable Undo, even if an older service includes IDs", async () => {
  const ctx = actions([Response.json({ ok: true, test: {testRunId:"test"}, duplicate: true, actionId: "old", undoToken: "old-token" })]);
  await ctx.quickComplete({ testRunId: "test" }, "A");
  assert.equal(ctx.undoAction, null);
  assert.equal(ctx.error, "");
  await ctx.undoCompletedAction();
  assert.equal(ctx.calls.length, 2);
});

test("a receipt for a different test never grants undo or a success message", async () => {
  const ctx = actions([Response.json({ ok:true, test:{testRunId:"other"}, actionId:"wrong", undoToken:"wrong" })]);
  await ctx.quickComplete({testRunId:"test"}, "A");
  assert.match(ctx.error, /verify the save receipt/);
  assert.equal(ctx.undoAction, null);
});

test("one in-flight correction; Undo uses only its returned token", async () => {
  const ctx = actions([Response.json({ ok: true, test: {testRunId:"test"}, actionId: "new", undoToken: "owned" }), Response.json({ ok: true, actionId: "new" })]);
  const run = { testRunId: "test", queueStatus: "action_conflict", latestActionId: "existing" };
  await Promise.all([ctx.quickComplete(run, "B"), ctx.quickComplete(run, "C")]);
  assert.equal(ctx.error, "");
  assert.deepEqual(ctx.calls[0], {
    url: "/api/actions/complete", testRunId: "test", action: "B", expectedActionId: "existing",
    operationId: "unique-operation", retestConfirmed: false, replacePrevious: true
  });
  await ctx.undoCompletedAction();
  assert.equal(ctx.error, "");
  assert.deepEqual(ctx.calls[2], { url: "/api/actions/undo", actionId: "new", resolutionId: "", undoToken: "owned" });
  assert.equal(ctx.undoAction, null);
});

test("a quick correction checks for conflict on the replacement logical row", async () => {
  const run = { testRunId: "old", testId: "logical", queueStatus: "action_conflict" };
  const ctx = actions([Response.json({ ok: true, test: run, corrected: true, actionId: "new", undoToken: "token" })]);
  ctx.refresh = async () => ({ ok: true, runs: [{ ...run, testRunId: "replacement" }] });
  await ctx.quickComplete(run, "B");
  assert.equal(ctx.error, "");
  assert.match(ctx.notice, /still conflicts/);
});

test("a stale write refreshes the queue and shows the conflict instead of offering Undo", async () => {
  const ctx = actions([Response.json({ ok: false, error: "changed" }, { status: 409 })]);
  await ctx.quickComplete({ testRunId: "test" }, "A");
  assert.equal(ctx.calls[1], "refresh");
  assert.equal(ctx.error, "changed");
  assert.equal(ctx.undoAction, null);
});
