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

function storage(data) {
  return {
    get: async keys => structuredClone(Object.fromEntries(keys.filter(key => key in data).map(key => [key, data[key]]))),
    set: async updates => { Object.assign(data, structuredClone(updates)); },
    remove: async key => { delete data[key]; }
  };
}

// Evaluate the actual service worker with isolated Chrome storage and no network.
function worker({ local = {}, send = () => ok(persisted), tabs = [], capture, jobs, config = {}, profile = {}, clock = Date } = {}) {
  const requests = [];
  const noop = { addListener() {} };
  const runtime = { onStartup: noop, onInstalled: { addListener(fn) { runtime.install = fn; } },
    onMessage: { addListener(fn) { runtime.dispatch = fn; } } };
  const chrome = {
    storage: { local: storage(local), sync: storage({ appUrl: "https://example.invalid", connectorId: "device" }) },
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
      const path = new URL(target).pathname;
      const body = JSON.parse(init.body || "{}");
      requests.push({ path, body });
      const payload = path.endsWith("/events") ? await send(body) :
        path.endsWith("/config") ? { ok: true, channels: ["Apps"], watcherTabs, ...config } :
        path.endsWith("/runtime-config") ? { ok: true, runtimeConfig: profile } :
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
  assert.equal(manifest.version, "2.0.0");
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
