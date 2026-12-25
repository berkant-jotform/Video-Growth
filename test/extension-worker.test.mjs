import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { webcrypto } from "node:crypto";
import * as core from "../extension/reliability-core.js";
import { sanitizeReceipts } from "../lib/channel-receipts.mjs";

const source = file => readFileSync(new URL("../extension/" + file, import.meta.url), "utf8");
const id = "UC1234567890123456789012";
const other = "UC1234567890123456789013";
const url = "https://studio.youtube.com/channel/" + id;
const watcherTabs = [{ label: "Apps", url }];
const scope = { channels: ["Apps"], testType: "all" };
const context = { watcherTabs, scope, scanId: "scan-1" };
const event = { channelId: id, notificationId: "native:one", rawText: "A/B test won Making your first form: We updated your video to use the winner." };
const second = { ...event, notificationId: "native:two" };
const persisted = { processingStatus: "matched", eventId: "saved" };
const ok = (...results) => ({ ok: true, results });

test("offline review exports distinct finish evidence without tokens or delivery metadata", async () => {
  const item = { event: { ...event, connectorToken: "SECRET", sourceTabId: 4 }, reason: "PRIVATE", scope };
  const original = structuredClone(item);
  const result = await core.offlineReviewSnapshot([item, item, { event: { ...event, channelId: "" } }]);
  assert.equal(result.format, "video-growth-offline-finishes-v1");
  assert.equal(result.events.length, 1);
  assert.match(result.events[0].id, /^[a-f0-9]{64}$/);
  assert.equal(result.events[0].rawText, event.rawText);
  assert.ok(!/SECRET|PRIVATE|sourceTabId|scope/.test(JSON.stringify(result)));
  assert.deepEqual(item, original);
});

function storage(data) {
  return {
    get: async keys => structuredClone(Object.fromEntries(keys.filter(key => key in data).map(key => [key, data[key]]))),
    set: async updates => { Object.assign(data, structuredClone(updates)); },
    remove: async key => { delete data[key]; }
  };
}

// Evaluate the actual service worker with isolated Chrome storage and no network.
function worker({ local = {}, send = () => ok(persisted), tabs = [], capture, jobs, verify, session, config = {}, profile = {}, clock = Date, primaryId = "", appUrl = "https://example.invalid" } = {}) {
  const requests = [];
  const noop = { addListener() {} };
  const runtime = { getURL: file => "chrome-extension://fixture/" + file, onStartup: noop, onInstalled: { addListener(fn) { runtime.install = fn; } },
    onMessage: { addListener(fn) { runtime.dispatch = fn; } } };
  const chrome = {
    storage: { local: storage(local), session: session && storage(session), sync: storage({ appUrl, connectorId: "device" }) },
    runtime, alarms: { onAlarm: { addListener(fn) { runtime.alarm = fn; } }, get: async () => null, create() {} },
    tabs: { onUpdated: noop, get: async tabId => tabs.find(tab => tab.id === tabId),
      query: async ({ url }) => String(url).startsWith("https://studio.") ? tabs : [],
      sendMessage: async (tabId, message) => message.type === "studio-tab-status" ? {} : capture(tabId) },
    scripting: { executeScript: async () => [{ result: { loaded: true, version: core.EXTENSION_VERSION } }] }
  };
  local.connectorToken = "fixture";
  const sandbox = vm.createContext({
    ...core, chrome, Date: clock, crypto: webcrypto, navigator: { userAgent: "fixture" }, URL, AbortController, setTimeout, clearTimeout,
    // Imported functions otherwise use the host clock outside the worker VM.
    shouldRetryOutboxItem: item => core.shouldRetryOutboxItem(item, clock.now()),
    nextRetryAt: attempts => core.nextRetryAt(attempts, clock.now()),
    fetch: async (target, init) => {
      if (target === "chrome-extension://fixture/monitoring.json") return {ok:true,json:async()=>({primaryId})};
      const { pathname: path, search } = new URL(target);
      const body = JSON.parse(init.body || "{}");
      requests.push({ path, search, body, headers: init.headers, method: init.method });
      if (path.endsWith("/config") && config.transportFailure) throw new TypeError("Failed to fetch");
      const payload = path.endsWith("/events") ? await send(body) :
        path.endsWith("/config") ? { ok: true, channels: ["Apps"], watcherTabs, ...config } :
        path.endsWith("/runtime-config") ? { ok: true, runtimeConfig: profile } :
        path.endsWith("/verify") ? await verify?.(body) ?? { ok: true, job: null } :
        path.includes("/jobs/") ? await jobs(path, body) : { ok: true };
      return { ok: !payload?.httpError, status: payload?.httpError || 200, json: async () => payload };
    }
  });
  vm.runInContext(source("background.js").replace(/^import [^;]+;/, ""), sandbox);
  return { ...sandbox, local, requests, dispatch: runtime.dispatch };
}

test("open-tabs-only never creates watcher or deep-scan tabs, even during worker recovery", async () => {
  const w = worker();
  let created = 0;
  w.chrome.tabs.create = async () => { created++; throw new Error("Should not open"); };
  const scan = await w.runLocalScan({type:"scan-studio-tab", openTabsOnly:true});
  assert.equal(created, 0);
  assert.equal(scan.status, "partial");
  assert.equal(scan.receipts[0].status, "missing");
  assert.match(source("popup.js"), /type: "scan-studio-tab"[^\n]+openTabsOnly: true/);
});

test("only positive read evidence with matching case-sensitive IDs earns a committed receipt", () => {
  const tab = { ok: true, diagnostics: { channelId: id, readMethod: "accessibility", menuOpened: false } };
  const receipt = (...tabs) => core.channelReceipts(tabs, context)[0];
  assert.equal(receipt(tab).status, "checked");
  assert.equal(receipt({ ...tab, diagnostics: { channelId: id, readMethod: "empty" } }).committed, true);
  assert.equal(receipt({ ...tab, diagnostics: { channelId: id, menuOpened: true } }).readVerified, false);
  assert.equal(receipt({ ok: true, diagnostics: { channel: "Apps", readMethod: "rows" } }).status, "missing");
  const failed = { expectedChannelId: id, identityConflict: true, diagnostics: { channelId: other, readMethod: "rows" } };
  assert.equal(receipt(failed).observedChannelId, other);
  assert.equal(receipt(failed).status, "error");
  assert.equal(receipt(failed, tab).status, "checked");
  assert.equal(receipt({ ...tab, deferred: 1 }).committed, false);
  assert.equal(core.finalJobStatus([]), "partial");
  assert.equal(core.channelIdentityMatches({ channelId: "UCAb" }, { channelId: "UCab" }), false);
});

test("synthetic identity follows occurrence, not changing age; distinct native IDs never collapse", () => {
  const synthetic = { ...event, notificationId: "synthetic:abc", observedAt: "2026-07-03T12:00Z", notificationAge: { label: "23 hours ago" } };
  const key = core.stableEventKey(synthetic);
  assert.equal(key, core.stableEventKey({ ...synthetic, observedAt: "2026-07-04T12:00Z", notificationAge: "2 days ago" }));
  assert.notEqual(key, core.stableEventKey({ ...synthetic, observedAt: "2026-07-22T12:00Z" }));
  assert.notEqual(core.stableEventKey(event), core.stableEventKey(second));
});

test("only persisted inputs enter recent keys; scoped ignores can be read again", async () => {
  const w = worker({ send: body => body.testTypeScope === "title" ?
    ok(persisted, { processingStatus: "ignored", matchedConfidence: "out_of_selected_scope" }) :
    ok({ processingStatus: "unmatched", eventId: "unresolved" }) });
  const result = await w.postEvents([event, second], url, { channelScope: ["Apps"], testTypeScope: "title" });
  assert.equal(result.accepted, 1);
  assert.equal(result.ignored, 1);
  const again = await w.postEvents([event, second], url);
  assert.equal(again.duplicate, 1);
  assert.equal(again.unmatched, 1);
  assert.equal(w.requests[1].body.events[0].notificationId, second.notificationId);
});

test("persist before send, survive worker replacement, preserve original retry scope", async () => {
  const local = {};
  const first = worker({ local, send: () => {
    assert.equal(local.pendingConnectorEvents.length, 1);
    throw new Error("offline");
  } });
  const pending = await first.postEvents([event], url, { channelScope: ["Apps"], testTypeScope: "thumbnail" });
  assert.equal(pending.deferred, 1);
  const retry = worker({ local });
  await retry.flushPendingEvents();
  assert.equal(retry.requests.length, 0);
  local.pendingConnectorEvents[0].nextAttemptAt = "2000-01-01";
  await retry.flushPendingEvents();
  assert.equal(local.pendingConnectorEvents.length, 0);
  assert.deepEqual(retry.requests[0].body.channelScope, ["Apps"]);
  assert.equal(retry.requests[0].body.testTypeScope, "thumbnail");
});

test("ambiguous, malformed and missing ACKs never consume inputs; retry separately", async () => {
  const w = worker({ send: () => ok(persisted) });
  assert.equal((await w.postEvents([event, second], url)).deferred, 2);
  for (const item of w.local.pendingConnectorEvents) item.nextAttemptAt = "2000-01-01";
  await w.flushPendingEvents();
  assert.deepEqual(w.requests.map(r => r.body.events.length), [2, 1, 1]);
  for (const payload of [{}, ok({ processingStatus: "matched" }), ok({ processingStatus: "deferred" })]) {
    const retry = worker({ send: () => payload });
    await retry.postEvents([event], url);
    assert.equal(retry.local.pendingConnectorEvents.length, 1);
  }
});

test("legacy events with unknown scope are held, not silently replayed to all channels", async () => {
  const w = worker({ local: { pendingConnectorEvents: [{ event, tabUrl: url, attempts: 2 }] } });
  await w.flushPendingEvents();
  assert.equal(w.requests.length, 0);
  assert.equal((await w.pendingQueueState()).unscopedCount, 1);
  assert.equal(w.local.unscopedConnectorEvents[0].event.notificationId, event.notificationId);
  await w.postEvents([event], url, { channelScope: ["Apps"] });
  assert.equal((await w.pendingQueueState()).unscopedCount, 0);
});

const day = 86400000;
function fixtureClock() {
  return class extends Date {
    static time = Date.parse("2026-01-01T10:00:00Z");
    static now() { return this.time; }
    constructor(...args) { super(...(args.length ? args : [new.target.time])); }
  };
}

test("dedupe expires at seven days; a failed scoped retry survives four weeks but stops at day 30", async () => {
  const clock = fixtureClock();
  const local = {};
  const w = worker({ clock, local, send: body => body.testTypeScope === "title" ? {} : ok(persisted) });
  await w.postEvents([event], url);
  await w.postEvents([second], url, { testTypeScope: "title", channelScope: ["Apps"] });
  clock.time += 7 * day - 1;
  assert.equal((await w.postEvents([event], url)).duplicate, 1);
  clock.time++;
  assert.equal((await w.postEvents([event], url)).accepted, 1);
  clock.time += 21 * day;
  const after = worker({ clock, local, send: () => ({ httpError: 503 }) });
  assert.equal((await after.flushPendingEvents()).deferred, 1);
  assert.equal(after.requests[0].body.testTypeScope, "title");
  assert.deepEqual(after.requests[0].body.channelScope, ["Apps"]);
  assert.equal(local.pendingConnectorEvents[0].attempts, 2);
  await after.flushPendingEvents();
  clock.time += 2 * day;
  await after.flushPendingEvents();
  assert.equal(after.requests.length, 1);
  assert.equal(local.pendingConnectorEvents.length, 0);
  assert.equal(local.deadConnectorEvents[0].deadReason, "retry_expired");
  assert.equal((await after.pendingQueueState()).deadCount, 1);
});

test("1.1.0 upgrade preserves original deadlines, holds unknown scope and expires it once", async () => {
  const clock = fixtureClock();
  const legacy = (event, age) => ({ event, tabUrl: url, attempts: 4,
    queuedAt: new Date(clock.now() - age * day).toISOString(),
    expiresAt: new Date(clock.now() + (30 - age) * day).toISOString() });
  const local = { pendingConnectorEvents: [legacy(event, 31), legacy(second, 16)] };
  const w = worker({ clock, local, jobs: () => ({ ok: true, job: null }) });
  await w.chrome.runtime.install({ reason: "update", previousVersion: "1.1.0" });
  assert.equal(local.pendingConnectorEvents.length, 0);
  assert.equal(local.deadConnectorEvents[0].deadReason, "retry_expired");
  assert.equal(local.unscopedConnectorEvents[0].attempts, 4);
  assert.equal(w.requests.some(r => r.path.endsWith("/events")), false);
  clock.time += 14 * day;
  const after = worker({ clock, local });
  await after.flushPendingEvents();
  await after.flushPendingEvents();
  assert.equal(local.unscopedConnectorEvents.length, 0);
  assert.equal(local.deadConnectorEvents.length, 2);
  assert.equal(after.requests.length, 0);
});

test("a failed alarm creation cannot block 1.1.0 queue migration or recovery of a removed job", async () => {
  const local = {
    activeConnectorJob: { jobId: "old", status: "running", channels: ["Apps"], testType: "title" },
    pendingConnectorEvents: [{ event, tabUrl: url, attempts: 2 }]
  };
  const w = worker({ local, jobs: path => path.endsWith("/old") ? { httpError: 404 } : { ok: true, job: null } });
  w.chrome.alarms.create = async name => {
    if (name === "youtube-ab-heartbeat") throw new Error("Alarm unavailable");
  };
  await w.chrome.runtime.install({ reason: "update", previousVersion: "1.1.0" });
  assert.equal(local.activeConnectorJob, undefined);
  assert.equal(local.unscopedConnectorEvents.length, 1);
  assert.equal(w.requests.some(r => r.path.endsWith("/events")), false);
  assert.equal(w.requests.at(-1).path, "/api/connector/jobs/claim");
});

test("repeated config reads and upgrade preserve alarm deadlines and repair a missing scan alarm", async () => {
  const config = { pollMinutes: "30", commandPollMinutes: 99 };
  const w = worker({ config, local: { lastConnectorConfig: config }, jobs: () => ({ ok: true }) });
  const heartbeat = "youtube-ab-heartbeat";
  const alarms = new Map([[heartbeat, { periodInMinutes: 30 }], ["youtube-ab-command-poll", { periodInMinutes: 15 }]]);
  const created = [];
  w.chrome.alarms.get = async name => alarms.get(name);
  w.chrome.alarms.create = async (name, data) => { created.push(name); alarms.set(name, data); };
  await w.chrome.runtime.install({ reason: "update", previousVersion: "1.1.0" });
  for (let i = 0; i < 3; i++) await w.fetchConnectorConfig(await w.getSettings());
  assert.deepEqual(created, []);
  alarms.delete(heartbeat);
  await w.chrome.runtime.alarm({ name: "youtube-ab-command-poll" });
  assert.deepEqual(created, [heartbeat]);
  assert.equal(alarms.get(heartbeat).periodInMinutes, 30);
});

test("idle polls reuse saved watcher settings; only a deep scan downloads the active test list", async () => {
  const clock = fixtureClock();
  const config = { configRevision: "0123456789abcdef" };
  const w = worker({ clock, config, primaryId: id, tabs: [tab] });
  await w.fetchConnectorConfig(await w.getSettings());
  const reads = () => w.requests.filter(r => r.path.endsWith("/connector/config"));
  for (let minute = 0; minute < 29; minute++) {
    clock.time += 60000;
    await w.pollVideoVerification();
  }
  assert.equal(w.requests.filter(r => r.path.endsWith("/verify")).length, 29);
  assert.equal(reads().length, 1);
  clock.time += 60000;
  await w.pollVideoVerification();
  await w.deepScanActiveVideos();
  assert.deepEqual(reads().map(r => r.search), ["?tests=0", "?tests=0", ""]);
});

test("once a day, tests that reached two weeks are read, only on channels already open", async () => {
  const clock = fixtureClock();
  const w = worker({ clock, primaryId: id, tabs: [tab], config: { configRevision: "0123456789abcdef", activeTests: [
    { videoId: "dueVideo001", channel: "Apps", youtubeChannelId: id, testType: "title" }] } });
  const opened = [];
  w.chrome.tabs.create = async ({ url: page }) => { opened.push(page); throw new Error("fixture stops here"); };
  const dueReads = () => w.requests.filter(r => r.search === "?tests=due").length;
  await w.checkDueTests();
  assert.deepEqual(opened, ["https://studio.youtube.com/video/dueVideo001/edit"]);
  await w.checkDueTests();
  clock.time += 19 * 3600000;
  await w.checkDueTests();
  assert.equal(dueReads(), 1);
  clock.time += 2 * 3600000;
  await w.checkDueTests();
  assert.equal(dueReads(), 2);
  const closed = worker({ clock, primaryId: other, tabs: [] });
  await closed.checkDueTests();
  assert.equal(closed.requests.filter(r => r.search === "?tests=due").length, 0);
});

test("simultaneous flush, duplicate post, and new capture do not overwrite or double-send", async () => {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  const w = worker({ send: async () => { await barrier; return ok(persisted); } });
  const first = w.postEvents([event], url);
  await new Promise(resolve => setImmediate(resolve));
  const work = [first, w.flushPendingEvents(), w.postEvents([event], url), w.postEvents([second], url)];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.local.pendingConnectorEvents.length, 2);
  release();
  await Promise.all(work);
  assert.equal(w.local.pendingConnectorEvents.length, 0);
  assert.deepEqual(w.requests.flatMap(r => r.body.events.map(item => item.notificationId)), ["native:one", "native:two"]);
});

const tab = { id: 1, status: "complete", url };
const captured = { ok: true, events: [event], diagnostics: { url, channelId: id, readMethod: "accessibility", checkedAt: "2026-12-14T10:00:00Z" } };

const heartbeat = { name: "youtube-ab-heartbeat" };
const poll = { name: "youtube-ab-command-poll" };

test("quota outage keeps capturing verified open channels via the alarm and replays after restart", async () => {
  const clock = fixtureClock();
  const local = {};
  const config = { configRevision: "0123456789abcdef" };
  const w = worker({ local, clock, config, primaryId: id, tabs: [tab], capture: () => captured });
  w.chrome.tabs.create = async () => assert.fail("Offline scans must reuse existing tabs.");
  await w.fetchConnectorConfig(await w.getSettings());
  clock.time += 13 * day;
  Object.assign(config, { httpError: 503, type: "database_quota_exceeded" });
  w.requests.length = 0;
  await w.chrome.runtime.alarm(heartbeat);
  assert.equal(local.lastStudioScanResult.diagnosis.code, "offline_capture");
  assert.equal(local.lastStudioScanResult.status, "partial");
  assert.equal(local.lastStudioScanResult.receipts[0].readVerified, true);
  assert.equal(local.lastStudioScanResult.receipts[0].committed, false);
  assert.equal(local.verifiedBellTimes[id], undefined);
  assert.equal(local.lastStudioScanResult.witnesses, undefined);
  assert.equal(w.requests.filter(request => request.path.endsWith("/config")).length, 1);
  assert.equal(w.requests.some(request => /\/(events|heartbeat|runtime-config)$/.test(request.path)), false);
  assert.equal((await w.buildControlStatus()).pending.count, 1);
  assert.deepEqual(local.pendingConnectorEvents[0].scope, { channels: ["Apps"], testType: "all" });
  const repeat = await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true });
  assert.equal(repeat.diagnosis.code, "offline_capture");
  assert.equal((await w.pendingQueueState()).count, 1);

  clock.time += 2 * day;
  const restarted = worker({ local, clock, primaryId: id });
  assert.equal((await restarted.flushPendingEvents()).accepted, 1);
  assert.equal((await restarted.flushPendingEvents()).accepted, 0);
  assert.equal((await restarted.pendingQueueState()).count, 0);
  const submissions = restarted.requests.filter(request => request.path.endsWith("/events"));
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0].body.channelScope, ["Apps"]);
  assert.equal(submissions[0].body.events[0].notificationId, event.notificationId);
});

test("2.2.2 cache works only for this production device; empty reads stay local", async () => {
  const clock = fixtureClock();
  const local = {
    lastConnectorConfigAt: new clock().toISOString(),
    lastConnectorConfig: { configRevision: "0123456789abcdef", watcherTabs, connectorStatus: [{ connectorId: "device" }] }
  };
  const config = { httpError: 503, type: "database_quota_exceeded" };
  const w = worker({ appUrl: "https://video-growth.vercel.app", clock, local, config, primaryId: id,
    tabs: [tab], capture: () => ({ ...captured, events: [], diagnostics: { ...captured.diagnostics, readMethod: "empty" } }) });
  const scan = await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true });
  assert.equal(scan.receipts[0].readVerified, true);
  assert.equal(scan.receipts[0].committed, false);
  assert.equal(local.verifiedBellTimes[id], undefined);
  local.lastConnectorConfig.connectorStatus = [{ connectorId: "someone-else" }];
  assert.equal((await w.scanConfig(await w.getSettings())).offlineCapture, false);
});

test("quota fallback rejects other failures, stale configuration, and a tab that reports the wrong channel", async () => {
  const clock = fixtureClock();
  let reads = 0;
  const config = { configRevision: "0123456789abcdef" };
  const w = worker({ clock, config, primaryId: id, tabs: [tab], capture: () => {
    reads++;
    return { ...captured, diagnostics: { ...captured.diagnostics, channelId: other } };
  } });
  await w.fetchConnectorConfig(await w.getSettings());
  for (const [httpError, type] of [[401, "unauthorized"], [503, "database_unavailable"], [500, "database_quota_exceeded"]]) {
    Object.assign(config, { httpError, type });
    assert.notEqual((await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true })).diagnosis.code, "offline_capture");
  }
  assert.equal(reads, 0);
  Object.assign(config, { httpError: 503, type: "database_quota_exceeded" });
  const wrongChannel = await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true });
  assert.equal(wrongChannel.tabs[0].identityConflict, true);
  assert.equal(wrongChannel.receipts[0].readVerified, false);
  assert.equal((await w.pendingQueueState()).count, 0);
  clock.time += 22 * day;
  assert.notEqual((await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true })).diagnosis.code, "offline_capture");
  assert.equal(reads, 1);
});

const noJob = () => ({ ok: true, job: null });
const verifyJob = { jobId: "video-job", caseId: "case", revision: 4, leaseToken: "lease",
  videoId: "abcdefghijk", channelId: id, expiresAt: "2099-01-01T00:00:00Z" };
const editUrl = "https://studio.youtube.com/video/abcdefghijk/edit";
const pageEvent = { ...event, source: "studio_page_status", structuredStatus: true, verifiedStatusElement: true,
  videoId: verifyJob.videoId, url: editUrl, rawText: "Test finished. Ran from March 11, 2026 to March 20, 2026." };

test("a production quota survives a later transport failure and binds an open editor to the saved primary", async () => {
  const jotformId = "UCh04CepWeaJT7wJUIgnmzJQ";
  const clock = fixtureClock();
  const local = {};
  const dashboard = "https://video-growth.vercel.app";
  const config = { httpError: 503, type: "database_quota_exceeded" };
  const w = worker({ local, appUrl: dashboard, primaryId: jotformId, config, clock,
    tabs: [{ id: 1, status: "complete", url: editUrl },
      { id: 2, status: "complete", url: "https://studio.youtube.com/channel/" + other }] });
  const captures = [];
  w.chrome.tabs.sendMessage = async (tabId, message) => {
    assert.equal(tabId, 1);
    if (message.type === "studio-tab-status") return { channelId: jotformId, url: editUrl };
    captures.push(tabId);
    return { ...captured, events: [{ ...event, channelId: jotformId }],
      diagnostics: { ...captured.diagnostics, url: editUrl, channelId: jotformId } };
  };
  const settings = await w.getSettings();
  const initial = await w.scanConfig(settings);
  assert.equal(initial.offlineCapture, true);
  assert.equal(initial.watcherTabs[0].label, "Jotform");
  assert.equal(local.lastConnectorQuota.appUrl, dashboard);
  config.transportFailure = true;
  const scan = await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true });
  assert.equal(scan.diagnosis.code, "offline_capture");
  assert.match(scan.diagnosis.message, /^1 of 1 open Studio channels read locally/);
  assert.deepEqual(captures, [1]);
  assert.equal(scan.receipts[0].readVerified, true);
  assert.equal(scan.receipts[0].committed, false);
  assert.deepEqual(local.pendingConnectorEvents[0].scope, { channels: ["Jotform"], testType: "all" });
  assert.ok(!w.requests.some(request => request.path.endsWith("/events")));

  config.transportFailure = false;
  Object.assign(config, { httpError: 401, type: "unauthorized" });
  assert.equal((await w.scanConfig(settings)).code, "connection_rejected");
  config.transportFailure = true;
  assert.equal((await w.scanConfig(settings)).offlineCapture, false);
});

test("a saved production quota heartbeat supports the upgrade even when the first config request fails", async () => {
  const clock = fixtureClock();
  const config = { transportFailure: true };
  const appUrl = "https://video-growth.vercel.app";
  const local = { lastHeartbeatAt: new clock().toISOString(),
    lastHeartbeatResult: { type: "database_quota_exceeded" } };
  const w = worker({ clock, local, config, appUrl, primaryId: "UCh04CepWeaJT7wJUIgnmzJQ" });
  assert.equal((await w.scanConfig(await w.getSettings())).offlineCapture, true);
  const noMatchingPrimary = worker({ clock, local, config, appUrl, primaryId: other });
  assert.equal((await noMatchingPrimary.scanConfig(await noMatchingPrimary.getSettings())).offlineCapture, false);
  const different = worker({ clock, local, config, primaryId: "UCh04CepWeaJT7wJUIgnmzJQ" });
  assert.equal((await different.scanConfig(await different.getSettings())).offlineCapture, false);
  clock.time += 2 * day;
  assert.equal((await w.scanConfig(await w.getSettings())).offlineCapture, true);
  clock.time += 20 * day;
  assert.equal((await w.scanConfig(await w.getSettings())).offlineCapture, false);
});

function verificationWorker({ job = verifyJob, local = {}, complete, read, tabs = [secondary], ...options } = {}) {
  const created = [], closed = [], activated = new Set(), updated = new Set();
  local.passiveMonitor = { checkedAt: Date.now() };
  const w = worker({ tabs, local, config: personalConfig, jobs: noJob,
    verify: body => body.action === "claim" ? { ok: true, job } : complete?.(body) || { ok: true }, ...options });
  const listeners = set => ({ addListener: fn => set.add(fn), removeListener: fn => set.delete(fn) });
  w.chrome.tabs.onActivated = listeners(activated);
  w.chrome.tabs.onUpdated = listeners(updated);
  w.chrome.tabs.create = async data => {
    const temp = { ...tab, ...data, id: 100 + created.length, windowId: 4 };
    created.push(temp);
    tabs.push(temp);
    return temp;
  };
  w.chrome.tabs.remove = async tabId => {
    closed.push(tabId);
    tabs.splice(tabs.findIndex(t => t.id === tabId), 1);
  };
  w.chrome.tabs.sendMessage = async (tabId, message) => {
    const current = tabs.find(t => t.id === tabId);
    if (message.type === "studio-tab-status") return {};
    return read ? read({ w, current, message, activated, updated }) : { ok: true, event: pageEvent };
  };
  return { w, created, closed, pollOnce: () => w.chrome.runtime.alarm(poll),
    calls: () => w.requests.filter(r => r.path.endsWith("/verify")).map(r => r.body) };
}

test("idle poll prioritizes normal jobs, claims only primary and open watched IDs, never auto-posts a temporary capture", async () => {
  const config = { watcherTabs: [...personalConfig.watcherTabs, { label: "Closed", url: url.slice(0,-1) + "9" }] };
  const messages = [];
  const v = verificationWorker({ config, tabs: [secondary, { ...secondary, id: 3 }],
    job: { ...verifyJob, url: "https://example.invalid/ignore" }, read: async ({ w, message, current }) => {
      messages.push(message.type);
      await new Promise(resolve => w.dispatch({ type: "studio-notifications", events: [pageEvent] }, { tab: current }, resolve));
      return { ok: true, event: pageEvent };
    } });
  await v.pollOnce();
  assert.equal(v.w.requests[0].path, "/api/connector/jobs/claim");
  assert.equal(v.w.requests[0].body.capabilities.targetedVerification, true);
  const [claim, done] = v.calls();
  assert.deepEqual(claim, { action: "claim", connectorId: "device", channelIds: [id, other] });
  const { expiresAt, ...identity } = verifyJob;
  assert.deepEqual(done, { ...identity, connectorId: "device", action: "complete", status: "verified", event: pageEvent });
  assert.ok(v.w.requests.filter(r => r.path.endsWith("/verify")).every(r =>
    r.method === "POST" && r.headers.Authorization === "Bearer fixture"));
  assert.deepEqual(messages, ["verify-studio-video"]);
  assert.deepEqual(v.created.map(t => [t.url,t.active]), [[editUrl,false]]);
  assert.deepEqual(v.closed, [100]);
  assert.equal(v.w.requests.some(r => r.path.endsWith("/events")), false);
  assert.equal(v.w.local.pendingVerification, undefined);
});

test("a normal job or a busy local check prevents a verification claim", async () => {
  const normal = verificationWorker({ tabs: [tab], read: () => emptyBell(tab),
    jobs: (_, body) => ({ ok: true, job: { jobId: "normal", channels: ["Jotform"], status: body.status || "running" } }) });
  await normal.pollOnce();
  assert.deepEqual(normal.calls(), []);
  const busy = verificationWorker({ tabs: [tab], read: () => emptyBell(tab) });
  const local = busy.w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true });
  await busy.w.pollVideoVerification();
  await local;
  assert.deepEqual(busy.calls(), []);
});

test("verification rejects bell, wrong account, unrelated video, missing element and invalid or closed targets", async () => {
  for (const changed of [{ source: "studio_notification" }, { channelId: other }, { videoId: "xxxxxxxxxxx" },
    { verifiedStatusElement: false }, { url }, { pageIdentity: { url: editUrl, channelId: other } }]) {
    const v = verificationWorker({ read: () => ({ ok: true, event: { ...pageEvent, ...changed } }) });
    await v.pollOnce();
    assert.equal(v.calls()[1].status, "unresolved");
    assert.equal(v.calls()[1].event, null);
  }
  for (const changed of [{ videoId: "../bad-path" }, { channelId: other }, { expiresAt: "2000-01-01" }]) {
    const v = verificationWorker({ tabs: [tab], job: { ...verifyJob, ...changed } });
    await v.pollOnce();
    assert.equal(v.created.length, 0);
    assert.ok(!v.calls()[1] || v.calls()[1].status === "cancelled");
  }
});

test("offline completion replays the exact lease on a new worker without repeating the read", async () => {
  const local = {};
  const first = verificationWorker({ local, complete: () => { throw new Error("offline"); } });
  await first.pollOnce();
  assert.equal(local.pendingVerification.body.status, "verified");
  const next = verificationWorker({ local });
  await next.pollOnce();
  assert.deepEqual(next.calls(), [first.calls()[1]]);
  assert.deepEqual(next.created, []);
  assert.equal(local.pendingVerification, undefined);
});

test("a takeover or a navigation away and back forfeits closure and any verification", async () => {
  for (const action of ["activate", "pin", "navigate", "reload"]) {
    const v = verificationWorker({ read: ({ current, activated, updated }) => {
      if (action === "activate") for (const fn of activated) fn({ tabId: current.id });
      else for (const fn of updated) fn(current.id, action === "pin" ? { pinned: true } :
        action === "reload" ? { status: "loading" } : { url: "https://accounts.google.com/" });
      return { ok: true, event: pageEvent };
    } });
    await v.pollOnce();
    assert.deepEqual(v.closed, []);
    assert.equal(v.calls()[1].status, "cancelled");
    assert.equal(v.calls()[1].event, null);
  }
});

test("fresh dashboard failure or unread response continues to longer existing-tab retry", async () => {
  for (const fail of ["unread", "exception", "not-ready"]) {
    const reads = [];
    const v = verificationWorker({ tabs: [tab], profile: { openYoutubeFallback: true },
      read: ({ current, message }) => {
        reads.push([current.id, message.runtimeConfig.waitForRowsMs]);
        if (current.id === 100 && fail === "exception") throw new Error("Transient failure");
        if (current.id === 100 && fail === "not-ready") return { ok: false, error: "Still loading" };
        return reads.length === 3 ? emptyBell(current) : unread;
      } });
    const scan = await v.w.requestStudioScrapeGuarded({ passive: true });
    assert.deepEqual(reads, [[1,4500],[100,4500],[1,7000]]);
    assert.equal(scan.receipts[0].committed, true);
    assert.deepEqual(v.closed, [100]);
  }
});

test("a sleeping source leaves the longer retry on one owned dashboard", async () => {
  const reads = [];
  const v = verificationWorker({ tabs: [{ ...tab, discarded: true }], profile: { openYoutubeFallback: true },
    read: ({ current, message }) => {
      reads.push([current.id, message.runtimeConfig.waitForRowsMs]);
      return reads.length === 2 ? emptyBell(current) : unread;
    } });
  const scan = await v.w.requestStudioScrapeGuarded({ passive: true });
  assert.deepEqual(reads, [[100,4500],[100,7000]]);
  assert.equal(scan.receipts[0].committed, true);
  assert.deepEqual(v.closed, [100]);
});

test("restart cleans only the marked, untouched original document and acknowledges interruption once", async () => {
  for (const changed of ["none", "reused", "activated", "pinned", "navigating"]) {
    const owner = { tabId: 99, url: editUrl, windowId: 8, nonce: "original", lastAccessed: 10 };
    const current = { ...tab, ...owner, id: 99, active: false };
    if (changed === "activated") current.lastAccessed++;
    if (changed === "pinned") current.pinned = true;
    if (changed === "navigating") current.pendingUrl = url;
    const session = { temporaryStudioTab: owner };
    const { expiresAt, ...identity } = verifyJob;
    const body = { ...identity, action: "complete", connectorId: "device", event: null, status: "unresolved" };
    const local = { pendingVerification: { appUrl: "https://example.invalid", body, expiresAt: Date.parse(expiresAt) } };
    const v = verificationWorker({ local, session, tabs: [current] });
    v.w.chrome.scripting.executeScript = async () => [{ result: changed === "reused" ? "different" : owner.nonce }];
    await v.pollOnce();
    assert.deepEqual(v.closed, changed === "none" ? [99] : []);
    assert.deepEqual(v.calls(), [body]);
    assert.deepEqual(v.created, []);
    assert.equal(session.temporaryStudioTab, undefined);
  }
});

test("deep scans serialize editor reads, ignore supplied URLs and never count a page status as a bell", async () => {
  const activeTests = [verifyJob.videoId, "ZYXWVUTSRQP"].map(videoId =>
    ({ channel: "Jotform", youtubeChannelId: id, videoId, studioUrl: "https://example.invalid/" }));
  const tabs = [tab];
  const observed = [];
  const v = verificationWorker({ tabs, config: { ...personalConfig, activeTests }, read: ({ message, current }) => {
    observed.push([message.type, tabs.length]);
    return { ok: true, event: { ...pageEvent, videoId: message.videoId, url: current.url } };
  } });
  const result = await v.w.runLocalScan({ type: "deep-scan-active-videos" });
  assert.deepEqual(observed, [["verify-studio-video", 2], ["verify-studio-video", 2]]);
  assert.deepEqual(v.created.map(t => t.url), [editUrl, editUrl.replace(verifyJob.videoId, "ZYXWVUTSRQP")]);
  assert.ok(v.created.every(t => !t.active));
  assert.deepEqual(v.closed, [100,101]);
  assert.equal(result.opened, 2);
  assert.equal(result.results.some(t => t.diagnostics?.readMethod === "rows"), false);
  assert.equal(v.calls().length, 0);
  assert.equal(v.w.local.verifiedBellTimes, undefined);
});

test("unread or failed checks and heartbeats preserve the last successful bell timestamp", async () => {
  let good = true;
  const w = worker({ tabs: [tab], capture: () => good ? captured : { ...unread, diagnostics: { ...unread.diagnostics, channelId: other } } });
  await w.requestStudioScrapeGuarded({ passive: true });
  const verifiedAt = w.local.verifiedBellTimes[id];
  assert.equal(verifiedAt, captured.diagnostics.checkedAt);
  good = false;
  await w.requestStudioScrapeGuarded({ passive: true });
  await w.sendHeartbeat();
  assert.equal(w.local.lastStudioScanResult.status, "partial");
  assert.equal(w.local.verifiedBellTimes[id], verifiedAt);
});

test("targeted reader waits for exact editor evidence and does not use a menu or title", async () => {
  const c = content();
  c.location.href = editUrl;
  c.detectChannelId = () => id;
  c.document.title = pageEvent.rawText;
  c.openNotificationMenu = () => assert.fail("Never open a bell for a video");
  assert.equal((await c.readVideoStatus({ ...verifyJob, waitMs: 0 })).ok, false);
  let ready = false;
  c.delay = async () => { ready = true; };
  c.queryAllDeep = selector => ready && selector.includes("ytcp-video-test-status") ?
    [element("Thumbnail " + pageEvent.rawText)] : [];
  const result = await c.readVideoStatus(verifyJob);
  assert.equal(result.event.verifiedStatusElement, true);
  assert.equal(result.event.runEndText, "March 20, 2026");
  assert.equal(result.event.timePrecision, "day");
  assert.equal(result.event.explicitTestType, "thumbnail");
  assert.equal(result.event.pageIdentity.channelId, id);
  c.queryAllDeep = selector => selector.includes("ytcp-video-test-status") ?
    [element("Thumbnail A/B test won with no dates.")] : [];
  assert.equal((await c.readVideoStatus({ ...verifyJob, waitMs: 0 })).ok, false);
  c.detectChannelId = () => other;
  assert.equal((await c.readVideoStatus(verifyJob)).ok, false);
});
const unread = { ok: true, events: [], diagnostics: { url, channelId: id, readMethod: "unread" } };

const secondary = { ...tab, id: 2, url: url.replace(id, other) };
const personalConfig = { channels:["Jotform","Jotform Apps"],
  watcherTabs:[{label:"Jotform", url},{label:"Jotform Apps",url:secondary.url}] };
const emptyBell = tab => ({ok:true, events:[], diagnostics:{channelId:core.studioChannelId(tab.url),url:tab.url,readMethod:"empty"}});

const monitoringSender = { url: "https://video-growth.vercel.app/extension", frameId: 0 };
function autoWorker(options) {
  const job = { mode: "monitoring", jobId: "auto", channels: ["Jotform"], status: "running" };
  const w = worker({ primaryId: id, config: personalConfig, tabs: [tab],
    jobs: (_, body) => ({ ok: true, job: Object.assign(job, body) }), ...options });
  w.chrome.storage.sync.get = async () => ({ appUrl: new URL(monitoringSender.url).origin, connectorId: "device" });
  return { w, job, read: () => w.browserMonitoring({ type: "get-monitoring" }, monitoringSender) };
}

test("Auto reads fresh settings before each click and checks each current ID once", async () => {
  const tabs = [tab];
  const channels = ["Jotform", "Apps", "Sign", "Podcast"];
  const targets = channels.map((label, index) => ({ label, url: url.slice(0, -1) + (index + 2) }));
  const config = { channels, watcherTabs: targets };
  const { w, job, read } = autoWorker({ tabs, config, capture: n => emptyBell(tabs[n - 1]) });
  assert.deepEqual((await read()).channels, ["Jotform"]);
  w.local.lastConnectorConfig = { watcherTabs: targets.slice(0, 1) };
  tabs.push(...targets.slice(1).map((target, i) => ({ ...tab, id: i + 2, url: target.url })), { ...tab, id: 5 });
  job.channels = (await read()).channels;
  assert.deepEqual(job.channels, channels);
  assert.equal((await w.runConnectorScanJob(job.jobId)).status, "completed");
  assert.deepEqual(Array.from(job.result.coverage, r => r.observedChannelId), targets.map(core.watcherId));
});

test("Auto rejects stale config, replaced primary, ambiguous IDs and changed open scope at claim", async () => {
  const original = personalConfig.watcherTabs[0];
  const replacement = { ...original, url: secondary.url };
  for (const settings of [
    { watcherTabs: [replacement] },
    { watcherTabs: [original, replacement] },
    { watcherTabs: [original, { ...original, label: "Other" }] },
    { ...personalConfig, ok: false },
    personalConfig
  ]) {
    const config = { ...personalConfig };
    const tabs = [tab];
    let captures = 0;
    const { w, job, read } = autoWorker({ config, tabs, capture: () => { captures++; return emptyBell(secondary); } });
    job.channels = (await read()).channels;
    tabs.push(secondary);
    Object.assign(config, settings);
    if (settings.ok === false) await assert.rejects(read(), /config failed/);
    else if (settings !== personalConfig) assert.equal((await read()).missingPrimary, true);
    assert.equal((await w.runConnectorScanJob(job.jobId)).status, "partial");
    assert.equal(captures, 0);
    assert.equal(job.result.coverage.some(r => r.committed), false);
    assert.equal(job.result.diagnosis.code, "scope");
  }
});

test("a replacement with the same label cannot be scanned as an optional channel of a removed primary", async () => {
  const config = { channels: ["Jotform"], watcherTabs: [{ label: "Jotform", url: secondary.url }] };
  let captures = 0;
  const { w } = autoWorker({ tabs: [secondary], config, capture: () => { captures++; return emptyBell(secondary); } });
  const scan = await w.runLocalScan({ type: "scan-studio-tab" });
  assert.equal(scan.status, "partial");
  assert.equal(scan.diagnosis.code, "scope");
  assert.equal(captures, 0);
});

test("sleeping and unresponsive editors prevent Auto success without waking or focusing a tab", async () => {
  const editor = { ...secondary, url: "https://studio.youtube.com/video/abcdefghijk/edit" };
  const { w, read } = autoWorker({ tabs: [tab, editor], capture: () => emptyBell(tab) });
  const touched = [];
  for (const action of ["reload", "update", "create", "remove"]) w.chrome.tabs[action] = async () => touched.push(action);
  w.chrome.tabs.sendMessage = async (n, message) => {
    if (n === 1) return emptyBell(tab);
    touched.push(message.type);
    return {};
  };
  for (const state of ["discarded", "frozen"]) {
    editor[state] = true;
    assert.match((await read()).scopeError, /editors/);
    assert.equal((await w.buildControlStatus()).unresolvedEditors, 1);
    const scan = await w.requestStudioScrapeGuarded({ passive: true });
    assert.equal(scan.status, "partial");
    assert.equal(scan.receipts[0].committed, true);
    assert.equal(scan.diagnosis.code, "scope");
    editor[state] = false;
  }
  assert.deepEqual(touched, []);
  assert.equal(w.local.passiveMonitor.warning, true);
  assert.match((await read()).scopeError, /editors/);
  w.chrome.tabs.sendMessage = async () => ({ channelId: other, url: url });
  assert.match((await read()).scopeError, /editors/);
  w.chrome.tabs.sendMessage = async n => n === 2 ? { channelId: other, url: editor.url } : emptyBell(tab);
  assert.deepEqual((await read()).channels, personalConfig.channels);
  assert.deepEqual(Array.from((await w.buildControlStatus()).openIds), [id, other]);
});

test("a truncated list delivers captured events but never verifies the channel or job", async () => {
  const { w, job } = autoWorker({ capture: () => ({ ...captured,
    diagnostics: { ...captured.diagnostics, readMethod: "rows", truncated: true } }) });
  assert.equal((await w.runConnectorScanJob(job.jobId)).status, "partial");
  const [receipt] = job.result.coverage;
  assert.equal(receipt.accepted, 1);
  assert.equal(receipt.truncated, true);
  assert.equal(receipt.readVerified, false);
  assert.equal(receipt.committed, false);
  assert.equal(sanitizeReceipts(w.local.lastStudioScanResult)[0].committed, false);
});

test("personal monitoring uses the installed primary plus exact open Studio IDs, not closed or duplicate tabs",async()=>{
  const tabs=[tab], created=[], checked=[];
  const w=worker({tabs, primaryId:id, config:personalConfig, jobs:noJob, profile:{openYoutubeFallback:true},
    capture:tabId=>{checked.push(tabId);return emptyBell(tabs.find(t=>t.id===tabId));}});
  w.chrome.tabs.create=async data=>{created.push(data);throw new Error("Unexpected tab");};
  await w.chrome.runtime.alarm(heartbeat);
  assert.deepEqual(w.local.lastStudioScanResult.scope.channels,["Jotform"]);
  assert.equal(w.local.lastStudioScanResult.status,"completed");
  tabs.push(secondary,{...secondary,id:3});
  await w.runLocalScan({type:"scan-studio-tab"});
  assert.deepEqual(w.local.lastStudioScanResult.scope.channels,["Jotform","Jotform Apps"]);
  tabs.splice(1);
  await w.chrome.runtime.alarm(heartbeat);
  assert.deepEqual(w.local.lastStudioScanResult.scope.channels,["Jotform"]);
  assert.deepEqual(checked,[1,1,2,1]);
  assert.deepEqual(created,[]);
  assert.equal(w.local.passiveMonitor.warning,false);
});

test("closing an optional tab mid-check doesn't trigger a recovery tab or failed passive coverage", async()=>{
  const tabs=[tab,secondary], created=[];
  const w=worker({tabs, primaryId:id, config:personalConfig, jobs:noJob, profile:{openYoutubeFallback:true},
    capture:tabId=>tabId===1?emptyBell(tab):{...unread,diagnostics:{channelId:other,url:secondary.url,readMethod:"unread"}}});
  const get=w.chrome.tabs.get;
  let reads=0;
  w.chrome.tabs.get=async tabId=>{
    if (tabId===2 && ++reads===3) tabs.pop();
    return get(tabId);
  };
  w.chrome.tabs.create=async data=>{created.push(data);throw new Error("Unexpected tab");};
  await w.chrome.runtime.alarm(heartbeat);
  assert.equal(w.local.lastStudioScanResult.status,"completed");
  assert.deepEqual(w.local.lastStudioScanResult.scope.channels,["Jotform"]);
  assert.deepEqual(created,[]);
});

test("missing primary is reopened alone, and a renamed or removed ID never binds by name",async()=>{
  const tabs=[],created=[];
  const w=worker({tabs,primaryId:id,config:personalConfig,profile:{openYoutubeFallback:true},capture:()=>emptyBell(tab)});
  w.chrome.tabs.create=async data=>{created.push(data.url);tabs.push(tab);return tab;};
  assert.equal((await w.runLocalScan({type:"scan-studio-tab"})).ok,true);
  assert.deepEqual(created,[url]);
  const rename=core.monitoringScope(id,[{label:"New name",url}],[]);
  assert.deepEqual(rename.channels,["New name"]);
  const replaced=core.monitoringScope(id,[{label:"Jotform",url:secondary.url}],[]);
  assert.equal(replaced.missingPrimary,true);
  assert.deepEqual(replaced.channels,[]);
});

test("browser preference is local, validates the connected dashboard and is independent of manual scope",async()=>{
  const w=worker({tabs:[tab,secondary],primaryId:id,config:personalConfig,capture:()=>emptyBell(secondary)});
  const sender={url:"https://video-growth.vercel.app/extension",frameId:0};
  w.chrome.storage.sync.get=async()=>({appUrl:"https://video-growth.vercel.app"});
  const save=primaryId=>w.browserMonitoring({type:"set-monitoring",primaryId},sender);
  await assert.rejects(save("UCmissingchannel"));
  await assert.rejects(w.browserMonitoring({type:"set-monitoring",primaryId:""},{...sender,frameId:3}));
  await save(other);
  assert.equal(await w.primaryChannel(),other);
  await save("");
  assert.equal(await w.primaryChannel(),"");
  await save(id);
  const result=await w.runLocalScan({type:"scan-studio-tab",channelScope:["Jotform Apps"]});
  assert.equal(result.receipts.length,1);
  assert.equal(result.receipts[0].channel,"Jotform Apps");
  assert.equal(await w.primaryChannel(),id);
});

function observeBadge(w) {
  const state = {};
  w.chrome.action = {
    setBadgeText: async ({ text }) => { state.text = text; },
    setTitle: async ({ title }) => { state.title = title; }
  };
  return state;
}

test("scheduled failures must repeat on one channel; only full passive recovery clears the warning", async () => {
  const otherUrl = url.replace(id, other);
  const config = { channels: ["Apps", "Sign"], watcherTabs: [...watcherTabs, { label: "Sign", url: otherUrl }] };
  const sign = { ...tab, id: 2, url: otherUrl };
  const tabs = [tab, { ...sign, discarded: true }];
  const local = {};
  const setup = () => worker({ tabs, config, local, jobs: noJob, capture: tabId => tabId === 1 ? captured :
    { ...captured, events: [], diagnostics: { channelId: other, url: otherUrl, readMethod: "empty" } } });
  const w = setup();
  const badge = observeBadge(w);
  await w.chrome.runtime.alarm(heartbeat);
  assert.equal(badge.text, "");
  tabs.splice(0, 2, { ...tab, discarded: true }, sign);
  await w.chrome.runtime.alarm(heartbeat);
  assert.equal(badge.text, "");
  await w.runLocalScan({ type: "scan-studio-tab", channelScope: ["Apps"], openTabsOnly: true });
  assert.equal(badge.text, "");
  const restarted = setup();
  const next = observeBadge(restarted);
  await restarted.chrome.runtime.alarm(heartbeat);
  assert.equal(next.text, "!");
  assert.match(next.title, /Studio/);
  tabs.splice(0, 2, tab, { ...sign, discarded: true });
  await restarted.runLocalScan({ type: "scan-studio-tab", channelScope: ["Apps"], openTabsOnly: true });
  assert.equal(next.text, "!");
  await restarted.chrome.runtime.alarm(heartbeat);
  assert.equal(next.text, "!");
  tabs.splice(1, 1, sign);
  await restarted.chrome.runtime.alarm(heartbeat);
  assert.equal(next.text, "");
  assert.doesNotMatch(next.title, /attention/);
  assert.equal(restarted.requests.filter(r => r.path.endsWith("/events")).length, 0);
});

test("sleep catch-up survives a recent manual scan and coalesces simultaneous alarms", async () => {
  const clock = fixtureClock();
  let captures = 0;
  const w = worker({ clock, tabs: [tab], jobs: noJob, capture: () => { captures++; return captured; } });
  await w.chrome.runtime.alarm(heartbeat);
  clock.time += day;
  await w.runLocalScan({ type: "scan-studio-tab", testTypeScope: "title", openTabsOnly: true });
  await Promise.all([w.chrome.runtime.alarm(poll), w.chrome.runtime.alarm(poll)]);
  await w.chrome.runtime.alarm({ ...heartbeat, scheduledTime: clock.time - 1000 });
  assert.equal(captures, 3);
  assert.equal(w.local.lastStudioScanResult.scope.testType, "all");
  assert.equal(w.requests.filter(r => r.path.endsWith("/events")).length, 1);
});

test("an interrupted passive scan replays once without opening tabs; worker errors replace stale success", async () => {
  const clock = fixtureClock();
  const local = { passiveMonitor: { running: true, checkedAt: clock.now() } };
  const w = worker({ clock, local, jobs: noJob, profile: { openYoutubeFallback: true } });
  let opened = 0;
  w.chrome.tabs.create = async () => { opened++; };
  await w.chrome.runtime.alarm(poll);
  const scanId = local.lastStudioScanResult.scanId;
  assert.equal(local.lastStudioScanResult.status, "partial");
  await w.chrome.runtime.alarm(poll);
  assert.equal(local.lastStudioScanResult.scanId, scanId);
  assert.equal(opened, 0);
  local.lastStudioScanResult = { status: "completed" };
  w.chrome.tabs.query = async () => { throw new Error("tab inventory unavailable"); };
  await w.chrome.runtime.alarm(heartbeat);
  assert.equal(local.lastStudioScanResult.status, "partial");
  assert.equal(local.passiveMonitor.warning, true);
});

test("unread menu gets one longer retry, not another delivery", async () => {
  const w = worker({ tabs: [tab], jobs: noJob });
  const waits = [];
  w.chrome.tabs.sendMessage = async (_, message) => {
    if (message.type === "studio-tab-status") return {};
    waits.push(message.runtimeConfig.waitForRowsMs);
    if (waits.length === 2) return captured;
    return { ...unread, diagnostics: { ...unread.diagnostics,
      witness: { readable: true, items: [{ text: "independent evidence" }] } } };
  };
  await w.chrome.runtime.alarm(heartbeat);
  assert.deepEqual(waits, [4500, 7000]);
  assert.equal(w.local.lastStudioScanResult.witnesses[0].items[0].text, "independent evidence");
  assert.equal(w.local.lastStudioScanResult.totals.received, 1);
  assert.equal(w.local.lastStudioScanResult.totals.tabs, 1);
  await w.chrome.runtime.alarm(heartbeat);
  assert.equal(waits.length, 4);
  assert.equal(w.local.lastStudioScanResult.status, "partial");
  assert.equal(w.requests.filter(r => r.path.endsWith("/events")).length, 1);
});

test("stale and missing content can recover in place without tab manipulation", async () => {
  let version = "1.1.0";
  let injections = 0;
  let reads = 0;
  const w = worker({ tabs: [tab], capture: () => {
    if (++reads === 1) throw new Error("Could not establish connection. Receiving end does not exist.");
    return captured;
  } });
  const changes = [];
  for (const key of ["update", "reload", "remove", "create"]) w.chrome.tabs[key] = () => changes.push(key);
  w.chrome.scripting.executeScript = async ({ files }) => {
    if (files) { injections++; version = core.EXTENSION_VERSION; }
    return [{ result: { loaded: true, version } }];
  };
  const scan = await w.requestStudioScrapeGuarded();
  assert.equal(scan.status, "completed");
  assert.equal(reads, 2);
  assert.equal(injections, 2);
  assert.deepEqual(changes, []);
  assert.equal(w.requests.filter(r => r.path.endsWith("/events")).length, 1);
});

test("a hanging watcher times out and a second tab can finish the scan", async () => {
  const w = worker({ tabs: [tab, { ...tab, id: 2 }], capture: tabId => tabId === 1 ? new Promise(() => {}) : captured });
  const bounded = w.boundedTabCall;
  // Only shorten tab deadlines in the worker VM.
  await assert.rejects(bounded(new Promise(() => {}), 5), /did not respond/);
  w.chrome.tabs.sendMessage = async (tabId, message) => message.type === "studio-tab-status" ? {} :
    tabId === 1 ? bounded(new Promise(() => {}), 5) : captured;
  const scan = await w.requestStudioScrapeGuarded();
  assert.equal(scan.status, "completed");
  assert.match(scan.tabs[0].error, /did not respond/);
  assert.equal(scan.receipts[0].accepted, 1);
});

test("only verified all-type captures transport bounded witnesses, independent of counts and logs", async () => {
  const text = "private-witness".repeat(60);
  const witness = { readable: true, items: [{ text, age: "2 hours ago", extra: "discard" }] };
  const diagnostics = { ...captured.diagnostics, witness };
  const w = worker({ tabs: [tab], capture: () => ({ ...captured, diagnostics }) });
  const scan = await w.requestStudioScrapeGuarded();
  const stored = w.local.lastStudioScanResult;
  const expected = [{ channelId: id, readable: true, truncated: true, items: [{ text: text.slice(0, 700), age: "2 hours ago" }] }];
  assert.deepEqual(stored.witnesses, expected);
  assert.deepEqual(w.requests.find(r => r.path.endsWith("/heartbeat")).body.lastStudioScan.witnesses, expected);
  assert.equal(stored.totals.candidates, 1);
  assert.equal(stored.receipts[0].committed, true);
  assert.doesNotMatch(JSON.stringify([scan, stored.tabs, w.local.diagnosticLog,
    w.requests.filter(r => r.path.endsWith("/events"))]), /private-witness/);
  for (const testTypeScope of ["title", "thumbnail"]) {
    await w.requestStudioScrapeGuarded({ testTypeScope });
    assert.equal(w.local.lastStudioScanResult.witnesses, undefined);
  }
  diagnostics.channelId = other;
  await w.requestStudioScrapeGuarded();
  assert.deepEqual(w.local.lastStudioScanResult.witnesses, []);
  assert.doesNotMatch(JSON.stringify(w.local.diagnosticLog), /private-witness/);
});

test("acknowledged samples stop uploading and the deadline disables only the extra reader", async () => {
  const witness = { readable:true,items:[{text:event.rawText,age:"2 hours ago"}] };
  const w = worker({tabs:[tab],capture:()=>({...captured,diagnostics:{...captured.diagnostics,witness}})});
  await w.requestStudioScrapeGuarded();
  const scan = await w.buildLastStudioScanPayload();
  assert.equal(scan.witnesses.length,1);
  w.local.verificationReceipt = {scanId:scan.scanId,endsAt:"2020-01-01T12:00:00Z",appUrl:"https://example.invalid"};
  assert.equal((await w.buildLastStudioScanPayload()).witnesses,undefined);
  const next = await w.requestStudioScrapeGuarded();
  assert.equal(next.status,"completed");
  assert.equal(w.local.lastStudioScanResult.witnesses,undefined);
  assert.equal((await w.buildLastStudioScanPayload()).receipts.length,1);
});

test("witness limits are per exact channel and per scan; overflow is never treated as complete", () => {
  const targets = Array.from({ length: 5 }, (_, index) => ({ label: "Channel " + index, channelId: id + index }));
  const tabs = targets.map(({ channelId }) => ({ captureVerified: true, expectedChannelId: channelId,
    diagnostics: { channelId, witness: { readable: true,
      items: Array.from({ length: 61 }, (_, i) => ({ text: "row " + i, age: "Today" })) } } }));
  const options = { watcherTabs: targets, scope: { testType: "all", channels: targets.map(t => t.label) } };
  const rows = core.scanWitnesses([...tabs, ...tabs], options);
  assert.deepEqual(rows.map(row => row.items.length), [60, 60, 60, 20, 0]);
  assert.ok(rows.every(row => row.truncated));
  tabs[0].captureVerified = false;
  tabs[1].identityConflict = true;
  tabs[2].diagnostics.witness.channelId = other;
  tabs[3].diagnostics.channelId = other;
  options.scope.channels.pop();
  assert.deepEqual(core.scanWitnesses(tabs, options), []);
});

test("popup disconnect does not own the scan; unnamed Studio channel is verified and heartbeat carries receipt", async () => {
  const w = worker({ tabs: [tab], capture: () => captured });
  w.dispatch({ type: "scan-studio-tab" }, {}, () => {});
  await new Promise(resolve => setImmediate(resolve));
  const scan = w.requests.find(r => r.path.endsWith("/heartbeat"))?.body.lastStudioScan;
  assert.equal(scan.receipts[0].committed, true);
  assert.equal(scan.receipts[0].accepted, 1);
  assert.equal(scan.receipts[0].channel, "Apps");
  assert.equal(scan.receipts[0].scanId, scan.scanId);
  assert.equal(sanitizeReceipts(scan)[0].committed, true);
  assert.equal(scan.tabs[0].pageIdentity, null);
  assert.equal(w.local.pendingLocalScan, undefined);
});

test("wrong-channel capture is neither posted nor recovered and never reports success", async () => {
  const w = worker({ tabs: [tab], capture: () => ({ ...captured, diagnostics: { ...captured.diagnostics, channelId: other } }) });
  const scan = await w.requestStudioScrapeGuarded();
  assert.equal(scan.ok, false);
  assert.equal(scan.receipts[0].observedChannelId, other);
  assert.equal(w.requests.some(r => r.path.endsWith("/events")), false);
  assert.equal(w.local.lastStudioScanResult.status, "partial");
});

test("job completion survives an interrupted final PATCH without another capture", async () => {
  let failures = 1;
  const job = { jobId: "job", channels: ["Apps"], claimedBy: "device", status: "running" };
  const w = worker({ tabs: [tab], capture: () => captured, jobs: (path, body) => {
    if (body.status === "completed" && failures-- > 0) throw new Error("lost response");
    return { ok: true, job: { ...job, status: body.status || job.status } };
  } });
  await assert.rejects(w.requestConnectorScanJobGuarded("job"), /lost response/);
  const recovery = worker({ local: w.local, jobs: (path, body) => ({ ok: true, job: { ...job, status: body.status || job.status } }) });
  assert.equal((await recovery.recoverInterruptedOperation()).ok, true);
  assert.equal(recovery.requests.some(r => r.path.endsWith("/events")), false);
  assert.equal(recovery.local.activeConnectorJob, undefined);
});

function content() {
  const window = { setTimeout() {}, setInterval() {}, getComputedStyle: () => ({}) };
  const fixture = vm.createContext({ window, URL, location: { href: url }, document: { body: {} },
    chrome: { runtime: { onMessage: { addListener() {} } } } });
  vm.runInContext(source("content.js"), fixture);
  fixture.queryAllDeep = () => [];
  fixture.openNotificationMenu = async () => false;
  return fixture;
}

function element(text, attrs = {}) {
  return { innerText: text, getAttribute: key => attrs[key], getBoundingClientRect: () => ({ width: 10, height: 10 }),
    closest: () => null, querySelector: () => null, matches: () => true };
}

test("edit-page copy cannot finish a test; structured thumbnail status on a verified video can", () => {
  const c = content();
  c.location.href = "https://studio.youtube.com/video/abcdefghijk/edit";
  c.document.body.innerText = "How to tell if your A/B test is inconclusive";
  c.detectChannelId = () => id;
  assert.equal(c.collectStudioPageStatusEvents("Apps").length, 0);
  const status = element("Thumbnail Test finished. Ran from February 26, 2026 to March 12, 2026.");
  c.queryAllDeep = selector => selector.includes("ytcp-video-test-status") ? [status] : [];
  const [result] = c.collectStudioPageStatusEvents("Apps");
  assert.equal(result.testType, "thumbnail");
  assert.equal(result.structuredStatus, true);
  assert.equal(result.videoId, "abcdefghijk");
  assert.equal(c.extractAgeAfterSnippet("Example 23 hours ago", "Example").days, 23 / 24);
  assert.equal(c.observedType("Title test finished", null).testType, "title");
  assert.equal(c.observedType("A/B test won Choosing a thumbnail", null).testType, undefined);
});

test("visible test reports retain the specific cause without sending titles, thumbnails or the entire page", async () => {
  const c = content();
  const video = "2oiTyXJ_Wyw";
  c.location.href = "https://studio.youtube.com/video/" + video + "/edit";
  c.detectChannelId = () => id;
  const text = "Title only A/B Test report Not enough impressions to declare a winner " +
    "How to Delay Instagram DM Replies with Jotform AI Agents Now visible to all viewers — Watch time share " +
    "How to Use Delayed Responses for Instagram DMs — Watch time share " +
    "Test finished. Ran from June 3, 2026 at 4:16 PM to June 17, 2026 at 4:28 PM.";
  const dialog = element(text);
  dialog.querySelectorAll = () => [element("", {src:"https://i9.ytimg.com/vi_webp/" + video + "/mqdefault.webp"})];
  c.queryAllDeep = (selector, root) => root === dialog ? dialog.querySelectorAll(selector) :
    selector.startsWith('[role="dialog"]') ? [dialog] : [];
  const [page] = c.collectStudioPageStatusEvents("AI Agents", true);
  assert.equal(page.testType, "title");
  assert.equal(page.detectedOutcome, "inconclusive");
  assert.doesNotMatch(page.rawText, /Delay|visible|share|views/i);
  const { parseStudioNotification, verifiedStatusRange, matchFinishEventToRun, expandConnectorEventInputs } =
    await import("../lib/finish-events.mjs");
  const event = parseStudioNotification({...expandConnectorEventInputs([page])[0], observedAt:"2026-12-15T00:00:00Z"});
  assert.equal(event.inconclusiveReason, "insufficient_impressions");
  assert.equal(verifiedStatusRange(event)?.finishDate, "2026-06-17");
  const run = { testRunId:"old", testType:"title", videoId:video, channelId:id, startDate:"2026-06-03" };
  for (const alternate of [{startDate:"2026-10-10"},{testType:"thumbnail"},{channelId:""},{videoId:"other000001"},
      {finishDate:"2026-06-18"},{startDate:""}]) {
    assert.equal(matchFinishEventToRun(event,[{...run,...alternate}]).run,null);
  }
  assert.equal(matchFinishEventToRun(event,[run,{...run,testRunId:"new",startDate:"2026-09-01"}]).run,run);
  dialog.innerText = text.replace("Title only A/B Test report", "Close A/B Test report Title only") +
    "";
  assert.equal(c.collectStudioPageStatusEvents("AI Agents",true).length,1);
  const schedules = [];
  c.window.setTimeout = (read, ms) => schedules.push({read,ms});
  c.scheduleReportRead();
  assert.deepEqual(schedules.map(x=>x.ms),[450,1600,4200,8500]);
  for (const copy of [text + text, text.replace("Title only", "Title and thumbnail"), text.replace("Test finished.", "Running")]) {
    dialog.innerText = copy;
    assert.equal(c.collectStudioPageStatusEvents("AI Agents",true).length,0);
  }
  assert.equal(page.reportShares, undefined);
  const shares = body => {
    dialog.innerText = "Title only A/B Test report No clear winner " + body + " Test finished. Ran from June 3, 2026 to June 17, 2026.";
    return c.collectStudioPageStatusEvents("AI Agents", true)[0].reportShares;
  };
  const expected = JSON.stringify([{ title: "First title", share: 0.412 }, { title: "Save 2 hours", share: 0.588 }]);
  assert.equal(JSON.stringify(shares("First title Now visible to all viewers 41.2% Watch time share Save 2 hours 58,8 % Watch time share")), expected);
  assert.equal(JSON.stringify(shares("First title Now visible to all viewers Watch time share 41.2% Save 2 hours Watch time share 58.8%")), expected);
  for (const unsure of ["First 41% Watch time share Second — Watch time share", "First 41% Watch time share Second 40% Watch time share",
    "Save 50% today 41% Watch time share Second 59% Watch time share", "First 41% Watch time share Second 59% Watch time share Learn more"]) {
    assert.equal(shares(unsure), undefined, unsure);
  }
  dialog.innerText = text;
  dialog.querySelectorAll = () => [element("", {"video-id":"other000001"})];
  assert.equal(c.collectStudioPageStatusEvents("AI Agents",true).length,0);
});

test("explicit empty, unread and accessible sheetless finish are distinct without a menu click", async () => {
  const c = content();
  const config = c.normalizeRuntimeConfig({});
  assert.equal((await c.scrapeStudioNotifications(config)).diagnostics.readMethod, "unread");
  c.queryAllDeep = selector => selector.startsWith("ytcp-notifications-dialog") ? [element("No notifications yet")] : [];
  assert.equal((await c.scrapeStudioNotifications(config)).diagnostics.readMethod, "empty");
  c.queryAllDeep = selector => selector === "[aria-label]" ? [
    element("", { "aria-label": "New notification. " + event.rawText + " 23 hours ago" })
  ] : [];
  c.findStudioVideoUrl = () => "";
  const result = await c.scrapeStudioNotifications(config);
  assert.equal(result.diagnostics.readMethod, "accessibility");
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].videoId, "");
  assert.equal(result.events[0].videoTitle, "Making your first form");
  assert.equal(result.events[0].notificationAge.label, "23 hours ago");
  assert.equal(c.compactEvents([event, second]).length, 2);
});

test("failed delivery preserves the verified read but does not grant committed coverage", async () => {
  const w = worker({ tabs: [tab], capture: () => captured, send: () => { throw new Error("offline"); } });
  const scan = await w.requestStudioScrapeGuarded();
  assert.equal(scan.status, "partial");
  assert.equal(scan.ok, false);
  const [receipt] = scan.receipts;
  assert.equal(receipt.readVerified, true);
  assert.equal(receipt.committed, false);
  assert.equal(receipt.deferred, 1);
  assert.equal(receipt.accepted, 0);
  const [stored] = sanitizeReceipts(w.requests.find(r => r.path.endsWith("/heartbeat")).body.lastStudioScan);
  assert.equal(stored.readVerified, true);
  assert.equal(stored.committed, false);
  assert.equal(stored.deferred, 1);
  assert.equal(w.local.pendingConnectorEvents.length, 1);
});

test("a later empty read cannot hide a failed delivery; an ignored retry triggers a fresh read", async () => {
  let first = true;
  const w = worker({ tabs: [tab], capture: () => first ? captured :
    { ...captured, events: [], diagnostics: { ...captured.diagnostics, readMethod: "empty" } },
    send: () => first ? {} : ok({ processingStatus: "ignored" }), jobs: () => ({ ok: true }) });
  await w.requestStudioScrapeGuarded({ testTypeScope: "title" });
  first = false;
  assert.equal((await w.requestStudioScrapeGuarded({ testTypeScope: "thumbnail" })).status, "completed");
  const again = await w.requestStudioScrapeGuarded();
  assert.equal(again.status, "partial");
  assert.equal(again.receipts[0].deferred, 1);
  w.local.pendingConnectorEvents[0].nextAttemptAt = "2000-01-01";
  await w.chrome.runtime.alarm({ name: "youtube-ab-command-poll" });
  assert.equal(w.local.lastStudioScanResult.status, "completed");
  assert.deepEqual(w.local.recentConnectorEventKeys, {});
});

test("a second tab can verify the same channel when the first has no usable read", async () => {
  const w = worker({
    tabs: [tab, { ...tab, id: 2 }],
    capture: tabId => tabId === 1 ? { ok: true, events: [], diagnostics: { url, channelId: id, readMethod: "unread" } } : captured
  });
  const scan = await w.requestStudioScrapeGuarded();
  assert.equal(scan.receipts.length, 1);
  assert.equal(scan.receipts[0].tabs, 2);
  assert.equal(scan.receipts[0].accepted, 1);
  assert.equal(scan.ok, true);
});

test("unread background bells use bounded, exact-channel retries with no activation or stale receipts", async () => {
  const channels = ["Jotform","AI Agents Podcast","AI Agents","Apps"];
  const targets = channels.map((label,i) => ({label,url:url.slice(0,-1)+i}));
  const tabs = targets.map((target,i) => ({...tab, id:i+1, url:target.url, frozen:i===3}));
  const w = worker({tabs, config:{channels,watcherTabs:targets}, profile:{openYoutubeFallback:true}});
  const created = [], closed = [], listeners = new Set();
  let concurrent = 0, peak = 0;
  w.chrome.tabs.onActivated = {addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn)};
  w.chrome.tabs.create = async data => {
    assert.equal(data.active,false);
    const target = {...tab, ...data, id:10+created.length, windowId:44};
    created.push(target);
    tabs.push(target);
    peak = Math.max(peak,++concurrent);
    return target;
  };
  w.chrome.tabs.remove = async id => { closed.push(id); };
  w.chrome.tabs.sendMessage = async (tabId,message) => {
    const current = tabs.find(t=>t.id===tabId);
    const channelId = core.studioChannelId(current.url);
    const diagnostics = {url:current.url,channelId,readMethod:"unread"};
    if(tabId<10) return {...unread,diagnostics};
    assert.equal(message.freshChannelId,channelId);
    assert.ok(w.local.studioProgress.channels.includes(channelId));
    await new Promise(resolve=>setImmediate(resolve));
    concurrent--;
    if(tabId===11) for(const activate of listeners) activate({tabId});
    if(tabId===12) current.pinned=true;
    if(tabId===13) current.url="https://studio.youtube.com/channel/UC9999999999999999999999";
    return {...unread,diagnostics:{...diagnostics,readMethod:"accessibility"}};
  };
  const result=await w.runLocalScan({type:"scan-studio-tab"});
  assert.deepEqual(created.map(item=>item.id),[10,11,12,13]);
  assert.equal(peak,1);
  assert.deepEqual(closed,[10]);
  assert.equal(listeners.size,0);
  assert.equal(w.local.studioProgress,undefined);
  const redirected = result.receipts.filter(r=>!r.committed);
  assert.equal(redirected.length,3);
  assert.ok(redirected[0].observedChannelId !== "UC9999999999999999999999");
  assert.equal(result.status,"partial");
});

test("open-tabs-only never opens a recovery page even when a configured bell is unread",async()=>{
  const w=worker({tabs:[tab],capture:()=>unread,profile:{openYoutubeFallback:true}});
  let opened=0;
  w.chrome.tabs.create=async()=>{opened++;};
  const result=await w.runLocalScan({type:"scan-studio-tab",openTabsOnly:true});
  assert.equal(result.status,"partial");
  assert.equal(opened,0);
});

test("cancellation before first channel never reports complete or posts evidence", async () => {
  const w = worker({ tabs: [tab], capture: () => captured, jobs: (path, body) => ({
    ok: true, job: { jobId: "job", channels: ["Apps"], claimedBy: "device", status: body.status || "cancel_requested" }
  }) });
  const result = await w.requestConnectorScanJobGuarded("job");
  assert.equal(result.status, "cancelled");
  assert.equal(result.ok, false);
  assert.equal(w.requests.some(request => request.path.endsWith("/events")), false);
});

test("worker, content and manifest ship the same version with no extra permissions", () => {
  const manifest = JSON.parse(source("manifest.json"));
  assert.equal(manifest.version, "2.2.7");
  assert.equal(core.EXTENSION_VERSION, manifest.version);
  assert.equal(content().__youtubeAbTestsConnectorVersion, manifest.version);
  assert.deepEqual(manifest.permissions, ["alarms", "scripting", "storage", "tabs"]);
});

test("interrupted local command resumes once on the next worker with exact scope", async () => {
  const local = { pendingLocalScan: { type: "scan-studio-tab", scanId: "resume",
    channelScope: ["Apps"], testTypeScope: "title" } };
  const w = worker({ local, tabs: [tab], capture: () => captured });
  await w.recoverInterruptedOperation();
  await w.recoverInterruptedOperation();
  await new Promise(resolve => setImmediate(resolve));
  const posts = w.requests.filter(r => r.path.endsWith("/events"));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.testTypeScope, "title");
  assert.equal(local.lastStudioScanResult.receipts[0].scope.testType, "title");
  assert.equal(local.lastStudioScanResult.scanId, "resume");
  assert.equal(local.pendingLocalScan, undefined);
});

test("a duplicate or malformed persisted reply needs a real ID; wrong raw count cannot clear a batch", async () => {
  for (const reply of [ok({ processingStatus: "duplicate" }), ok({ ...persisted, eventId: " " }),
    ok({ ...persisted, eventId: true }), { ...ok(persisted), rawReceived: 2 }]) {
    const w = worker({ send: () => reply });
    assert.equal((await w.postEvents([event], url)).deferred, 1);
    assert.equal(w.local.pendingConnectorEvents.length, 1);
    assert.deepEqual(w.local.recentConnectorEventKeys, {});
  }
});

test("payload rejection isolates bad inputs and does not block their siblings on retry", async () => {
  const w = worker({ send: body => body.events.some(item => item.notificationId === event.notificationId)
    ? { httpError: 422, error: "invalid input" } : ok(persisted) });
  await w.postEvents([event, second], url);
  for (const item of w.local.pendingConnectorEvents) item.nextAttemptAt = "2000-01-01";
  const delivery = await w.flushPendingEvents();
  assert.equal(delivery.accepted, 1);
  assert.equal(delivery.remaining, 1);
  assert.equal(w.local.pendingConnectorEvents[0].event.notificationId, event.notificationId);
});

test("a duplicate ACK after losing the response refreshes coverage without reopening a closed tab", async () => {
  const tabs = [tab];
  let attempts = 0;
  let created = 0;
  const w = worker({ tabs, capture: () => captured, profile: { openYoutubeFallback: true },
    send: () => ++attempts === 1 ? {} : ok({ processingStatus: "duplicate", eventId: "stored" }),
    jobs: () => ({ ok: true, job: null }) });
  w.chrome.tabs.create = async () => { created++; throw new Error("No new tabs"); };
  const first = await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true, testTypeScope: "thumbnail" });
  assert.equal(first.status, "partial");
  tabs.pop();
  w.local.pendingConnectorEvents[0].nextAttemptAt = "2000-01-01";
  await w.chrome.runtime.alarm({ name: "youtube-ab-command-poll" });
  assert.equal(w.local.lastStudioScanResult.receipts[0].status, "missing");
  assert.equal(w.local.lastStudioScanResult.scope.testType, "thumbnail");
  assert.equal(w.local.pendingConnectorEvents.length, 0);
  assert.equal(created, 0);
});

test("multi-channel scan keeps distinct receipts and cannot grant coverage from another channel", async () => {
  const otherUrl = url.replace(id, other);
  const config = { channels: ["Apps", "Sign"], watcherTabs: [...watcherTabs, { label: "Sign", url: otherUrl }] };
  const w = worker({
    config, tabs: [tab, { ...tab, url: otherUrl, id: 2 }],
    capture: tabId => tabId === 1 ? captured : { ok: true, events: [{ ...event, channelId: other }],
      diagnostics: { channelId: other, url: otherUrl, readMethod: "rows" } },
    send: body => body.events[0].channelId === id ? ok(persisted) : ok({ processingStatus: "deferred" })
  });
  const first = await w.runLocalScan({ type: "scan-studio-tab", openTabsOnly: true, testTypeScope: "title" });
  assert.equal(first.status, "partial");
  assert.deepEqual(Array.from(first.receipts, r => r.status), ["checked", "partial"]);
  assert.equal(first.receipts[0].accepted, 1);
  assert.equal(first.receipts[1].deferred, 1);
  assert.deepEqual(w.local.pendingConnectorEvents[0].scope, { channels: config.channels, testType: "title" });
  const next = await w.runLocalScan({ type: "scan-studio-tab", channelScope: ["Apps"] });
  assert.equal(next.receipts.length, 1);
  assert.equal(next.receipts[0].duplicate, 1);
  assert.equal(next.status, "completed");
});

test("an aggregate with one native ID does not merge two identical messages of different ages", () => {
  const c = content();
  const row = element(event.rawText + " 5 days ago " + event.rawText + " 1 hour ago", { "data-notification-id": "panel" });
  c.notificationRows = () => [row];
  const events = c.compactEvents(c.collectNotificationEvents(c.normalizeRuntimeConfig({})).events);
  assert.equal(events.length, 2);
  assert.deepEqual(Array.from(events, item => item.notificationAge.label), ["5 days ago", "1 hour ago"]);
  assert.notEqual(core.stableEventKey(events[0]), core.stableEventKey(events[1]));
  assert.ok(events.every(item => !item.notificationId.startsWith("native:")));
});

test("repeated row and ARIA reads combine link and age while preserving literal Today in the title", () => {
  const c = content();
  const text = event.rawText.replace("first form", "first form Today in Studio");
  const row = element(text, { "data-notification-id": "notification" });
  const label = element("", { "aria-label": "New notification. " + text + " 23 hours ago" });
  c.notificationRows = () => [row];
  c.queryAllDeep = (selector, root) => selector === "[aria-label]" ? [label] :
    root === row && selector === "a[href]" ? [{ href: "https://studio.youtube.com/video/abcdefghijk/edit" }] : [];
  const read = () => c.collectNotificationEvents(c.normalizeRuntimeConfig({})).events;
  const events = c.compactEvents([...read(), ...read()]);
  assert.equal(events.length, 1);
  assert.equal(events[0].notificationAge.label, "23 hours ago");
  assert.equal(events[0].videoId, "abcdefghijk");
  assert.equal(events[0].videoTitle, "Making your first form Today in Studio");
});

test("unrelated ARIA text, conflicting links and running copy are not evidence of a named finish", () => {
  const c = content();
  const unrelated = element("", { "aria-label": event.rawText });
  c.queryAllDeep = selector => selector === "[aria-label]" ? [unrelated] : [];
  assert.equal(c.accessibleLabels(c.normalizeRuntimeConfig({})).length, 0);
  assert.equal(c.isRelevant("A/B test running: how to get results"), false);
  c.queryAllDeep = () => [{ href: "https://www.youtube.com/watch?v=abcdefghijk" },
    { href: "https://studio.youtube.com/video/anotherone1/edit" }];
  assert.equal(c.findStudioVideoUrl(element("")), "");
  assert.equal(c.extractVideoId("https://www.youtube.com/watch?av=abcdefghijk"), "");
});

test("heartbeat delivery persists the need for a fresh read through a worker restart", async () => {
  const local = {};
  let offline = true;
  const before = worker({ local, tabs: [tab], capture: () => captured, send: () => offline ? {} : ok(persisted) });
  const scan = await before.requestStudioScrapeGuarded({ openTabsOnly: true });
  offline = false;
  local.pendingConnectorEvents[0].nextAttemptAt = "2000-01-01";
  await before.sendHeartbeat();
  assert.equal(local.refreshReceiptScanId, scan.scanId);
  assert.equal(local.lastStudioScanResult.status, "partial");
  const after = worker({ local, tabs: [tab], capture: () => captured, jobs: () => ({ ok: true }) });
  await after.chrome.runtime.alarm({ name: "youtube-ab-command-poll" });
  assert.equal(local.lastStudioScanResult.status, "completed");
  assert.notEqual(local.lastStudioScanResult.scanId, scan.scanId);
  const refreshed = local.lastStudioScanResult.scanId;
  await after.chrome.runtime.alarm({ name: "youtube-ab-command-poll" });
  assert.equal(local.lastStudioScanResult.scanId, refreshed);
  assert.equal(after.requests.some(item => item.path.endsWith("/events")), false);
});

test("channel IDs are case-sensitive even as labels, and explicit ID scope posts the configured name", async () => {
  const mixed = "UCabC1234567890123456789";
  assert.equal(core.expectedChannel(mixed.toUpperCase(), [{ channelId: mixed, label: mixed }]), "");
  assert.equal(core.expectedChannel("東京", [{ channelId: id, label: "東京" }, { channelId: other, label: "中文" }]), id);
  const w = worker({ tabs: [tab], capture: () => captured });
  const result = await w.requestStudioScrapeGuarded({ channelScope: [id] });
  assert.equal(result.receipts[0].observedChannelId, id);
  assert.deepEqual(w.requests.find(item => item.path.endsWith("/events")).body.channelScope, ["Apps"]);
});

test("a mismatched per-event count cannot produce full coverage", () => {
  const [receipt] = core.channelReceipts([
    { ok: true, candidates: 2, accepted: 1, diagnostics: { channelId: id, readMethod: "rows" } }
  ], context);
  assert.equal(receipt.readVerified, true);
  assert.equal(receipt.committed, false);
});

test("only the bell, not an arbitrary notification action, is selected", () => {
  const c = content();
  c.selectorList = () => ["button"];
  c.findClickable = item => item;
  const settings = element("", { "aria-label": "Notification settings" });
  const bell = element("", { "aria-label": "Notifications" });
  settings.matches = bell.matches = () => false;
  c.queryAllDeep = () => [settings, bell];
  assert.equal(c.findNotificationButton(), bell);
});

test("late content observed after a menu attempt is retained even when the surface was not recognized", async () => {
  const c = content();
  let attempt = 0;
  c.collectNotificationEvents = () => ({ rows: 0, labels: 1, events: attempt++ ? [event] : [] });
  c.openNotificationMenu = async () => {
    vm.runInContext("lastNotificationOpenResult = { attempts: 1 };", c);
    return false;
  };
  const result = await c.scrapeStudioNotifications(c.normalizeRuntimeConfig({}));
  assert.equal(result.events.length, 1);
  assert.equal(result.diagnostics.readMethod, "accessibility");
});

test("identical bell text cannot suppress a verified Studio interval or confer status verification", async () => {
  const rawText = "Title Test finished. Ran from February 26, 2026 to March 12, 2026.";
  const row = { source: "notification_row", notificationId: "synthetic:result", rawText,
    testType: "title", channelId: id, videoId: "abcdefghijk" };
  const page = { ...row, source: "studio_page_status", notificationId: "page:result",
    verifiedStatusElement: true, structuredStatus: true, url: "https://studio.youtube.com/video/abcdefghijk/edit" };
  const list = content().compactEvents([row, page, page]);
  assert.equal(list.length, 2);
  assert.notEqual(core.stableEventKey(row), core.stableEventKey(page));
  const w = worker();
  const current = { id: 4, url: page.url };
  assert.equal((await w.prepareSourceEvents([page], current, watcherTabs)).rejected, 0);
  assert.equal((await w.prepareSourceEvents([{ ...page, videoId: "wrongvideo1" }], current, watcherTabs)).rejected, 1);
  assert.equal((await w.prepareSourceEvents([{ ...page, verifiedStatusElement: false }], current, watcherTabs)).rejected, 1);
});
