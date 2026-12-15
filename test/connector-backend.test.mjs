import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { coverageReceipts, jobCoverage } from "../lib/channel-receipts.mjs";
import { runFinishCheckWorkflow, studioReceipt } from "../lib/finish-check-workflow.mjs";

const now = Date.parse("2026-12-14T11:10:00Z");
const row = {
  scanId: "s1", jobId: "j1", channel: "Apps", checkedAt: "2026-12-14T11:08:00Z",
  expectedChannelId: "UCapps", observedChannelId: "UCapps", readMethod: "rows",
  readVerified: true, committed: true, status: "checked", candidates: 2, accepted: 1, duplicate: 1
};
const job = {
  jobId: "j1", channels: ["Jotform Apps"], requestedAt: "2026-12-14T11:07:00Z", testType: "all",
  status: "completed", result: { scanId: "s1", coverage: [row] }
};

test("job proof binds the whole channel scope, time, delivery, job ID and scan ID", () => {
  assert.equal(jobCoverage(job, now).complete, true);
  for (const change of [
    { jobId: "another" }, { scanId: "other" }, { channel: "Sign" }, { observedChannelId: "UCApps" },
    { checkedAt: "2026-12-14T11:00:00Z" }, { checkedAt: "2026-12-14T12:00:00Z" },
    { candidates: 3 }, { deferred: 1 }, { scope: { testType: "title" } }, { readMethod: "unread" }
  ]) {
    const result = { ...job.result, coverage: [{ ...row, ...change }] };
    assert.equal(jobCoverage({ ...job, result }, now).complete, false, JSON.stringify(change));
  }
  assert.equal(jobCoverage({ ...job, channels: ["Apps", "Sign"] }, now).complete, false);
  assert.equal(jobCoverage({ ...job, result: { ...job.result, coverage: [row, row] } }, now).complete, false);
  assert.equal(jobCoverage({ ...job, result: { ...job.result, totals: { deferred: 1 } } }, now).complete, false);
  assert.equal(studioReceipt({ ...job, requestedAt: "2000-01-01", result: {
    ...job.result, coverage: [{ ...row, checkedAt: "2000-01-01T00:00:01Z" }]
  } }).ok, false);
});

test("stored receipts cannot bypass verification and a failed tie beats older success", () => {
  const device = (entry, scan) => ({ active: true, payload: { channelReceipts: { UCapps: entry }, lastStudioScan: scan } });
  const partial = { ...row, deferred: 1 };
  assert.equal(coverageReceipts([device(partial)], now)[0].committed, false);
  assert.equal(coverageReceipts([device(row), device(partial)], now)[0].committed, false);
  assert.equal(coverageReceipts([device(partial), device(row)], now)[0].committed, false);
  assert.equal(coverageReceipts([device(row, { scanId: "s1", status: "cancelled" })], now).length, 0);
  assert.equal(coverageReceipts([device(row)], now + 3 * 3600000).length, 0);
});

test("a late stop cannot produce a green combined completion or launch another read", async () => {
  let stop = false;
  const { operation } = await runFinishCheckWorkflow({
    checkSignals: async () => { await Promise.resolve(); stop = true; return { ok: true }; },
    refreshQueue: async () => ({ ok: true, committed: true }),
    refreshDashboard: assert.fail,
    shouldStop: () => stop
  });
  assert.equal(operation.stopped, true);
  assert.match(operation.message, /retained/);
});

async function handlers(file, names, mocks) {
  const source = await readFile(new URL("../" + file, import.meta.url), "utf8");
  return vm.runInNewContext(source.replace(/^import [^;]+;/gm, "").replace(/^export /gm, "") +
    "\n({" + names + "})", { URL, ...mocks });
}

test("mixed DOM groups cannot cache an excluded sibling; missing writes defer; diagnostics are nonfatal", async () => {
  const matched = { processingStatus: "matched", eventId: "real" };
  const excluded = { processingStatus: "ignored", matchedConfidence: "out_of_selected_scope" };
  let replies = [matched, excluded, { processingStatus: "matched" }];
  const { POST } = await handlers("app/api/connector/events/route.js", "POST", {
    requireConnector: async () => ({}),
    expandConnectorEventInputs: ([event]) => Array(event.size).fill(event),
    recordConnectorEvents: async () => replies,
    dispatchAlerts: () => {},
    recordDiagnosticLog: async () => { throw new Error("logger unavailable"); },
    errorJson: (error) => { throw error; }, json: (value) => value
  });
  const request = { json: async () => ({ events: [{ size: 2 }, { size: 1 }] }) };
  const first = await POST(request);
  assert.equal(first.results[0].matchedConfidence, "out_of_selected_scope");
  assert.equal(first.results[1].processingStatus, "deferred");
  replies = [matched, matched];
  const second = await POST(request);
  assert.equal(second.results.length, 2);
  assert.ok(second.results.every(r => r.processingStatus === "deferred"));
});

test("a healthy poll reads one row, and cancellation wins against completion data", async () => {
  const calls = [];
  let state = { job_id: "j1", status: "running", claimed_by: "browser", requested_by: "QA",
    channels: ["Apps"], attempt_count: 1, lease_expires_at: new Date(Date.now() + 60000).toISOString() };
  const sql = async (parts, ...args) => {
    calls.push(parts.join("?"));
    if (calls.at(-1).includes("UPDATE connector_scan_jobs")) {
      assert.match(calls.at(-1), /AND attempt_count =/);
      assert.equal(args[0], "cancelled");
      assert.ok(args.includes(JSON.stringify({ cancelled: true })));
      return [{ ...state, status: args[0] }];
    }
    return [state];
  };
  const control = await handlers("lib/connector-control.js", "getConnectorScanJob, updateConnectorScanJob", {
    ensureSchema: async () => {}, getSql: () => sql, toJson: JSON.stringify,
    fromJson: (value, fallback) => value ?? fallback, jobCoverage
  });
  assert.equal((await control.getConnectorScanJob("j1")).status, "running");
  assert.equal(calls.length, 1);
  state = { ...state, status: "cancel_requested", cancel_requested_at: new Date().toISOString() };
  assert.equal(await control.updateConnectorScanJob("j1", "wrong", job), null);
  assert.equal((await control.updateConnectorScanJob("j1", "browser", job)).status, "cancelled");
});

test("scan cancellation requires the original reviewer before any cancellation write", async () => {
  let writes = 0;
  const { POST } = await handlers("app/api/scan/cancel/route.js", "POST", {
    requireSession: async () => ({ actorName: "Other" }), getSql: () => async () => [{ actor_name: "QA" }],
    requestScanCancellation: async () => { writes++; },
    json: (_, init) => init, errorJson: error => { throw error; }
  });
  const response = await POST({ json: async () => ({ scanId: "scan-1234" }) });
  assert.equal(response.status, 403);
  assert.equal(writes, 0);
});
