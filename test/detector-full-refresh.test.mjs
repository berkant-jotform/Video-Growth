import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runFinishCheckWorkflow, followStudioJob } from "../lib/finish-check-workflow.mjs";

const source = await readFile(new URL("../components/DetectorPage.jsx", import.meta.url), "utf8");
const handlers = source.slice(source.indexOf("  function rememberActiveScanId("),
  source.indexOf("  function recoverInvalidatedExtensionContext("));
const noop = () => {};

// Use the real dashboard handlers and workflow without mounting network effects.
function dashboard({ rebuild = false, studio, scan, manual = false } = {}) {
  const requests = [], saved = new Map(), stages = [], reads = [];
  const ctx = vm.createContext({
    runFinishCheckWorkflow, followStudioJob, AbortSignal,
    checkRunning: { current: false }, cancelRequestedRef: { current: false },
    activeConnectorJobIdRef: { current: "" }, activeScanIdRef: { current: "" },
    scanPosting: { current: false }, lifetime: { current: new AbortController() },
    displayedRuns: { current: [] }, lastScan: null, session: null, scanning: false, stoppingScan: false,
    manualScope: manual, manualChannels: ["Sign"], autoScope: !manual, monitoringEnabled: true,
    scanChannels: ["Jotform"], scanType: "title", refreshThumbnails: rebuild,
    connectorStatus: [], extensionBridge: {}, connectorSupportsDurableJobs: () => true,
    readMonitoring: async () => {
      ctx.monitorReads++;
      return { primaryId: "primary", connectorId: "personal", channels: ["Jotform"] };
    },
    monitorReads: 0, selectConnectorTarget: () => "shared", versionAtLeast: () => false,
    extensionCommandLoadingText: () => "", titleCase: value => value, notifyCheck: noop,
    setCheckOperation: stage => stages.push(typeof stage === "function" ? stage(stages.at(-1)) : stage),
    setStoppingScan: noop, setError: message => { ctx.error = message; }, setNotice: noop,
    setScanInfo: noop, setLastScan: noop, setScanProgress: noop, setExtensionRequest: noop,
    setScanning: value => { ctx.scanning = value; },
    ACTIVE_SCAN_STORAGE_KEY: "scan", ACTIVE_JOB_STORAGE_KEY: "studio",
    window: { sessionStorage: { setItem: (k, v) => saved.set(k, v), removeItem: k => saved.delete(k) },
      scrollTo: noop, matchMedia: () => ({ matches: true }) },
    refresh: async () => {
      reads.push(true);
      return { ok: true, runs: reads.length === 1 ? [] :
        [{ testId: "new", channel: "Apps", testType: "thumbnail", queueStatus: "confirmed_finished" }] };
    },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body || "{}");
      requests.push({ url, method: options.method, body });
      if (url === "/api/scan") return scan ? scan() : Response.json({ ok: true });
      if (url === "/api/scan/cancel") return Response.json({ ok: true, scan: body });
      if (url === "/api/connector/jobs") return Response.json({ ok: true, job: {
        jobId: "job", status: options.method === "DELETE" ? "cancel_requested" : "queued" } });
      if (url === "/api/connector/jobs?jobId=job") return Response.json({ ok: true, job: {
        jobId: "job", ...await studio() } });
      throw new Error("Unexpected request: " + url);
    }
  });
  vm.runInContext(handlers, ctx);
  return { ctx, requests, saved, stages, reads };
}

test("Full refresh bypasses filters, waits for Studio and rereads late confirmations without a second scan", async () => {
  assert.match(source, /full-refresh-button[^\n]*checkForFinishedTests\(\{ full: true \}\)/);
  for (const rebuild of [false, true]) {
    const pending = Promise.withResolvers();
    const { ctx, requests, stages, saved, reads } = dashboard({ rebuild, studio: () => pending.promise });
    const check = ctx.checkForFinishedTests({ full: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 1);
    assert.equal(ctx.monitorReads, 0);
    assert.deepEqual(requests[0].body, { channels: [], testType: "all", mode: "notifications", targetConnectorId: "shared" });
    const { scanId, ...scope } = requests[1].body;
    assert.ok(scanId);
    assert.deepEqual(scope, { channels: [], channel: "all", testType: "all", refreshThumbnails: rebuild });
    assert.equal(saved.get("studio"), "job");
    assert.equal(stages.at(-1).running, true);
    pending.resolve({ status: "completed", channels: ["Apps"], result: { scanId: "read", coverage: [{
      jobId: "job", scanId: "read", channel: "Apps", expectedChannelId: "UCApps", observedChannelId: "UCApps",
      readVerified: true, readMethod: "rows", checkedAt: new Date().toISOString(), status: "checked", committed: true
    }] } });
    await check;
    assert.equal(stages.at(-1).extension, "ok");
    assert.equal(stages.at(-1).newlyFinished, 1);
    assert.equal(requests.length, 3);
    assert.equal(reads.length, 2);
    assert.equal(saved.size, 0);
  }
});

test("a missed or partial Studio read does not masquerade as a verified full refresh", async () => {
  for (const status of ["failed", "partial"]) {
    const { ctx, stages } = dashboard({ studio: () => ({ status, error: "Studio unavailable" }) });
    await ctx.checkForFinishedTests({ full: true });
    const last = stages.at(-1);
    assert.equal(last.refresh, "ok");
    assert.equal(last.extension, "warn");
    assert.equal(last.extensionStatus, status);
    assert.match(last.message, /Studio unavailable|Partial Studio/);
  }
});

test("missed full checks warn even with recent data and never narrow passive coverage to the selected filter", () => {
  const { core, presetReact } = createRequire(import.meta.url)("next/dist/compiled/babel/bundle");
  const ui = source.slice(source.indexOf("function QueueTrustState("), source.indexOf("function UnifiedCheckStatus("));
  const Trust = vm.runInNewContext(core().transformSync(ui, {
    configFile: false, babelrc: false, presets: [presetReact()]
  }).code + "\nQueueTrustState", { React, isCachedSourceWarning: () => false });
  const operation = { channels: [], testType: "all", extension: "warn", extensionStatus: "failed", refresh: "ok" };
  const coverage = source.slice(source.indexOf("  const coveredChannels ="), source.indexOf("  const failedScan ="));
  const names = source.slice(source.indexOf("function coverageChannelNames("), source.indexOf("function findWatcherForChannel("));
  const checked = vm.runInNewContext(names + coverage + "\nrecentPassiveStudioData", {
    checkOperation: operation, connectorConfig: { channels: ["Jotform", "Apps"] }, scanChannels: ["Jotform"],
    connectorStatus: [], clock: Date.now(), scanType: "title", displayChannel: name => name,
    compareChannels: () => 0, hasFreshConnectorData: (_, channels, now, maxAge, type) => [type, ...channels]
  });
  assert.deepEqual(Array.from(checked), ["all", "Jotform", "Apps"]);
  for (const recentPassiveStudioData of [true, false]) {
    const html = renderToStaticMarkup(React.createElement(Trust, { operation, recentPassiveStudioData }));
    assert.match(html, /Live Studio check missed/);
  }
});

test("daily Auto, manual and per-channel checks keep their scope and ignore the rebuild checkbox", async () => {
  for (const [mode, channel] of [["auto", "Jotform"], ["manual", "Sign"], ["lane", "Apps"]]) {
    const { ctx, requests } = dashboard({ manual: mode === "manual", rebuild: true, studio: () => ({ status: "partial" }) });
    if (mode === "lane") await ctx.scanChannelNow([channel]);
    else await ctx.checkForFinishedTests();
    const [job, scan] = requests.map(r => r.body);
    assert.equal(ctx.monitorReads, Number(mode === "auto"));
    assert.equal(job.mode, mode === "auto" ? "monitoring" : "notifications");
    assert.deepEqual(job.channels, [channel]);
    assert.deepEqual(scan.channels, job.channels);
    assert.equal(job.testType, mode === "lane" ? "all" : "title");
    assert.equal(scan.testType, job.testType);
    assert.equal(scan.refreshThumbnails, false);
  }
});

test("Stop cancels both stored IDs, blocks duplicate clicks and releases both locks for restart", async () => {
  const scan = Promise.withResolvers(), studio = Promise.withResolvers();
  const { ctx, requests, saved, stages } = dashboard({ scan: () => scan.promise, studio: () => studio.promise });
  const check = ctx.checkForFinishedTests({ full: true });
  await new Promise(resolve => setImmediate(resolve));
  await ctx.checkForFinishedTests({ full: true });
  assert.equal(requests.length, 3);
  assert.equal(saved.size, 2);
  await ctx.stopChecking();
  assert.deepEqual(requests.slice(3), [
    { url: "/api/connector/jobs", method: "DELETE", body: { jobId: saved.get("studio") } },
    { url: "/api/scan/cancel", method: "POST", body: { scanId: saved.get("scan") } }
  ]);
  scan.resolve(Response.json({ cancelled: true }));
  studio.resolve({ status: "cancelled" });
  await check;
  assert.equal(stages.at(-1).stopped, true);
  assert.equal(saved.size, 0);
  assert.equal(ctx.checkRunning.current, false);
  assert.equal(ctx.error, "");
});

test("a pending Studio job resumes without submitting a second job or queue scan", async () => {
  const { ctx, requests } = dashboard({ studio: () => ({ status: "partial" }) });
  ctx.activeConnectorJobIdRef.current = "job";
  await ctx.checkForFinishedTests({ full: true });
  assert.deepEqual(requests.map(request => request.url), ["/api/connector/jobs?jobId=job"]);
  assert.equal(ctx.activeConnectorJobIdRef.current, "");
});
