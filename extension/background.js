import {
  EXTENSION_CAPABILITIES,
  EXTENSION_VERSION,
  JOB_TERMINAL_STATUSES,
  channelIdentityConflict,
  finalJobStatus,
  nextRetryAt,
  progressPercent,
  shouldRetryOutboxItem,
  stableEventKey,
  passiveHealth,
  scanWitnesses,
  channelReceipts,
  monitoringScope,
  expectedChannel,
  studioChannelId,
  watcherId,
  normalizeChannels
} from "./reliability-core.js";
const DEEP_SCAN_LIMIT = 8;
const NOTIFICATION_WATCHER_URL = "https://www.youtube.com/";
const APP_BRIDGE_MATCHES = ["https://video-growth.vercel.app/*", "http://127.0.0.1:8770/*"];
const PENDING_EVENT_QUEUE_KEY = "pendingConnectorEvents";
const RECENT_EVENT_KEYS_KEY = "recentConnectorEventKeys";
const MAX_PENDING_EVENTS = 200;
const UNSCOPED_QUEUE_KEY = "unscopedConnectorEvents";
const DEAD_EVENT_QUEUE_KEY = "deadConnectorEvents";
const MAX_DEAD_EVENTS = 50;
const OUTBOX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const OFFLINE_CONFIG_TTL_MS = 21 * 24 * 60 * 60 * 1000;
const CONFIG_REUSE_MS = 30 * 60 * 1000;
const MAX_OFFLINE_PENDING_EVENTS = 1000;
const QUOTA_CODE = "database_quota_exceeded";
const JOTFORM_STUDIO_ID = "UCh04CepWeaJT7wJUIgnmzJQ";
const RECENT_EVENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RUNTIME_CONFIG_STORAGE_KEY = "extensionRuntimeConfig";
const OWNED_WATCHERS_KEY = "ownedStudioWatchers";
const DEFAULT_RUNTIME_CONFIG = {
  version: "2026-08-31.1",
  passiveScanMinutes: 60,
  commandPollMinutes: 1,
  startupCatchupMinutes: 20,
  waitAfterOpenMs: 1200,
  waitForRowsMs: 4500,
  scrollRounds: 3,
  scrollDelayMs: 650,
  scanOrder: "youtube_first",
  openYoutubeFallback: true,
  deepScanFallbackEnabled: false,
  includeSeenOnManualScan: true,
  accessibleLabelsEnabled: true,
  notificationSelectors: [],
  notificationButtonSelectors: [],
  notificationSurfaceSelectors: [],
  minTextLength: 18,
  maxTextLength: 700,
  maxEvents: 60,
  finishPhrases: [
    "A/B test won",
    "A/B test performed well for all",
    "A/B test inconclusive",
    "Test finished",
    "test completed",
    "performed well for all",
    "we updated your video",
    "updated your video to use the winner",
    "The test completed with no winner",
    "similar performance",
    "Results with very similar performance",
    "Not enough views to determine a winner",
    "not enough views",
    "not enough impressions",
    "not enough data",
    "not enough traffic",
    "could not determine a winner",
    "couldn't determine a winner",
    "no winner",
    "no clear",
    "inconclusive"
  ],
  ignorePhrases: [
    "A/B Test running",
    "Set a thumbnail that stands out",
    "made for kids",
    "COPPA",
    "age restriction",
    "personalized ads and notifications",
    "running... get suggestions",
    "running… get suggestions",
    "Video can't be monetized",
    "Video can’t be monetized",
    "Claimed content found",
    "claimed content",
    "tap to resolve"
  ]
};
const DEFAULT_SETTINGS = {
  appUrl: "https://video-growth.vercel.app",
  connectorToken: "",
  actorName: "",
  channels: "Jotform, AI Agents Podcast, AI Agents",
  connectorId: ""
};
let studioScrapePromise = null;
let watcherOpenPromise = null;
let connectorJobPromise = null;
let localScanPromise = null;
let passivePromise = null;
let verificationPromise = null;
let temporaryTab = null;
const suppressedTabs = new Set();
const temporaryReady = recoverTemporaryTab();
let temporaryLane = temporaryReady;
chrome.tabs.onRemoved?.addListener(tabId => suppressedTabs.delete(tabId));

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await getSettings();
  if (!settings.connectorId) {
    await chrome.storage.sync.set({ connectorId: crypto.randomUUID() });
  }
  await ensureScanAlarms();
  // Migrate even when the connector is offline or not configured.
  await editQueue(() => {});
  await injectAppBridgeIntoAppTabs().catch(() => {});
  await recoverInterruptedOperation().catch(() => {});
  await processQueuedConnectorJobs().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  runStartupMaintenance().catch(() => {});
});

// A worker can wake for a tab or message even if Chrome lost both alarms.
ensureScanAlarms().catch(() => {});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete") return;
  if (!isAppBridgeUrl(tab?.url || "")) return;
  ensureAppBridge(tabId).catch(() => {});
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "youtube-ab-command-poll") {
    await ensureScanAlarms();
    await recoverInterruptedOperation().catch(() => {});
    await flushPendingEvents().catch(() => null);
    if (!studioScrapePromise) {
      const { lastStudioScanResult: last, refreshReceiptScanId } =
        await chrome.storage.local.get(["lastStudioScanResult", "refreshReceiptScanId"]);
      if (refreshReceiptScanId && last?.scanId === refreshReceiptScanId && last.status === "partial") {
        await requestStudioScrapeGuarded({
          channelScope: last.scope.channels, testTypeScope: last.scope.testType,
          openTabsOnly: true
        }).catch(() => {});
      }
    }
    const normal = await processQueuedConnectorJobs().catch((error) => appendDiagnosticLog({
      category: "connector_jobs",
      severity: "warning",
      message: "Queued app check could not run",
      context: { error: error.message }
    }));
    await runPassiveCheck("poll").catch(() => {});
    if (normal?.ok && normal.accepted === false && !normal.jobId) {
      await pollVideoVerification().catch(() => appendDiagnosticLog({
        category: "connector_jobs", severity: "warning", message: "Video verification pending; retrying on the next idle poll."
      }));
      await checkDueTests().catch(() => {});
    }
    return;
  }
  if (alarm.name !== "youtube-ab-heartbeat") return;
  await ensureScanAlarms();
  await runPassiveCheck("scheduled", alarm.scheduledTime).catch((error) => appendDiagnosticLog({
    category: "extension_scan",
    severity: "warning",
    message: "Scheduled scan failed",
    context: { error: error.message }
  }));
  await processQueuedConnectorJobs().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (["get-monitoring", "set-monitoring"].includes(message?.type)) {
    browserMonitoring(message, sender).then(sendResponse)
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "studio-notifications") {
    temporaryReady.then(() => suppressedTabs.has(sender.tab?.id)
      ? { events: [], rejected: 0 }
      : prepareSourceEvents(message.events || [], sender.tab))
      .then(({ events, rejected }) => rejected ? { ok: false, identityRejected: rejected } :
        !events.length ? { ok: true, received: 0 } :
        postEvents(events, sender.tab?.url || "", { channelScope: [events[0].channel] }))
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "send-heartbeat") {
    sendHeartbeat()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "get-control-status") {
    buildControlStatus()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (["scan-studio-tab", "smart-start-watching", "open-watcher-tabs", "deep-scan-active-videos"].includes(message?.type)) {
    runLocalScan(message)
      .then(result => sendResponse(result))
      .catch(error => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "run-scan-job") {
    requestConnectorScanJobGuarded(message.jobId || "")
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "pair-extension") {
    pairExtension(message.payload || {})
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "open-notification-page") {
    openNotificationPage()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "report-missed-notification") {
    reportMissedNotification()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  if (message?.type === "get-connector-config") {
    getSettings()
      .then((settings) => {
        requireConfigured(settings);
        return scanConfig(settings);
      })
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message, code: error.code }));
    return true;
  }
  if (message?.type === "inject-app-bridge") {
    injectAppBridgeIntoAppTabs()
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message }));
    return true;
  }
  return false;
});

function passiveMinutes(config) {
  return Math.max(15, Math.min(240, Number(config?.pollMinutes) || 60));
}

async function ensureScanAlarms(config) {
  config ??= (await chrome.storage.local.get(["lastConnectorConfig"]).catch(() => ({}))).lastConnectorConfig;
  const scan = passiveMinutes(config);
  const command = Math.max(1, Math.min(15, Number(config?.commandPollMinutes) || 1));
  // Recreating an unchanged alarm restarts its countdown.
  async function ensure(name, periodInMinutes, delayInMinutes) {
    const alarm = await chrome.alarms.get(name);
    if (!config && alarm?.periodInMinutes) return;
    if (alarm?.periodInMinutes !== periodInMinutes) {
      await chrome.alarms.create(name, { delayInMinutes, periodInMinutes });
    }
  }
  await Promise.all([
    ensure("youtube-ab-heartbeat", scan, scan === 60 ? minutesUntilNextHour() : Math.min(scan, 5)),
    ensure("youtube-ab-command-poll", command, command)
  ]).catch(error => appendDiagnosticLog({
    category: "extension_scan", severity: "warning", message: "Could not schedule connector alarms",
    context: { error: error.message }
  }).catch(() => {}));
}

async function runStartupMaintenance() {
  await ensureScanAlarms();
  await injectAppBridgeIntoAppTabs().catch(() => {});
  await recoverInterruptedOperation().catch(() => {});
  const result = await runPassiveCheck("startup").catch(() => null);
  if (result?.skipped) await sendHeartbeat().catch(() => {});
  await processQueuedConnectorJobs().catch(() => {});
}

async function buildControlStatus() {
  const [settings, ownedWatchers, pending, local, primaryId, tabs] = await Promise.all([
    getSettings(),
    readOwnedWatchers(),
    pendingQueueState(),
    chrome.storage.local.get(["activeConnectorJob", "pendingLocalScan", "lastStudioScanAt", "lastStudioScanResult", "lastRuntimeConfigAt", "lastRuntimeConfigOk", "studioProgress"]),
    primaryChannel(),
    collectScrapeTabs(false)
  ]);
  return {
    ok: true,
    version: EXTENSION_VERSION,
    configured: Boolean(settings.appUrl && settings.connectorToken),
    connectorId: settings.connectorId || "",
    capabilities: EXTENSION_CAPABILITIES,
    ownedWatchers,
    primaryId,
    ...studioInventory(tabs),
    pending,
    activeJob: local.activeConnectorJob || local.pendingLocalScan || null,
    progress: studioScrapePromise ? local.studioProgress : null,
    lastScanAt: local.lastStudioScanAt || "",
    lastScan: local.lastStudioScanResult || null,
    runtimeConfig: {
      checkedAt: local.lastRuntimeConfigAt || "",
      ok: local.lastRuntimeConfigOk !== false
    }
  };
}

async function prepareSourceEvents(events, tab, watcherTabs) {
  if (!events.length) return { events: [], rejected: 0 };
  const cached = watcherTabs || (await chrome.storage.local.get(["lastConnectorConfig"])).lastConnectorConfig?.watcherTabs;
  const targets = cached || (await scanConfig(await getSettings())).watcherTabs || [];
  const observed = events[0].channelId;
  const target = targets.find(item => watcherId(item) === observed);
  const watcher = tab?.id ? await ownedWatcherForTab(tab.id) : null;
  if (!observed || !target || (watcher && watcher.channelId !== observed) ||
      channelIdentityConflict(observed, [], tab?.url) ||
      events.some(event => event.channelId !== observed ||
        (event.source === "studio_page_status" && (event.structuredStatus !== true ||
          event.verifiedStatusElement !== true || event.url !== tab?.url ||
          !event.videoId || event.videoId !== tab.url.match(/^https:\/\/studio\.youtube\.com\/video\/([\w-]+)\/edit(?:[/?#]|$)/)?.[1])))) {
    return { events: [], rejected: events.length };
  }
  return {
    events: events.map(event => ({
      ...event, channel: target.label || event.channel || "", channelIdentitySource: "observed_studio",
      channelIdentityConfidence: "exact", sourceTabId: tab.id
    })),
    rejected: 0
  };
}

async function showPassiveHealth(monitor) {
  if (!chrome.action) return;
  const title = monitor.warning
    ? "Studio monitoring needs attention. Check the watcher tabs and notification menus."
    : chrome.runtime.getManifest?.().action?.default_title || "YouTube A/B Tests Connector";
  await Promise.allSettled([
    chrome.action.setBadgeText({ text: monitor.warning ? "!" : "" }),
    chrome.action.setTitle({ title })
  ]);
}

function runPassiveCheck(reason, scheduledTime) {
  if (passivePromise) return passivePromise;
  passivePromise = (async () => {
    const settings = await getSettings();
    if (!settings.connectorToken) return { skipped: true };
    const { passiveMonitor: previous, lastConnectorConfig, lastStudioScanAt } =
      await chrome.storage.local.get(["passiveMonitor", "lastConnectorConfig", "lastStudioScanAt"]);
    const now = Date.now();
    const interval = passiveMinutes(lastConnectorConfig) * 60_000;
    // Seed once on upgrade. Subsequent manual scans never move this deadline.
    const last = previous?.checkedAt || Date.parse(lastStudioScanAt);
    const startup = reason === "startup";
    const maxAge = startup ? Math.min(interval, (await runtimeConfigForScan()).startupCatchupMinutes * 60_000) : interval;
    if (!previous?.running && (reason === "scheduled"
      ? scheduledTime && previous?.checkedAt >= scheduledTime
      : last && last <= now && now - last < maxAge)) {
      if (!previous) await chrome.storage.local.set({ passiveMonitor: { checkedAt: last } });
      if (startup) await showPassiveHealth(previous || {});
      return { skipped: true };
    }
    // An interrupted attempt gets one open-tabs-only replay. If that worker
    // also dies, wait for the next interval instead of spinning every poll.
    const replay = Boolean(previous?.running);
    await chrome.storage.local.set({ passiveMonitor: { ...previous, running: !replay, checkedAt: now } });
    return requestStudioScrapeGuarded({
      passive: true, openTabsOnly: replay || reason === "poll", avoidTabSwitch: true
    });
  })().finally(() => { passivePromise = null; });
  return passivePromise;
}

async function pairExtension(payload = {}) {
  const appUrl = cleanAppUrl(payload.appUrl || DEFAULT_SETTINGS.appUrl);
  const current = await getSettings();
  const connectorId = current.connectorId || crypto.randomUUID();
  const response = await fetchWithTimeout(`${appUrl}/api/connector/pairings/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      code: payload.code || "",
      connectorId,
      deviceLabel: payload.deviceLabel || `${payload.actorName || "Reviewer"} Chrome`,
      version: EXTENSION_VERSION,
      capabilities: EXTENSION_CAPABILITIES
    })
  }, 20_000);
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.ok || !result.device?.token) {
    throw new Error(result.error || "Browser pairing failed.");
  }
  await chrome.storage.local.set({
    connectorToken: result.device.token,
    lastConnectorConfig: null, lastConnectorConfigAt: null, lastConnectorConfigOwner: null,
    lastConnectorQuota: null
  });
  await chrome.storage.sync.set({
    appUrl,
    actorName: payload.actorName || current.actorName || "Reviewer",
    connectorId: result.device.connectorId || connectorId
  });
  await sendHeartbeat({ pairedAt: new Date().toISOString() });
  return {
    ok: true,
    connectorId: result.device.connectorId || connectorId,
    label: result.device.label || payload.deviceLabel || "Chrome",
    version: EXTENSION_VERSION
  };
}

async function processQueuedConnectorJobs() {
  return requestConnectorScanJobGuarded("");
}

function requestConnectorScanJobGuarded(requestedJobId = "") {
  if (connectorJobPromise) {
    if (!requestedJobId) return connectorJobPromise;
    return connectorJobPromise.then(result => result.jobId === requestedJobId ? result :
      requestConnectorScanJobGuarded(requestedJobId));
  }
  connectorJobPromise = runConnectorScanJob(requestedJobId).finally(() => {
    connectorJobPromise = null;
  });
  return connectorJobPromise;
}

async function runConnectorScanJob(requestedJobId = "") {
  const settings = await getSettings();
  requireConfigured(settings);
  const { activeConnectorJob: previous } = await chrome.storage.local.get(["activeConnectorJob"]);
  if (previous?.jobId) {
    if (requestedJobId && requestedJobId !== previous.jobId) {
      return { ok: false, queued: true, jobId: requestedJobId, error: "Another check is still running." };
    }
    requestedJobId = previous.jobId;
    const { job } = await readRemoteJob(settings, requestedJobId).catch(async error => {
      if ([403, 404].includes(error.status)) await chrome.storage.local.remove("activeConnectorJob");
      throw error;
    });
    if (JOB_TERMINAL_STATUSES.has(job?.status) || job?.status === "cancel_requested") {
      if (job.status === "cancel_requested") await updateRemoteJob(settings, requestedJobId, { status: "cancelled" });
      await chrome.storage.local.remove("activeConnectorJob");
      return { ok: job.status === "completed", jobId: requestedJobId, status: job.status };
    }
    if (previous.completion && job?.claimedBy === settings.connectorId) {
      return finishRemoteJob(settings, previous);
    }
  }
  const claim = await connectorApi(settings, "/api/connector/jobs/claim", {
    method: "POST",
    body: {
      connectorId: settings.connectorId,
      jobId: requestedJobId,
      version: EXTENSION_VERSION,
      capabilities: EXTENSION_CAPABILITIES
    }
  });
  const job = claim.job;
  if (!job) return {
    ok: !requestedJobId,
    accepted: false,
    queued: Boolean(requestedJobId),
    error: requestedJobId ? "This check is queued for another connected browser." : "",
    message: requestedJobId ? "Waiting for the browser assigned to these channels." : "No queued app checks."
  };
  if (previous?.completion && previous.jobId === job.jobId) return finishRemoteJob(settings, previous);
  const active = { jobId: job.jobId, channels: job.channels || [], testType: job.testType || "all",
    status: "running", startedAt: new Date().toISOString(), scanId: previous?.scanId || crypto.randomUUID() };
  await chrome.storage.local.set({ activeConnectorJob: active });
  // Resolve Auto inside the serialized scan, not before waiting behind another check.
  const remoteConfig = job.mode === "monitoring" ? null : await scanConfig(settings);
  const channels = active.channels.length || !remoteConfig ? active.channels :
    remoteConfig.channels?.length ? remoteConfig.channels : splitChannels(settings.channels);
  await updateRemoteJob(settings, job.jobId, {
    status: "running", progress: jobProgress("starting", "Preparing browser check.", 4, channels)
  });
  const results = await requestStudioScrapeGuarded({
    userInitiated: true, channelScope: channels, testTypeScope: active.testType, remoteConfig, scanId: active.scanId,
    respectClosed: job.mode === "monitoring", connectorJob: { jobId: job.jobId, settings, channels }
  });
  const { status, receipts: coverage, tabs, diagnosis, runtimeConfigVersion } = results;
  active.completion = {
    status, progress: jobProgress(status, diagnosis.message, 100, channels, coverage),
    result: { totals: summarizeScanResults(tabs), coverage, scanId: active.scanId, diagnosis, runtimeConfigVersion }
  };
  await chrome.storage.local.set({ activeConnectorJob: active });
  return { ...await finishRemoteJob(settings, active), tabs };
}

async function finishRemoteJob(settings, active) {
  const { job } = await updateRemoteJob(settings, active.jobId, active.completion);
  const status = job?.status;
  if (!JOB_TERMINAL_STATUSES.has(status)) throw new Error("Awaiting job completion acknowledgement.");
  await chrome.storage.local.remove("activeConnectorJob");
  return { ok: status === "completed", accepted: true, jobId: active.jobId, status, coverage: active.completion.result.coverage };
}

async function recoverInterruptedOperation() {
  const local = await chrome.storage.local.get(["activeConnectorJob", "pendingLocalScan"]);
  if (local.pendingLocalScan && !localScanPromise) runLocalScan(local.pendingLocalScan).catch(() => {});
  if (local.activeConnectorJob?.jobId && !connectorJobPromise) return requestConnectorScanJobGuarded(local.activeConnectorJob.jobId);
}

// The popup dispatches one command. Nothing after dispatch depends on the port
// remaining open. The next command alarm replays an interrupted worker.
function runLocalScan(message) {
  if (localScanPromise) return Promise.resolve({ ok: false, error: "A browser scan is already running." });
  const command = {
    type: message.type, scanId: message.scanId || crypto.randomUUID(),
    channelScope: normalizeChannels(message.channelScope), testTypeScope: message.testTypeScope || "all",
    targets: message.targets || [], onlyMissing: message.onlyMissing !== false,
    openTabsOnly: message.openTabsOnly === true, due: message.due === true
  };
  localScanPromise = (async () => {
    await chrome.storage.local.set({ pendingLocalScan: command });
    try {
      if (command.openTabsOnly) return await requestStudioScrapeGuarded({ ...command, userInitiated: true });
      if (command.type === "deep-scan-active-videos") return await deepScanActiveVideos(command);
      if (command.type !== "scan-studio-tab") return await openWatcherTabsGuarded(command.targets, command);
      return await requestStudioScrapeGuarded({ ...command, userInitiated: true });
    } finally {
      await chrome.storage.local.remove("pendingLocalScan");
    }
  })().finally(() => { localScanPromise = null; });
  return localScanPromise;
}

async function updateRemoteJob(settings, jobId, update) {
  return connectorApi(settings, `/api/connector/jobs/${encodeURIComponent(jobId)}`, {
    method: "PATCH",
    body: { connectorId: settings.connectorId, ...update }
  });
}

async function readRemoteJob(settings, jobId) {
  return connectorApi(settings, `/api/connector/jobs/${encodeURIComponent(jobId)}?connectorId=${encodeURIComponent(settings.connectorId || "")}`);
}

async function connectorJobCancelled(jobContext) {
  if (!jobContext?.jobId || !jobContext?.settings) return false;
  const result = await readRemoteJob(jobContext.settings, jobContext.jobId);
  return result.job?.status === "cancel_requested" || JOB_TERMINAL_STATUSES.has(result.job?.status);
}

async function connectorApi(settings, path, options = {}) {
  const response = await fetchWithTimeout(`${cleanAppUrl(settings.appUrl)}${path}`, {
    method: options.method || "GET",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${settings.connectorToken}`
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {})
  }, 20_000);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.ok !== true) {
    const error = new Error(payload.error || `Extension control request failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function jobProgress(stage, message, percent, channels = [], coverage = []) {
  return {
    stage,
    message,
    percent,
    channels,
    coverage,
    updatedAt: new Date().toISOString()
  };
}

function busyCheckingStudio(includeTab = true) {
  return Boolean(connectorJobPromise || localScanPromise || studioScrapePromise || watcherOpenPromise ||
    passivePromise || (includeTab && temporaryTab));
}

async function pollVideoVerification() {
  if (verificationPromise || busyCheckingStudio()) return;
  verificationPromise = verifyOneCase().finally(() => { verificationPromise = null; });
  return verificationPromise;
}

// The bell can miss a finish. Once a day, read the pages of tests that reached two weeks without one.
async function checkDueTests() {
  if (verificationPromise || busyCheckingStudio()) return;
  const { lastDueCheckAt = 0 } = await chrome.storage.local.get(["lastDueCheckAt"]);
  if (Date.now() - lastDueCheckAt < 20 * 60 * 60_000) return;
  const settings = await getSettings();
  if (!settings.connectorId || !settings.connectorToken) return;
  const { watcherTabs } = await recentConnectorConfig(settings);
  const open = await watchedVideoChannels(watcherTabs);
  if (!open.length || busyCheckingStudio()) return;
  await chrome.storage.local.set({ lastDueCheckAt: Date.now() });
  return runLocalScan({ type: "deep-scan-active-videos", due: true,
    channelScope: watcherTabs.filter(item => open.includes(watcherId(item))).map(item => item.label) });
}

function monitoringPrimary(preference, watcherTabs) {
  return preference || expectedChannel("Jotform", watcherTabs);
}

async function watchedVideoChannels(watcherTabs) {
  const primary = monitoringPrimary(await primaryChannel(), watcherTabs);
  const scope = currentMonitoring(primary, watcherTabs, await collectScrapeTabs(false));
  if (scope.missingPrimary) return [];
  return scope.ids.filter(id => /^UC[\w-]{22}$/.test(id) && (id === primary || scope.openIds.includes(id)));
}

async function verifyOneCase() {
  const settings = await getSettings();
  const { connectorId, appUrl } = settings;
  if (!connectorId || !settings.connectorToken) return;
  const local = await chrome.storage.local.get(["pendingVerification", "pendingLocalScan", "activeConnectorJob"]);
  if (local.pendingLocalScan || local.activeConnectorJob) return;
  const post = body => connectorApi(settings, "/api/connector/verify", { method: "POST", body });
  let pending = local.pendingVerification;
  if (pending && (pending.appUrl !== appUrl || pending.body.connectorId !== connectorId ||
      pending.expiresAt <= Date.now())) {
    await chrome.storage.local.remove("pendingVerification");
    pending = null;
  }
  if (!pending) {
    const { watcherTabs } = await recentConnectorConfig(settings);
    const channelIds = await watchedVideoChannels(watcherTabs);
    if (!channelIds.length || busyCheckingStudio()) return;
    const { job } = await post({ action: "claim", connectorId, channelIds });
    if (!job) return;
    const { jobId, caseId, revision, leaseToken, videoId, channelId } = job;
    const expiresAt = typeof job.expiresAt === "number" ? job.expiresAt : Date.parse(job.expiresAt);
    if (![jobId, caseId, leaseToken].every(value => typeof value === "string" && value.trim()) ||
        revision == null || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) return;
    const body = { action: "complete", connectorId, jobId, leaseToken, caseId, revision, videoId, channelId,
      status: "unresolved", event: null, error: "Browser interrupted during verification." };
    pending = { appUrl, expiresAt, body };
    // If killed mid-read, acknowledge interruption instead of opening another
    // tab on this lease. The server alone schedules a new attempt.
    await chrome.storage.local.set({ pendingVerification: pending });
    const idleLease = () => !busyCheckingStudio(false) && Date.now() < expiresAt;
    const allowed = async () => idleLease() && (await watchedVideoChannels(watcherTabs)).includes(channelId) && idleLease();
    if (typeof videoId !== "string" || !/^[\w-]{11}$/.test(videoId) || !channelIds.includes(channelId)) {
      body.status = "cancelled";
      body.error = "Invalid or unwatched Studio target.";
    } else {
      try {
        const event = await readTargetVideo({ videoId, channelId, testType: job.testType, expiresAt }, allowed);
        if (event && await allowed()) {
          body.status = "verified";
          body.event = event;
          delete body.error;
        } else {
          body.status = "cancelled";
          body.error = "Channel closed, check stopped or tab ownership lost.";
        }
      } catch (error) {
        body.error = error.message.slice(0, 250);
      }
    }
    await chrome.storage.local.set({ pendingVerification: pending });
  }
  if (pending.expiresAt > Date.now()) {
    try {
      await post(pending.body);
    } catch (error) {
      if (![400, 404, 409, 410, 422].includes(error.status)) throw error;
    }
  }
  await chrome.storage.local.remove("pendingVerification");
}

async function readTargetVideo({ videoId, channelId, testType, expiresAt = Infinity }, allowed, onOpen) {
  if (!/^[\w-]{11}$/.test(videoId) || !/^UC[\w-]{22}$/.test(channelId)) throw new Error("Invalid Studio IDs.");
  const url = "https://studio.youtube.com/video/" + videoId + "/edit";
  return withTemporaryTab(url, async (tab, owner) => {
    await ensureContentScript(tab.id);
    if (!await allowed() || !untouched(owner, await chrome.tabs.get(tab.id))) return null;
    const remaining = Math.min(12000, expiresAt - Date.now());
    if (remaining <= 0) return null;
    const response = await boundedTabCall(chrome.tabs.sendMessage(tab.id, {
      type: "verify-studio-video", temporary: true, videoId, channelId, testType,
      requireRange: Number.isFinite(expiresAt), waitMs: Math.max(0, remaining - 1500)
    }), remaining);
    if (!untouched(owner, await chrome.tabs.get(tab.id))) return null;
    const event = response?.event;
    if (!response?.ok || event?.verifiedStatusElement !== true || event.structuredStatus !== true ||
        event.source !== "studio_page_status" || event.videoId !== videoId || event.channelId !== channelId ||
        event.url !== url || !event.rawText || (event.pageIdentity && (event.pageIdentity.url !== url ||
          event.pageIdentity.videoId !== videoId || event.pageIdentity.channelId !== channelId)) ||
        (testType && testType !== "all" && event.explicitTestType && event.explicitTestType !== testType)) {
      throw new Error(response?.error || "No exact structured video status.");
    }
    return event;
  }, allowed, onOpen);
}

function jobCompletionMessage(status, coverage) {
  if (status === "cancelled") return "Check stopped safely. Signals already found were retained.";
  const checked = coverage.filter((item) => item.status === "checked").length;
  if (status === "partial") return `${checked} of ${coverage.length} requested channels were checked.`;
  return coverage.length ? `${checked} of ${coverage.length} requested channels were checked.` : "Browser check completed.";
}

function requestStudioScrapeGuarded(options = {}) {
  const previous = studioScrapePromise || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {
    try {
      return await requestStudioScrape(options);
    } catch (error) {
      if (!options.passive) throw error;
      // A worker-level failure must not keep advertising the previous green scan.
      const { lastConnectorConfig: config } = await chrome.storage.local.get(["lastConnectorConfig"]);
      const watcherTabs = config?.watcherTabs || [];
      const primary = await primaryChannel().catch(() => "");
      const channelScope = primary ? [primary] :
        normalizeChannels(config?.channels?.length ? config.channels : watcherTabs.map(tab => tab.label));
      const scope = scanScopeSummary({ channelScope });
      const scanId = crypto.randomUUID();
      const receipts = channelReceipts([], { scanId, scope, watcherTabs });
      await saveStudioScanResults([], { ...options, channelScope, watcherTabs, scope, receipts, scanId,
        status: "partial", diagnosis: { severity: "warn", code: "scope", message: "Scheduled Studio check failed." } });
      throw error;
    } finally {
      await chrome.storage.local.remove("studioProgress").catch(() => {});
    }
  }).finally(() => {
    if (studioScrapePromise === operation) studioScrapePromise = null;
  });
  studioScrapePromise = operation;
  return operation;
}

function openWatcherTabsGuarded(requestedTargets = [], options = {}) {
  if (watcherOpenPromise) return watcherOpenPromise;
  watcherOpenPromise = openWatcherTabs(requestedTargets, options).finally(() => {
    watcherOpenPromise = null;
  });
  return watcherOpenPromise;
}

async function scanConfig(settings) {
  return fetchConnectorConfig(settings).catch(async error => {
    const { lastConnectorConfig, lastConnectorConfigAt, lastConnectorConfigOwner, lastConnectorQuota,
      lastHeartbeatResult, lastHeartbeatAt } = await chrome.storage.local.get([
      "lastConnectorConfig", "lastConnectorConfigAt", "lastConnectorConfigOwner", "lastConnectorQuota",
      "lastHeartbeatResult", "lastHeartbeatAt"
    ]);
    const age = Date.now() - Date.parse(lastConnectorConfigAt);
    const appUrl = cleanAppUrl(settings.appUrl);
    const matchesDevice = record => Boolean(settings.connectorId && record?.appUrl === appUrl &&
      record.connectorId === settings.connectorId);
    // Older versions lack the owner field. Accept that cache only for
    // production, if its authenticated reply named this device.
    const ownerMatches = Boolean(settings.connectorId) && (lastConnectorConfigOwner
      ? matchesDevice(lastConnectorConfigOwner)
      : appUrl === DEFAULT_SETTINGS.appUrl && Array.isArray(lastConnectorConfig?.connectorStatus) &&
        lastConnectorConfig.connectorStatus.some(item => item?.connectorId === settings.connectorId));
    const recentQuota = matchesDevice(lastConnectorQuota) && Date.now() >= lastConnectorQuota.at &&
      Date.now() - lastConnectorQuota.at <= OFFLINE_CONFIG_TTL_MS;
    // Upgrade from a version that saved quota errors only in heartbeat replies.
    const heartbeatAge = Date.now() - Date.parse(lastHeartbeatAt);
    const legacyQuota = lastConnectorQuota === undefined && appUrl === DEFAULT_SETTINGS.appUrl &&
      Boolean(settings.connectorId) && lastHeartbeatResult?.type === QUOTA_CODE &&
      heartbeatAge >= 0 && heartbeatAge <= 24 * 60 * 60 * 1000 &&
      (!Number.isFinite(age) || heartbeatAge < age);
    const quota = (error.status === 503 && error.code === QUOTA_CODE) ||
      (error.transport === true && (recentQuota || legacyQuota));
    if (error.transport && legacyQuota) await rememberQuota(settings, Date.parse(lastHeartbeatAt));
    const trustedWatchers = ownerMatches && age >= 0 && age <= OFFLINE_CONFIG_TTL_MS &&
      /^[a-f0-9]{16}$/.test(lastConnectorConfig?.configRevision || "") &&
      Array.isArray(lastConnectorConfig?.watcherTabs) && lastConnectorConfig.watcherTabs.length > 0;
    if (quota) {
      if (trustedWatchers) return { ...lastConnectorConfig, ok: false, staleConfig: true,
        offlineCapture: true, code: QUOTA_CODE };
      // If an old cache cannot be bound to this device, only the explicitly
      // selected Jotform primary is a known ID/label pair for this deployment.
      if (settings.connectorId && appUrl === DEFAULT_SETTINGS.appUrl &&
          await primaryChannel().catch(() => "") === JOTFORM_STUDIO_ID) {
        return { ok: false, staleConfig: true, offlineCapture: true, code: QUOTA_CODE,
          channels: ["Jotform"], watcherTabs: [{ label: "Jotform",
            url: "https://studio.youtube.com/channel/" + JOTFORM_STUDIO_ID }] };
      }
    }
    return { ...lastConnectorConfig, ok: false, staleConfig: true, offlineCapture: false,
      code: quota ? QUOTA_CODE : error.status === 401 || error.status === 403 ? "connection_rejected" : error.code,
      error: error.message };
  });
}

async function primaryChannel() {
  const { primaryChannelId } = await chrome.storage.local.get(["primaryChannelId"]);
  if (primaryChannelId !== undefined) return primaryChannelId;
  const response = await fetch(chrome.runtime.getURL("monitoring.json"));
  if (!response.ok) throw new Error("Cannot read this browser's monitoring preference.");
  const { primaryId } = await response.json();
  if (primaryId !== "" && !/^UC[\w-]{22}$/.test(primaryId)) throw new Error("Invalid primary channel.");
  return primaryId;
}

function studioInventory(tabs) {
  const open = new Set();
  let unresolvedEditors = 0;
  for (const tab of tabs) {
    if (!tab.url?.startsWith("https://studio.youtube.com/")) continue;
    const id = studioChannelId(tab.url) || tab.studioStatus?.channelId;
    if (id) open.add(id);
    else if (classifyStudioTab(tab) === "studio_video") unresolvedEditors++;
  }
  return { openIds: [...open], unresolvedEditors };
}

function currentMonitoring(primaryId, watcherTabs, tabs) {
  const { openIds, unresolvedEditors } = studioInventory(tabs);
  return monitoringScope(primaryId, watcherTabs, openIds, unresolvedEditors);
}

async function browserMonitoring(message, sender) {
  const settings = await getSettings();
  if (!isAppBridgeUrl(sender.url) || new URL(sender.url).origin !== new URL(settings.appUrl).origin ||
      sender.frameId !== 0) throw new Error("Use the connected dashboard to change monitoring.");
  const save = message.type === "set-monitoring";
  const [config, primaryId, tabs] = await Promise.all([
    fetchConnectorConfig(settings), save ? message.primaryId : primaryChannel(), collectScrapeTabs(false)
  ]);
  const scope = currentMonitoring(primaryId, config.watcherTabs, tabs);
  if (save) {
    if (typeof primaryId !== "string" || scope.missingPrimary) throw new Error("Choose a current channel with a verified Studio ID.");
    await chrome.storage.local.set({ primaryChannelId: primaryId });
  }
  return { ok: true, connectorId: settings.connectorId, ...scope };
}

async function requestStudioScrape(options = {}) {
  const settings = await getSettings();
  requireConfigured(settings);
  const remote = options.remoteConfig || await scanConfig(settings);
  const localOnly = remote.offlineCapture && !options.remoteConfig && !options.connectorJob &&
    !options.respectClosed && !options.channelScope?.length &&
    (options.passive || (options.userInitiated && options.openTabsOnly));
  if (localOnly) options = { ...options, openTabsOnly: true };
  const runtimeConfig = localOnly ? normalizeRuntimeConfig(await cachedRuntimeConfig() || DEFAULT_RUNTIME_CONFIG) :
    await runtimeConfigForScan();
  const watcherTabs = remote.watcherTabs || [];
  const tabs = await collectScrapeTabs(!localOnly && runtimeConfig.openYoutubeFallback, localOnly);
  const automatic = !options.respectClosed && !options.channelScope?.length;
  const preference = automatic || options.respectClosed ? await primaryChannel() : "";
  const primaryId = options.passive ? monitoringPrimary(preference, watcherTabs) : preference;
  const personal = currentMonitoring(primaryId, watcherTabs, tabs);
  const channelScope = normalizeChannels(!automatic ? options.channelScope : (options.passive || localOnly) && !primaryId ?
    personal.openIds.map(id => watcherTabs.find(target => watcherId(target) === id)?.label) : primaryId ?
    [...(personal.missingPrimary ? [primaryId] : []), ...personal.channels] :
    remote.channels?.length ? remote.channels : watcherTabs.length ? watcherTabs.map(item => item.label) : settings.channels);
  const { verificationReceipt } = await chrome.storage.local.get(["verificationReceipt"]);
  const ended = verificationReceipt && verificationReceipt.appUrl === settings.appUrl &&
    Date.parse(verificationReceipt.endsAt) <= Date.now();
  const scanOptions = { ...options, localOnly, channelScope, runtimeConfig, watcherTabs, witnessCaptures: [],
    collectWitness: !localOnly && !ended && !["title","thumbnail"].includes(options.testTypeScope) };
  const scope = scanScopeSummary(scanOptions);
  const context = { scanId: options.scanId || crypto.randomUUID(), jobId: options.connectorJob?.jobId || "", scope, watcherTabs };
  let scopeError = personal.scopeError;
  if ((primaryId || options.respectClosed) && remote.staleConfig && !localOnly) {
    scopeError = "Could not verify current watcher settings. Check again.";
  } else if (options.respectClosed && !scopeError && (!primaryId || channelScope[0] !== personal.channels[0] ||
      channelScope.length !== personal.channels.length || channelScope.some(label => !personal.channels.includes(label)))) {
    scopeError = "Monitored channels changed. Check again.";
  }
  // Never rebind a queued label to a replacement primary, or expand an empty Auto job.
  const blocked = personal.missingPrimary || (options.respectClosed && scopeError) ||
    (primaryId && remote.staleConfig && !localOnly);
  const ids = blocked ? [] : localOnly ? personal.openIds :
    primaryId ? personal.ids : [...new Set(channelScope.map(channel => expectedChannel(channel, watcherTabs)).filter(Boolean))];
  const results = [];
  let cancelled = false;
  // Only run independent, already-open channels in pairs. Creating persistent
  // watchers still updates a shared ownership list and stays sequential.
  for (let index = 0; index < ids.length;) {
    if (await connectorJobCancelled(options.connectorJob)) {
      cancelled = true;
      break;
    }
    const batch = ids.slice(index, index + 2);
    if (batch[0] === primaryId || !batch.every(id => tabs.some(tab => studioChannelId(tab.url) === id))) batch.splice(1);
    const names = batch.map(id => watcherTabs.find(item => watcherId(item) === id)?.label || id);
    const message = "Checking " + names.join(" and ") + " (" + (index + 1) +
      (batch.length > 1 ? "-" + (index + batch.length) : "") + " of " + ids.length + ")";
    await chrome.storage.local.set({ studioProgress: { message, scanId: context.scanId, channels: batch } });
    if (context.jobId) {
      const current = channelReceipts(results, context);
      await updateRemoteJob(settings, context.jobId, {
        status: "running",
        progress: jobProgress("checking", message, progressPercent(index, channelScope.length), channelScope, current)
      });
    }
    const outcomes = await Promise.allSettled(batch.map(id => checkChannel(id, batch)));
    for (const [offset, outcome] of outcomes.entries()) {
      if (outcome.status === "rejected") {
        results.push({ expectedChannelId: batch[offset], ok: false, error: outcome.reason.message });
      } else results.push(...outcome.value);
    }
    index += batch.length;
    if (cancelled) break;
  }

  async function checkChannel(id, batch) {
    const results = [];
    const optional = Boolean((primaryId || options.passive) && id !== primaryId);
    const candidates = tabs.filter(tab => (studioChannelId(tab.url) || tab.studioStatus?.channelId) === id &&
      (!optional || tab.url.startsWith("https://studio.youtube.com/")));
    const target = watcherTabs.find(item => watcherId(item) === id);
    const hasWatcher = candidates.length > 0;
    const longerWait = { ...runtimeConfig, waitForRowsMs: Math.max(7000, runtimeConfig.waitForRowsMs),
      waitAfterOpenMs: Math.max(1800, runtimeConfig.waitAfterOpenMs), accessibleLabelsEnabled: true };
    let read = false;
    let retry;
    for (const tab of candidates) {
      if (tab !== candidates[0] && await connectorJobCancelled(options.connectorJob)) {
        cancelled = true;
        break;
      }
      const result = await captureTab(tab, id, scanOptions);
      results.push(result);
      if (result.identityConflict || result.cancelled) return results;
      if (!retry && !result.candidates && !result.identityConflict &&
          (result.retryable || (result.captureVerified && result.diagnostics?.readMethod === "unread"))) {
        retry = { tab, result };
      }
      if (usableBell(result)) {
        read = true;
        break;
      }
    }
    if (cancelled) return results;
    const allowFresh = !options.openTabsOnly && runtimeConfig.openYoutubeFallback &&
      studioChannelId(target?.url) === id && hasWatcher && !read &&
      !results.some(row => row.candidates || row.identityConflict) &&
      results.some(row => (row.captureVerified && row.diagnostics?.readMethod === "unread") ||
        row.sleeping || row.timedOut);
    if (allowFresh && !(await connectorJobCancelled(options.connectorJob)) &&
        (!optional || await stillOpen(candidates, id))) {
      await retryProgress(id, target, batch);
      const recovered = await freshDashboardCapture(id, scanOptions, retry ? null : longerWait, async () =>
        !(await connectorJobCancelled(options.connectorJob)) && (!optional || await stillOpen(candidates, id)));
      if (!recovered) return results;
      results.push(recovered);
      if (usableBell(recovered) || recovered.identityConflict || recovered.cancelled) return results;
    }
    // Try another existing tab first. Never repeat a capture with deliveries,
    // a timed-out menu interaction, or conflicting identity.
    if (!read && retry && !results.some(row => row.expectedChannelId === id && row.candidates) &&
        !(await connectorJobCancelled(options.connectorJob))) {
      await retryProgress(id, target, batch);
      await delay(350);
      const current = await chrome.tabs.get(retry.tab.id).catch(() => null);
      if (current?.url === retry.tab.url && !current.discarded) {
        const result = await captureTab(current, id, {
          ...scanOptions, repair: retry.result.retryable,
          runtimeConfig: longerWait
        });
        if (result.captureVerified || !retry.result.captureVerified) results[results.indexOf(retry.result)] = result;
        if (result.identityConflict || result.cancelled) return results;
        read = usableBell(result);
      }
    }
    if (!optional && !read && !hasWatcher && !options.openTabsOnly && runtimeConfig.openYoutubeFallback &&
        studioChannelId(target?.url) === id && !(await connectorJobCancelled(options.connectorJob))) {
      try {
        const open = await chrome.tabs.query({ url: "https://studio.youtube.com/*" });
        let dashboard = open.find(tab => tab.id !== temporaryTab?.tabId && studioChannelId(tab.url || tab.pendingUrl) === id);
        const fresh = !dashboard;
        if (fresh) {
          dashboard = await chrome.tabs.create({ url: "https://studio.youtube.com/channel/" + id, active: false });
          await saveOwnedWatcher(watcherRecord(dashboard, target));
        }
        const first = await captureTab(dashboard, id, { ...scanOptions, freshChannelId: fresh ? id : "" });
        results.push(first);
        if (!usableBell(first) && !first.cancelled && !first.candidates && !first.identityConflict &&
            !first.timedOut && !(await connectorJobCancelled(options.connectorJob))) {
          await retryProgress(id, target, batch);
          const current = await chrome.tabs.get(dashboard.id);
          if (studioChannelId(current.url) === id && !current.discarded && (!fresh || !current.active)) {
            results.push(await captureTab(current, id, { ...scanOptions, runtimeConfig: longerWait }));
          }
        }
      } catch (error) {
        results.push({ expectedChannelId: id, ok: false, error: error.message });
      }
    }
    return results;
  }
  if ((primaryId || options.passive) && automatic && !scopeError) {
    // A secondary channel closed during capture is not a failed obligation.
    // Preserve any evidence already collected and any actual delivery failures.
    const current = currentMonitoring(primaryId, watcherTabs, await collectScrapeTabs(false, localOnly));
    scopeError ||= current.scopeError;
    scope.channels = channelScope.filter(label => {
      const id = expectedChannel(label, watcherTabs);
      return scopeError || !id || id === primaryId || current.openIds.includes(id) ||
        results.some(row => row.expectedChannelId === id && (row.candidates || row.deferred));
    });
  }
  if (!cancelled && !scopeError && !options.passive && !primaryId && !options.openTabsOnly && shouldDeepScanFallback(results, scanOptions)) {
    const deep = await deepScanActiveVideos({ ...scanOptions, limit: 4, reason: "finish-signal-fallback" });
    results.push(...deep.results);
  }
  cancelled ||= await connectorJobCancelled(options.connectorJob);
  const pending = await editQueue(queue => queue);
  const receipts = channelReceipts(results, { ...context, pending });
  if (localOnly) {
    for (const receipt of receipts) {
      if (receipt.committed) {
        Object.assign(receipt, { committed: false, status: "partial", error: "Read locally; dashboard unavailable." });
      }
    }
  }
  const localReads = receipts.filter(receipt => receipt.readVerified).length;
  const status = (scopeError || localOnly) && !cancelled ? "partial" : finalJobStatus(receipts, cancelled);
  const diagnosis = localOnly && !cancelled
    ? { severity: "warn", code: "offline_capture", message: localReads
      ? localReads + " of " + ids.length + " open Studio channels read locally. Delivery will retry."
      : ids.length ? "Could not verify any open Studio bells. Queued signals are kept for retry."
        : "No open Studio tab could be verified for your watched channels. Open your channel dashboard in Studio." }
    : status === "completed"
    ? { severity: "ok", code: "verified", message: jobCompletionMessage(status, receipts) }
    : { severity: "warn", code: scopeError && !cancelled ? "scope" : status,
      message: scopeError && !cancelled ? scopeError : jobCompletionMessage(status, receipts) };
  await saveStudioScanResults(results, { ...scanOptions, ...context, receipts, status, diagnosis });
  if (!localOnly) await sendHeartbeat({ lastStudioScan: await buildLastStudioScanPayload() }).catch(() => {});
  return { ok: status === "completed", cancelled, status, tabs: results, diagnosis, scope, receipts,
    scanId: context.scanId, runtimeConfigVersion: runtimeConfig.version || "" };

  async function retryProgress(id, target, batch) {
    const message = "Retrying " + (target?.label || id);
    await chrome.storage.local.set({ studioProgress: { message, scanId: context.scanId, channels: batch, retryingId: id } });
  }
}

function usableBell(result) {
  return result.captureVerified && !result.identityConflict && !result.diagnostics?.truncated &&
    ["empty", "rows", "accessibility"].includes(result.diagnostics?.readMethod);
}

async function stillOpen(candidates, id) {
  for (const tab of candidates) {
    const current = await chrome.tabs.get(tab.id).catch(() => null);
    if (current?.url === tab.url && current.url.startsWith("https://studio.youtube.com/") &&
        (studioChannelId(current.url) || tab.studioStatus?.channelId) === id) return true;
  }
  return false;
}

async function boundedTabCall(promise, timeout = 3000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("Studio tab did not respond in time.")), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

function untouched(owner, tab) {
  return Boolean(tab && !owner.lost && owner.tabId === tab.id && !tab.active && !tab.pinned && !tab.audible &&
    tab.windowId === owner.windowId && tab.url === owner.url && (!tab.pendingUrl || tab.pendingUrl === owner.url) &&
    (!owner.lastAccessed || owner.lastAccessed === tab.lastAccessed));
}

function watchOwnership(owner) {
  const release = tabId => {
    if (owner.tabId !== tabId) return;
    owner.lost = true;
    chrome.storage.session?.remove("temporaryStudioTab").catch(() => {});
  };
  const activated = info => release(info.tabId);
  const updated = (tabId, change) => {
    if (change.pinned || change.audible || (change.url && change.url !== owner.url) ||
        (owner.ready && change.status === "loading")) release(tabId);
  };
  chrome.tabs.onActivated?.addListener(activated);
  chrome.tabs.onUpdated.addListener(updated);
  chrome.tabs.onDetached?.addListener(release);
  return () => {
    chrome.tabs.onActivated?.removeListener(activated);
    chrome.tabs.onUpdated.removeListener?.(updated);
    chrome.tabs.onDetached?.removeListener(release);
  };
}

async function closeUntouched(owner) {
  const tab = await chrome.tabs.get(owner.tabId).catch(() => null);
  if (untouched(owner, tab)) await chrome.tabs.remove(owner.tabId).catch(() => {});
}

// A persisted tab ID alone is not ownership. Session storage survives worker
// suspension, and the isolated-world marker dies with the original document.
async function recoverTemporaryTab() {
  if (!chrome.storage.session) return;
  let stop;
  try {
    const { temporaryStudioTab: owner } = await chrome.storage.session.get(["temporaryStudioTab"]);
    if (!owner?.tabId || !owner.nonce) return;
    suppressedTabs.add(owner.tabId);
    stop = watchOwnership(owner);
    const current = await chrome.tabs.get(owner.tabId);
    if (!untouched(owner, current) || current.discarded || current.frozen) return;
    const [probe] = await boundedTabCall(chrome.scripting.executeScript({
      target: { tabId: owner.tabId }, func: () => globalThis.__abTemporaryDocument
    }));
    if (probe?.result === owner.nonce) await closeUntouched(owner);
  } catch {
    // Never close an unverifiable document.
  } finally {
    stop?.();
    await chrome.storage.session.remove("temporaryStudioTab").catch(() => {});
  }
}

function withTemporaryTab(url, read, allowed = async () => true, onOpen) {
  const operation = temporaryLane.then(async () => {
    if (!await allowed()) return null;
    const tab = await chrome.tabs.create({ url, active: false });
    if (!tab?.id) throw new Error("Studio did not open.");
    const owner = { tabId: tab.id, url, windowId: tab.windowId, lastAccessed: tab.lastAccessed,
      nonce: crypto.randomUUID(), lost: Boolean(tab.active || tab.pinned) };
    temporaryTab = owner;
    suppressedTabs.add(tab.id);
    const stop = watchOwnership(owner);
    try {
      onOpen?.();
      await chrome.storage.session?.set({ temporaryStudioTab: owner });
      const current = await waitForTabReady(tab.id, 15000);
      if (!current) throw new Error("Studio did not finish loading.");
      if (!untouched(owner, current)) {
        owner.lost = true;
        return null;
      }
      owner.ready = true;
      if (chrome.storage.session) {
        await boundedTabCall(chrome.scripting.executeScript({
          target: { tabId: tab.id }, args: [owner.nonce],
          func: nonce => { globalThis.__abTemporaryDocument = nonce; }
        }));
      }
      if (owner.lost || !await allowed()) return null;
      return await read(current, owner);
    } finally {
      await closeUntouched(owner).catch(() => {});
      stop();
      temporaryTab = null;
      await chrome.storage.session?.remove("temporaryStudioTab").catch(() => {});
    }
  });
  temporaryLane = operation.catch(() => {});
  return operation;
}

async function freshDashboardCapture(id, options, retryConfig, allowed) {
  const url = "https://studio.youtube.com/channel/" + id;
  try {
    return await withTemporaryTab(url, async (tab, owner) => {
      const fresh = { ...options, owner, freshChannelId: id };
      const first = await captureTab(tab, id, fresh);
      if (!retryConfig || usableBell(first) || first.identityConflict || first.cancelled ||
          first.candidates || first.timedOut || owner.lost || !await allowed()) return first;
      return captureTab(tab, id, { ...fresh, runtimeConfig: retryConfig, repair: first.retryable });
    }, allowed);
  } catch (error) {
    return { expectedChannelId: id, ok: false, error: error.message };
  }
}

async function captureTab(tab, expectedChannelId, options) {
  const result = { tabId: tab.id, tabTitle: tab.title || "", tabUrl: tab.url || "", expectedChannelId };
  try {
    if (tab.discarded || tab.frozen) {
      result.sleeping = true;
      throw new Error("Studio tab is sleeping.");
    }
    const fresh = options.freshChannelId === expectedChannelId;
    const originalUrl = tab.url || tab.pendingUrl;
    const currentTab = await waitForTabReady(tab.id, fresh ? 15000 : 8000);
    if (!currentTab || currentTab.discarded || currentTab.frozen ||
        (!fresh && currentTab.url !== originalUrl) || (currentTab.pendingUrl && currentTab.pendingUrl !== currentTab.url) ||
        (options.owner && !untouched(options.owner, currentTab)) ||
        channelIdentityConflict(expectedChannelId, [], currentTab.url) ||
        !/^https:\/\/(studio|www)\.youtube\.com\//.test(currentTab.url)) {
      result.identityConflict = Boolean(currentTab && currentTab.url !== originalUrl);
      throw new Error("Studio tab changed or is unavailable.");
    }
    if (fresh && (studioChannelId(currentTab.url) !== expectedChannelId || currentTab.active)) {
      throw new Error("Background Studio page changed.");
    }
    const captureUrl = currentTab.url;
    await ensureContentScript(tab.id, options.repair);
    const before = await chrome.tabs.get(tab.id);
    if (before.url !== captureUrl || (before.pendingUrl && before.pendingUrl !== before.url) ||
        (options.owner && !untouched(options.owner, before))) {
      result.identityConflict = true;
      throw new Error("Studio tab changed before reading.");
    }
    if (options.owner?.lost || await connectorJobCancelled(options.connectorJob)) {
      return { ...result, ok: false, cancelled: true };
    }
    const config = options.runtimeConfig || DEFAULT_RUNTIME_CONFIG;
    const timeout = 10_000 + config.waitAfterOpenMs + config.waitForRowsMs + config.scrollRounds * config.scrollDelayMs;
    const response = await boundedTabCall(chrome.tabs.sendMessage(tab.id, {
      type: "scrape-studio-notifications", runtimeConfig: config, collectWitness: options.collectWitness === true,
      freshChannelId: fresh ? expectedChannelId : "", expectedChannelId, temporary: Boolean(options.owner)
    }), timeout);
    if (!response) throw new Error("No receiving end for Studio capture.");
    const { witness, ...diagnostics } = response?.diagnostics || {};
    const events = response?.events || [];
    result.diagnostics = diagnostics;
    result.candidates = events.length;
    const current = await chrome.tabs.get(tab.id);
    const observed = diagnostics.channelId;
    if ((options.owner && !untouched(options.owner, current)) || current.url !== captureUrl ||
        (current.pendingUrl && current.pendingUrl !== current.url) ||
        !expectedChannelId || (observed && observed !== expectedChannelId) ||
        channelIdentityConflict(expectedChannelId, [observed], current.url) ||
        events.some(event => event.channelId !== observed)) {
      result.identityConflict = true;
      throw new Error("The observed Studio channel does not match the requested channel.");
    }
    if (!observed || !response.ok || !Array.isArray(response.events) || diagnostics.url !== current.url) {
      result.identityConflict = /sign-in|channel changed|wrong channel|no verified channel/i.test(response.error || "");
      throw new Error(response?.error || "Studio page changed or capture was incomplete.");
    }
    if (await connectorJobCancelled(options.connectorJob)) return { ...result, ok: false, cancelled: true };
    const { events: verified, rejected } = await prepareSourceEvents(events, current, options.watcherTabs);
    if (rejected) throw new Error("Unverified channel or page-status evidence.");
    result.captureVerified = true;
    // Retain independent evidence even when a retry replaces this tab's parser result.
    if (witness) options.witnessCaptures?.push({
      captureVerified: true, expectedChannelId, diagnostics: { channelId: observed, witness }
    });
    // The backend's scope filter takes labels even for requests addressed by ID.
    const channelScope = options.channelScope
      .filter(channel => !options.localOnly || expectedChannel(channel, options.watcherTabs) === expectedChannelId)
      .map(channel => options.watcherTabs.find(target => watcherId(target) === channel)?.label || channel);
    const payload = await postEvents(verified, current.url, { ...options, channelScope });
    return { ...result, ...payload, previews: verified.slice(0, 3).map(event => ({
      title: event.videoTitle || "", videoId: event.videoId || "", text: event.rawText
    })) };
  } catch (error) {
    result.timedOut = /did not respond in time/.test(error.message);
    result.retryable = !result.captureVerified && /receiving end|could not establish connection/i.test(error.message);
    return { ...result, ok: false, error: error.message, deferred: result.candidates || 0 };
  }
}

function shouldDeepScanFallback(results, options = {}) {
  if (options.runtimeConfig?.deepScanFallbackEnabled !== true) return false;
  if (!options.userInitiated) return false;
  const totals = summarizeScanResults(results);
  if (totals.candidates || totals.received || totals.duplicate || totals.queued) return false;
  return results.some((item) => /^https:\/\/studio\.youtube\.com\//i.test(item.tabUrl || ""));
}

async function saveStudioScanResults(results, options = {}) {
  const witnesses = options.collectWitness ? scanWitnesses(options.witnessCaptures || results, options) : undefined;
  let passiveMonitor;
  if (options.passive) {
    const previous = (await chrome.storage.local.get(["passiveMonitor"])).passiveMonitor;
    passiveMonitor = { checkedAt: Date.now(), ...passiveHealth(previous, options.receipts,
      options.diagnosis.code === "scope" || !options.receipts.length) };
  }
  const { verifiedBellTimes = {} } = await chrome.storage.local.get(["verifiedBellTimes"]);
  for (const receipt of options.receipts) {
    if (receipt.committed && receipt.readVerified && receipt.scope?.testType === "all" &&
        options.status !== "cancelled" && receipt.expectedChannelId === receipt.observedChannelId) {
      verifiedBellTimes[receipt.expectedChannelId] = receipt.checkedAt;
    }
  }
  await chrome.storage.local.set({
    verifiedBellTimes,
    ...(passiveMonitor ? { passiveMonitor } : {}),
    lastStudioScanAt: new Date().toISOString(),
    lastStudioScanResult: {
      scanId: options.scanId, jobId: options.jobId, receipts: options.receipts, status: options.status,
      witnesses,
      openTabsOnly: options.openTabsOnly === true,
      tabs: results.map(summarizeTabScanResult),
      totals: summarizeScanResults(results),
      scope: options.scope || scanScopeSummary(options),
      runtimeConfigVersion: options.runtimeConfig?.version || "",
      diagnosis: options.diagnosis
    }
  });
  if (passiveMonitor) await showPassiveHealth(passiveMonitor).catch(() => {});
  await appendDiagnosticLog({
    category: "extension_scan",
    severity: options.diagnosis.severity,
    message: options.diagnosis.message,
    context: {
      totals: summarizeScanResults(results),
      tabs: results.slice(0, 8).map((tab) => ({
        title: tab.tabTitle || "",
        url: tab.tabUrl || "",
        ok: tab.ok !== false,
        candidates: Number(tab.candidates || 0),
        received: Number(tab.received || 0),
        error: tab.error || "",
        readMethod: tab.diagnostics?.readMethod || "unread",
        menuOpened: Boolean(tab.diagnostics?.menuOpened)
      }))
    }
  });
}

function scanScopeSummary(options = {}) {
  const channels = Array.isArray(options.channelScope)
    ? options.channelScope.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  const testType = ["title", "thumbnail"].includes(String(options.testTypeScope || "").toLowerCase())
    ? String(options.testTypeScope).toLowerCase()
    : "all";
  return { channels, testType };
}

async function collectScrapeTabs(includeYoutube, exactStudioOnly = false) {
  await temporaryReady;
  const studioTabs = (await chrome.tabs.query({ url: "https://studio.youtube.com/*" }))
    .filter(tab => tab.id !== temporaryTab?.tabId && (!exactStudioOnly || studioChannelId(tab.url) ||
      /^https:\/\/studio\.youtube\.com\/video\/[\w-]+\/edit(?:[/?#]|$)/.test(tab.url || "")));
  if (includeYoutube) {
    // YouTube home is only useful if its account controls expose an exact ID.
    const fallback = await getNotificationWatcherTab();
    if (fallback) studioTabs.push(fallback);
  }
  const owned = await readOwnedWatchers();
  const tabs = await Promise.all(studioTabs.map(async tab => {
    const expectedWatcher = owned.find(item => item.tabId === tab.id);
    if (!expectedWatcher && !studioChannelId(tab.url)) return enrichStudioTab(tab);
    return { ...tab, expectedWatcher };
  }));
  return tabs.sort((a, b) => rankStudioTab(a) - rankStudioTab(b));
}

async function enrichStudioTab(tab) {
  if (!tab?.id || tab.discarded || tab.frozen) return tab;
  try {
    await ensureContentScript(tab.id);
    const status = await boundedTabCall(chrome.tabs.sendMessage(tab.id, { type: "studio-tab-status" }));
    const valid = /^UC[\w-]{10,}$/.test(status?.channelId) && (!status.url || status.url === tab.url);
    return { ...tab, studioStatus: valid ? status : {} };
  } catch {
    return { ...tab, studioStatus: {} };
  }
}

function classifyStudioTab(tab) {
  const url = String(tab.url || "");
  if (/\/channel\/UC[A-Za-z0-9_-]{10,}/i.test(url)) return "studio_channel";
  if (/\/video\/[A-Za-z0-9_-]{6,}/i.test(url)) return "studio_video";
  return "studio_other";
}

function rankStudioTab(tab) {
  if (tab.expectedWatcher) return 0;
  if (tab.url?.startsWith("https://www.youtube.com/")) return 40;
  const kind = classifyStudioTab(tab);
  if (kind === "studio_channel") return 10;
  if (kind === "studio_other") return 20;
  return 30;
}

function summarizeTabScanResult(tab) {
  return {
    tabId: tab.tabId,
    expectedChannelId: tab.expectedChannelId, identityConflict: Boolean(tab.identityConflict),
    accepted: Number(tab.accepted || 0), deferred: Number(tab.deferred || 0),
    tabTitle: tab.tabTitle || "",
    tabUrl: tab.tabUrl || "",
    ok: tab.ok !== false,
    error: tab.error || "",
    received: Number(tab.received || 0),
    matched: Number(tab.matched || 0),
    unmatched: Number(tab.unmatched || 0),
    ignored: Number(tab.ignored || 0),
    youtubeResolved: Number(tab.youtubeResolved || 0),
    queued: Number(tab.queued || 0),
    duplicate: Number(tab.duplicate || 0),
    candidates: Number(tab.candidates || 0),
    diagnostics: tab.diagnostics || {},
    previews: Array.isArray(tab.previews) ? tab.previews.slice(0, 5) : []
  };
}

function summarizeScanResults(results) {
  return results.reduce(
    (total, item) => {
      total.tabs += 1;
      if (item.ok === false) total.failed += 1;
      total.received += Number(item.received || 0);
      total.matched += Number(item.matched || 0);
      total.unmatched += Number(item.unmatched || 0);
      total.ignored += Number(item.ignored || 0);
      total.youtubeResolved += Number(item.youtubeResolved || 0);
      total.queued += Number(item.queued || 0);
      total.duplicate += Number(item.duplicate || 0);
      total.candidates += Number(item.candidates || 0);
      return total;
    },
    { tabs: 0, failed: 0, received: 0, matched: 0, unmatched: 0, ignored: 0, youtubeResolved: 0, queued: 0, duplicate: 0, candidates: 0 }
  );
}

async function ensureContentScript(tabId, repair = false) {
  const probe = () => boundedTabCall(chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => ({
        loaded: Boolean(globalThis.__youtubeAbTestsConnectorLoaded),
        version: String(globalThis.__youtubeAbTestsConnectorVersion || "")
      })
    })).then(results => results?.[0]?.result);
  const status = await probe();
  if (!repair && status?.loaded && status.version === EXTENSION_VERSION) return;
  // Never reload the page. A stale script that cannot be replaced safely
  // must not be trusted just because executeScript resolved.
  await boundedTabCall(chrome.scripting.executeScript({
    target: { tabId },
    files: ["content.js"]
  }));
  const installed = await probe();
  if (!installed?.loaded || installed.version !== EXTENSION_VERSION) {
    throw new Error("Studio content script is outdated or unavailable.");
  }
}

async function waitForTabReady(tabId, timeoutMs = 5000) {
  if (!tabId) return;
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    const tab = await boundedTabCall(chrome.tabs.get(tabId)).catch(() => null);
    if (!tab) return;
    if (tab.status === "complete") return tab;
    await delay(250);
  }
}

async function ensureAppBridge(tabId) {
  // Re-execution is intentional: app-bridge.js replaces its own listeners so a
  // Chrome extension reload cannot leave a stale website bridge behind.
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["app-bridge.js"]
  });
  await delay(50);
  return { injected: true, refreshed: true };
}

async function injectAppBridgeIntoAppTabs() {
  const tabs = await chrome.tabs.query({ url: APP_BRIDGE_MATCHES });
  const results = [];
  for (const tab of tabs) {
    if (!tab.id) continue;
    try {
      const result = await ensureAppBridge(tab.id);
      results.push({ tabId: tab.id, url: tab.url || "", ok: true, ...result });
    } catch (error) {
      results.push({ tabId: tab.id, url: tab.url || "", ok: false, error: error.message });
    }
  }
  const payload = {
    ok: true,
    checked: results.length,
    injected: results.filter((item) => item.injected).length,
    failed: results.filter((item) => item.ok === false).length,
    results
  };
  await chrome.storage.local.set({
    lastAppBridgeRepairAt: new Date().toISOString(),
    lastAppBridgeRepairResult: payload
  }).catch(() => {});
  return payload;
}

function isAppBridgeUrl(url) {
  const value = String(url || "");
  return /^https:\/\/video-growth\.vercel\.app(?:\/|$)/i.test(value) ||
    /^http:\/\/127\.0\.0\.1:8770(?:\/|$)/i.test(value);
}

// Persist before sending. Storage edits never wait on the network; the delivery
// lane re-reads the queue and settles only the IDs in its own snapshot.
let queueTail = Promise.resolve();
let deliveryTail = Promise.resolve();
function editQueue(fn) {
  const operation = queueTail.then(async () => {
    const local = await chrome.storage.local.get([PENDING_EVENT_QUEUE_KEY, RECENT_EVENT_KEYS_KEY, DEAD_EVENT_QUEUE_KEY, UNSCOPED_QUEUE_KEY]);
    const pending = local[PENDING_EVENT_QUEUE_KEY] || [];
    const recent = local[RECENT_EVENT_KEYS_KEY] || {};
    const dead = local[DEAD_EVENT_QUEUE_KEY] || [];
    const unscoped = [];
    const now = Date.now();
    for (const key of Object.keys(recent)) {
      if (now - recent[key] >= RECENT_EVENT_TTL_MS) delete recent[key];
    }
    const queue = [];
    for (const entry of [...(local[UNSCOPED_QUEUE_KEY] || []), ...pending]) {
      const item = entry.event ? entry : { event: entry };
      item.id ||= crypto.randomUUID();
      item.key ||= stableEventKey(item.event);
      const queuedAt = Date.parse(item.queuedAt);
      item.expiresAt ||= new Date((Number.isFinite(queuedAt) ? queuedAt : now) + OUTBOX_TTL_MS).toISOString();
      if (Date.parse(item.expiresAt) <= now) {
        dead.push({ ...item, deadAt: new Date(now).toISOString(), deadReason: "retry_expired" });
        continue;
      }
      // v1 lost the requested scope on enqueue. Preserve the original signal
      // apart from the retry queue instead of replaying it under a wider scope.
      if (!Array.isArray(item.scope?.channels) || !["all", "title", "thumbnail"].includes(item.scope.testType)) {
        unscoped.push(item);
        continue;
      }
      if (item.event.source === "studio_page_status" && !item.event.structuredStatus) {
        dead.push({ ...item, deadAt: new Date(now).toISOString(), deadReason: "unverified_legacy_page" });
      } else if (!recent[item.key]) queue.push(item);
    }
    const result = fn(queue, recent, dead);
    await chrome.storage.local.set({
      [PENDING_EVENT_QUEUE_KEY]: queue,
      [RECENT_EVENT_KEYS_KEY]: Object.fromEntries(Object.entries(recent).slice(-500)),
      [UNSCOPED_QUEUE_KEY]: unscoped.filter(item => !recent[item.key]),
      [DEAD_EVENT_QUEUE_KEY]: dead.slice(-MAX_DEAD_EVENTS)
    });
    return result;
  });
  queueTail = operation.catch(() => {});
  return operation;
}

function deliveryLane(fn) {
  const result = deliveryTail.then(fn);
  deliveryTail = result.catch(() => {});
  return result;
}

async function postEvents(events, tabUrl, options = {}) {
  if (!events.length) return { ok: true, received: 0 };
  const settings = await getSettings();
  requireConfigured(settings);
  const scope = scanScopeSummary(options);
  const submitted = await editQueue((queue, recent, dead) => {
    const submitted = [];
    const seen = new Set();
    for (const event of events) {
      const key = stableEventKey(event);
      if (seen.has(key)) {
        submitted.push({ key, duplicate: true });
        continue;
      }
      seen.add(key);
      if (recent[key]) {
        submitted.push({ key, duplicate: true });
        continue;
      }
      let item = queue.find(row => row.key === key && JSON.stringify(scope) === JSON.stringify(row.scope));
      if (!item) {
        item = { id: crypto.randomUUID(), key, scope, event, tabUrl, attempts: 0,
          queuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + OUTBOX_TTL_MS).toISOString() };
        if (queue.length >= (options.localOnly ? MAX_OFFLINE_PENDING_EVENTS : MAX_PENDING_EVENTS)) {
          dead.push({ ...item, deadAt: item.queuedAt, deadReason: "outbox_capacity_exceeded" });
          submitted.push({ key, overflow: true });
          continue;
        }
        queue.push(item);
      }
      submitted.push({ key, id: item.id });
    }
    return submitted;
  });
  const result = options.localOnly ? {
    ok: false, received: 0, matched: 0, unmatched: 0, ignored: 0,
    duplicate: submitted.filter(item => item.duplicate).length,
    deferred: submitted.filter(item => !item.duplicate).length,
    queued: submitted.filter(item => item.id).length,
    error: submitted.some(item => item.overflow)
      ? "Offline buffer is full. Some signals moved to failed deliveries."
      : "Database quota reached. Signals were saved locally for retry."
  } : await deliveryLane(() => deliverPending(settings, submitted));
  await chrome.storage.local.set({
    lastEventPostAt: new Date().toISOString(), lastEventPostResult: result, lastEventPostOk: result.ok && !result.deferred
  });
  return result;
}

async function sendEventsBatch(settings, events, tabUrl, options = {}) {
  const response = await fetchWithTimeout(`${cleanAppUrl(settings.appUrl)}/api/connector/events`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${settings.connectorToken}`
    },
    body: JSON.stringify({
      connectorId: settings.connectorId,
      actorName: settings.actorName,
      version: EXTENSION_VERSION,
      source: "studio_bell",
      location: tabUrl,
      channelScope: Array.isArray(options.channelScope) ? options.channelScope : [],
      testTypeScope: options.testTypeScope || "all",
      events
    })
  }, 20_000);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload?.error || `Connector event post failed: ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return { response, payload };
}

function flushPendingEvents(settings = null) {
  return deliveryLane(async () => {
    const resolved = settings || await getSettings();
    requireConfigured(resolved);
    const delivery = await deliverPending(resolved);
    // Heartbeats and alarms share this lane. A heartbeat may drain the outbox
    // just before a poll or worker shutdown. Never redate a read without rescanning.
    if (delivery.settledChannels.length) {
      const { lastStudioScanResult: last } = await chrome.storage.local.get(["lastStudioScanResult"]);
      if (last?.scanId && last.status === "partial" && last.receipts?.some(item =>
        item.deferred && delivery.settledChannels.includes(item.expectedChannelId))) {
        await chrome.storage.local.set({ refreshReceiptScanId: last.scanId });
      }
    }
    return delivery;
  });
}

function eventDisposition(result) {
  if (result?.processingStatus === "ignored") return "ignored";
  if (typeof result?.eventId === "string" && result.eventId.trim() &&
      ["matched", "unmatched", "duplicate"].includes(result.processingStatus)) return result.processingStatus;
  return "deferred";
}

async function deliverPending(settings, submitted = null) {
  const settledChannels = new Set();
  const counts = { matched: 0, unmatched: 0, ignored: 0, duplicate: 0, deferred: 0, youtubeResolved: 0 };
  const failures = [];
  const items = await editQueue((queue, recent) => {
    if (!submitted) return queue.filter(item => shouldRetryOutboxItem(item));
    const ready = [];
    for (const entry of submitted) {
      const item = queue.find(row => row.id === entry.id);
      if (entry.duplicate || recent[entry.key]) counts.duplicate++;
      else if (item && shouldRetryOutboxItem(item)) ready.push(item);
      else {
        counts.deferred++;
        if (entry.overflow) failures.push("Outbox full; signal moved to failed deliveries.");
      }
    }
    return ready;
  });
  const batches = new Map();
  for (const item of items) {
    const group = item.single ? item.id : JSON.stringify(item.scope);
    if (!batches.has(group)) batches.set(group, []);
    batches.get(group).push(item);
  }
  // Bound each retry request independently of the total durable queue.
  const chunks = [];
  for (const group of batches.values()) {
    for (let index = 0; index < group.length; index += 25) chunks.push(group.slice(index, index + 25));
  }
  for (const batch of chunks) {
    const scope = batch[0].scope;
    const active = await editQueue((queue, recent) => batch.filter(item => {
      if (recent[item.key]) { counts.duplicate++; return false; }
      if (queue.some(row => row.id === item.id)) return true;
      counts.deferred++;
      return false;
    }));
    if (!active.length) continue;
    let results = [];
    let error = "";
    let isolate = false;
    try {
      const { payload } = await sendEventsBatch(settings, active.map(item => item.event), active[0].tabUrl || "pending-retry", {
        channelScope: scope.channels, testTypeScope: scope.testType
      });
      if (payload?.ok === true && Array.isArray(payload.results) &&
          (payload.rawReceived === undefined || payload.rawReceived === active.length)) results = payload.results;
    } catch (cause) {
      error = cause.message;
      // A rejected payload must not keep healthy siblings trapped in its batch.
      isolate = [400, 413, 422].includes(cause.status);
    }
    // The endpoint may expand or collapse rows. Never align a shorter list by index.
    const ambiguous = results.length !== active.length;
    await editQueue((queue, recent) => {
      for (const [index, item] of active.entries()) {
        const result = ambiguous ? null : results[index];
        const status = eventDisposition(result);
        const position = queue.findIndex(row => row.id === item.id);
        counts[status]++;
        if (position < 0) continue;
        if (status === "deferred") {
          const attempts = Number(item.attempts || 0) + 1;
          Object.assign(queue[position], {
            attempts, lastTriedAt: new Date().toISOString(), nextAttemptAt: nextRetryAt(attempts),
            single: item.single || isolate || !error, reason: error || "Missing individual acknowledgement."
          });
          continue;
        }
        queue.splice(position, 1);
        if (status !== "ignored") recent[item.key] = Date.now();
        settledChannels.add(item.event.channelId);
        if (result.youtubeResolved) counts.youtubeResolved++;
      }
    });
    if (error) failures.push(error);
  }
  const accepted = counts.matched + counts.unmatched;
  const remaining = (await chrome.storage.local.get([PENDING_EVENT_QUEUE_KEY]))[PENDING_EVENT_QUEUE_KEY]?.length || 0;
  return { ...counts, accepted, received: accepted, flushed: accepted + counts.duplicate,
    settledChannels: [...settledChannels], remaining, queued: counts.deferred,
    ok: !counts.deferred, error: failures[0] || (counts.deferred ? "Awaiting delivery acknowledgement." : "") };
}

async function openWatcherTabs(requestedTargets = [], options = {}) {
  const settings = await getSettings();
  requireConfigured(settings);
  const config = await fetchConnectorConfig(settings);
  const selected = options.channelScope?.length
    ? new Set(options.channelScope.map(channel => expectedChannel(channel, config.watcherTabs)).filter(Boolean))
    : null;
  const requestedIds = new Set(requestedTargets.map(watcherId).filter(Boolean));
  const watcherTabs = (config.watcherTabs || []).filter(target =>
    (!requestedTargets.length || requestedIds.has(watcherId(target))) && (!selected || selected.has(watcherId(target))));
  const unconfigured = watcherTabs.filter((target) => !target?.url);
  const targets = watcherTabs.filter(target => studioChannelId(target?.url) && watcherId(target) === studioChannelId(target.url));
  if (!targets.length) {
    const heartbeat = await sendHeartbeat().catch((error) => ({ ok: false, error: error.message }));
    return {
      ok: false,
      error: watcherTabs.length
        ? "Watcher channels are saved, but none has a Studio URL or UC channel ID yet. Add one on the website Extension page."
        : "No watcher channels are configured. Add one on the website Extension page.",
      opened: [],
      alreadyOpen: 0,
      totalTargets: 0,
      unconfigured: unconfigured.length,
      heartbeat,
      scan: null
    };
  }
  const alreadyOpen = new Set(studioInventory(await collectScrapeTabs(false)).openIds);
  const targetsToOpen = options.onlyMissing
    ? targets.filter(target => !alreadyOpen.has(watcherId(target)))
    : targets;
  const opened = [];
  for (const target of targetsToOpen) {
    if (!target.url) continue;
    const tab = await chrome.tabs.create({ url: target.url, active: false });
    const watcher = watcherRecord(tab, target);
    opened.push(watcher);
    await saveOwnedWatcher(watcher);
  }
  if (opened.length) await delay(1500);
  const heartbeat = await sendHeartbeat().catch((error) => ({ ok: false, error: error.message }));
  let scan = null;
  if (options.runScan !== false) {
    if (opened.length) await delay(1500);
    scan = await requestStudioScrapeGuarded({
      scanId: options.scanId, remoteConfig: config, openTabsOnly: options.openTabsOnly,
      channelScope: options.channelScope?.length ? options.channelScope :
        await primaryChannel() ? [] : targets.map(item => item.label).filter(Boolean),
      testTypeScope: options.testTypeScope
    }).catch((error) => ({ ok: false, error: error.message }));
  }
  await chrome.storage.local.set({
    lastWatcherOpenAt: new Date().toISOString(),
    lastWatcherOpenCount: opened.length
  });
  return {
    ok: scan?.ok !== false,
    opened,
    alreadyOpen: targets.length - targetsToOpen.length,
    totalTargets: targets.length,
    unconfigured: unconfigured.length,
    heartbeat,
    scan
  };
}

function watcherRecord(tab, target) {
  return {
    tabId: tab.id,
    label: target.label || target.url,
    url: target.url,
    channelId: String(target.url || "").match(/(UC[A-Za-z0-9_-]{10,})/)?.[1] || "",
    owned: true,
    createdAt: new Date().toISOString()
  };
}

async function readOwnedWatchers() {
  const local = await chrome.storage.local.get([OWNED_WATCHERS_KEY]).catch(() => ({}));
  const stored = Array.isArray(local[OWNED_WATCHERS_KEY]) ? local[OWNED_WATCHERS_KEY] : [];
  const valid = [];
  for (const watcher of stored) {
    const tab = await chrome.tabs.get(watcher.tabId).catch(() => null);
    if (!tab?.id || studioChannelId(tab.url) !== watcher.channelId) continue;
    valid.push({ ...watcher, currentUrl: tab.url || "" });
  }
  if (valid.length !== stored.length) await chrome.storage.local.set({ [OWNED_WATCHERS_KEY]: valid });
  return valid;
}

async function saveOwnedWatcher(watcher) {
  const current = await readOwnedWatchers();
  const next = current.filter((item) => item.tabId !== watcher.tabId && !watcherMatchesTarget(item, watcher));
  next.push(watcher);
  await chrome.storage.local.set({ [OWNED_WATCHERS_KEY]: next });
}

async function ownedWatcherForTab(tabId) {
  return (await readOwnedWatchers()).find((item) => item.tabId === tabId) || null;
}

function watcherMatchesTarget(watcher, target) {
  const watcherId = watcher.channelId || String(watcher.url || "").match(/(UC[A-Za-z0-9_-]{10,})/)?.[1] || "";
  const targetId = String(target.url || "").match(/(UC[A-Za-z0-9_-]{10,})/)?.[1] || "";
  if (watcherId && targetId) return watcherId === targetId;
  return Boolean(watcher.url && target.url && String(watcher.url).replace(/\/+$/, "") === String(target.url).replace(/\/+$/, ""));
}

function isWatcherTargetOpen(target, openStudioUrls) {
  const url = String(target?.url || "").replace(/\/+$/, "");
  const channelId = url.match(/(UC[A-Za-z0-9_-]{10,})/)?.[1] || "";
  if (channelId) return openStudioUrls.some((item) => String(item).includes(channelId));
  return url ? openStudioUrls.some((item) => String(item).replace(/\/+$/, "").startsWith(url)) : false;
}

async function openNotificationPage({ active = true } = {}) {
  const existing = await getNotificationWatcherTab();
  if (existing?.id && !isUnavailableNotificationUrl(existing.url)) {
    const tab = active ? await chrome.tabs.update(existing.id, { active }) : existing;
    await chrome.storage.local.set({ notificationWatcherTabId: existing.id });
    return { ok: true, reused: true, tabId: existing.id, url: tab.url || existing.url || NOTIFICATION_WATCHER_URL };
  }

  const youtubeTabs = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
  const reusable = youtubeTabs.find((tab) => !isUnavailableNotificationUrl(tab.url));
  if (reusable?.id) {
    if (active) await chrome.tabs.update(reusable.id, { active });
    await chrome.storage.local.set({ notificationWatcherTabId: reusable.id });
    return { ok: true, reused: true, tabId: reusable.id, url: reusable.url || NOTIFICATION_WATCHER_URL };
  }

  const created = await chrome.tabs.create({ url: NOTIFICATION_WATCHER_URL, active });
  await chrome.storage.local.set({ notificationWatcherTabId: created.id });
  return { ok: true, reused: false, tabId: created.id, url: created.url || NOTIFICATION_WATCHER_URL };
}

async function getNotificationWatcherTab() {
  const local = await chrome.storage.local.get(["notificationWatcherTabId"]).catch(() => ({}));
  const tabId = Number(local.notificationWatcherTabId || 0);
  if (tabId) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab?.id && /^https:\/\/www\.youtube\.com\//i.test(tab.url || "")) return tab;
  }
  return null;
}

function isUnavailableNotificationUrl(url) {
  return /^https:\/\/www\.youtube\.com\/notifications(?:[/?#]|$)/i.test(String(url || ""));
}

async function reportMissedNotification() {
  await appendDiagnosticLog({
    category: "user_reported_miss",
    severity: "warning",
    message: "User reported a visible A/B finish notification that was not captured",
    context: { reportedAt: new Date().toISOString() }
  });
  const scan = await requestStudioScrapeGuarded({ userInitiated: true, avoidTabSwitch: true })
    .catch((error) => ({ ok: false, error: error.message }));
  const heartbeat = await sendHeartbeat({ userReportedMiss: true, lastStudioScan: await buildLastStudioScanPayload() })
    .catch((error) => ({ ok: false, error: error.message }));
  return { ok: scan.ok !== false, scan, heartbeat };
}

// The idle poll runs every minute, so it reuses the settings saved by any call in the last half hour.
async function recentConnectorConfig(settings) {
  const { lastConnectorConfig: config, lastConnectorConfigAt, lastConnectorConfigOwner: owner } =
    await chrome.storage.local.get(["lastConnectorConfig", "lastConnectorConfigAt", "lastConnectorConfigOwner"]);
  const age = Date.now() - Date.parse(lastConnectorConfigAt);
  return age >= 0 && age < CONFIG_REUSE_MS && Array.isArray(config?.watcherTabs) &&
    owner?.appUrl === cleanAppUrl(settings.appUrl) && owner.connectorId === settings.connectorId
    ? config : fetchConnectorConfig(settings);
}

async function fetchConnectorConfig(settings, { tests = false } = {}) {
  const response = await fetchWithTimeout(`${cleanAppUrl(settings.appUrl)}/api/connector/config${tests === true ? "" : tests ? "?tests=" + tests : "?tests=0"}`, {
    headers: {
      "Authorization": `Bearer ${settings.connectorToken}`
    }
  }, 15_000).catch(error => {
    throw Object.assign(error, { transport: true });
  });
  const payload = await response.json().catch(() => ({}));
  if (response.status === 503 && payload.type === QUOTA_CODE) await rememberQuota(settings);
  if (response.status === 401 || response.status === 403) await chrome.storage.local.set({ lastConnectorQuota: null });
  if (!response.ok || payload.ok === false || !Array.isArray(payload.watcherTabs)) {
    throw Object.assign(new Error(payload.error || "Connector config failed: " + response.status),
      { status: response.status, code: payload.type });
  }
  await chrome.storage.local.set({
    lastConnectorConfigAt: new Date().toISOString(),
    lastConnectorConfigOwner: { appUrl: cleanAppUrl(settings.appUrl), connectorId: settings.connectorId },
    lastConnectorConfig: payload, lastConnectorQuota: null
  });
  await syncOwnedWatchersWithConfig(payload).catch(() => {});
  await ensureScanAlarms(payload);
  return payload;
}

async function rememberQuota(settings, at = Date.now()) {
  await chrome.storage.local.set({ lastConnectorQuota: {
    appUrl: cleanAppUrl(settings.appUrl), connectorId: settings.connectorId, at
  } });
}

async function syncOwnedWatchersWithConfig(config = {}) {
  if (!config.configRevision || !Array.isArray(config.watcherTabs)) return;
  const local = await chrome.storage.local.get([OWNED_WATCHERS_KEY]).catch(() => ({}));
  const stored = Array.isArray(local[OWNED_WATCHERS_KEY]) ? local[OWNED_WATCHERS_KEY] : [];
  const targets = Array.isArray(config.watcherTabs) ? config.watcherTabs.filter((item) => item?.url) : [];
  const keep = [];
  for (const watcher of stored) {
    if (targets.some((target) => watcherMatchesTarget(watcher, target))) {
      keep.push(watcher);
      continue;
    }
    // Forget obsolete ownership; a persisted tab ID is not authority to close it.
  }
  if (keep.length !== stored.length) {
    await chrome.storage.local.set({
      [OWNED_WATCHERS_KEY]: keep,
      watcherConfigRevision: config.configRevision || ""
    });
  }
}

async function deepScanActiveVideos(options = {}) {
  const settings = await getSettings();
  requireConfigured(settings);
  const config = await fetchConnectorConfig(settings, { tests: options.due ? "due" : true });
  const activeTests = Array.isArray(config.activeTests) ? config.activeTests : [];
  const limit = Math.max(1, Math.min(DEEP_SCAN_LIMIT, Number(options.limit || DEEP_SCAN_LIMIT)));
  const watcherTabs = config.watcherTabs || [];
  const channelScope = options.channelScope?.length ? options.channelScope : config.channels?.length ? config.channels : watcherTabs.map(item => item.label);
  const allowed = new Set(channelScope.map(channel => expectedChannel(channel, watcherTabs)).filter(Boolean));
  const targets = uniqueStudioTargets(activeTests.filter(run =>
    (!options.testTypeScope || options.testTypeScope === "all" || run.testType === options.testTypeScope) &&
    allowed.has(expectedChannel(run.channel, watcherTabs)) &&
    (!run.youtubeChannelId || run.youtubeChannelId === expectedChannel(run.channel, watcherTabs)) &&
    /^[\w-]{11}$/.test(run.videoId)
  )).slice(0, limit);
  let opened = 0;
  const results = [];

  for (const target of targets) {
    if (await connectorJobCancelled(options.connectorJob)) break;
    const channelId = expectedChannel(target.channel, watcherTabs);
    const channel = watcherTabs.find(item => watcherId(item) === channelId)?.label || target.channel;
    const item = { videoId: target.videoId, channel, title: target.videoTitle, expectedChannelId: channelId };
    try {
      const event = await readTargetVideo({ ...target, channelId, testType: options.testTypeScope },
        async () => !await connectorJobCancelled(options.connectorJob), () => { opened++; });
      if (!event || await connectorJobCancelled(options.connectorJob)) {
        results.push({ ...item, ok: false, cancelled: true });
        break;
      }
      const delivery = await postEvents([{ ...event, channel, channelIdentitySource: "observed_studio",
        channelIdentityConfidence: "exact" }], event.url, { ...options, channelScope: [channel] });
      results.push({ ...item, ...delivery, candidates: 1, diagnostics: { channelId, readMethod: "structured_status" } });
    } catch (error) {
      results.push({ ...item, ok: false, error: error.message });
    }
  }

  const received = results.reduce((sum, item) => sum + Number(item.received || item.inserted || 0), 0);
  await chrome.storage.local.set({
    lastDeepScanAt: new Date().toISOString(),
    lastDeepScanCount: targets.length,
    lastDeepScanResult: { opened, scanned: results.length, received }
  });

  return {
    ok: results.length > 0 && results.every(result => result.ok),
    limit,
    reason: options.reason || "",
    candidates: activeTests.length,
    opened,
    scanned: results.length,
    received,
    results
  };
}

async function sendHeartbeat(extraPayload = {}) {
  const settings = await getSettings();
  requireConfigured(settings);
  const remoteConfig = extraPayload.lastStudioScan ? (await chrome.storage.local.get(["lastConnectorConfig"])).lastConnectorConfig :
    await fetchConnectorConfig(settings).catch(() => null);
  const reportedChannels = Array.isArray(remoteConfig?.channels) && remoteConfig.channels.length
    ? remoteConfig.channels
    : splitChannels(settings.channels);
  if (remoteConfig?.channels?.length) {
    await chrome.storage.sync.set({ channels: remoteConfig.channels.join(", ") }).catch(() => {});
  }
  const pendingFlush = await flushPendingEvents(settings).catch((error) => ({ ok: false, error: error.message }));
  const appBridge = await injectAppBridgeIntoAppTabs().catch(async (error) => {
    const payload = {
      ok: false,
      checked: 0,
      injected: 0,
      failed: 1,
      error: error.message,
      results: []
    };
    await chrome.storage.local.set({
      lastAppBridgeRepairAt: new Date().toISOString(),
      lastAppBridgeRepairResult: payload
    }).catch(() => {});
    await appendDiagnosticLog({
      category: "app_bridge",
      severity: "warning",
      message: "Dashboard bridge repair failed",
      context: { error: error.message }
    });
    return payload;
  });
  const studioTabs = (await chrome.tabs.query({ url: "https://studio.youtube.com/*" }))
    .filter(tab => tab.id !== temporaryTab?.tabId);
  const youtubeTabs = await chrome.tabs.query({ url: "https://www.youtube.com/*" });
  const notificationWatcherTab = await getNotificationWatcherTab();
  const studioTabDetails = await collectStudioTabDetails(studioTabs);
  const pendingState = await pendingQueueState();
  const ownedWatchers = await readOwnedWatchers();
  const selfTest = buildQuietSelfTest({
    settings,
    studioTabs,
    youtubeTabs,
    notificationWatcherTab,
    appBridge,
    pendingState,
    pendingFlush
  });
  const lastStudioScan = extraPayload.lastStudioScan === undefined
    ? await buildLastStudioScanPayload()
    : extraPayload.lastStudioScan;
  const heartbeatPayload = {
    location: "chrome-extension",
    openStudioTabs: studioTabs.length,
    openYoutubeTabs: youtubeTabs.length,
    studioTabUrls: studioTabs.map((tab) => tab.url || "").filter(Boolean).slice(0, 10),
    notificationWatcherOpen: Boolean(notificationWatcherTab),
    notificationWatcherUrl: notificationWatcherTab?.url || "",
    studioTabs: studioTabDetails.slice(0, 10),
    appBridge,
    pendingQueue: pendingState,
    pendingFlush,
    selfTest,
    userAgent: navigator.userAgent,
    capabilities: EXTENSION_CAPABILITIES,
    ownedWatchers: ownedWatchers.map((item) => ({
      tabId: item.tabId,
      label: item.label,
      channelId: item.channelId,
      url: item.url
    })),
    runtimeConfigVersion: (await cachedRuntimeConfig())?.version || "",
    observedAt: new Date().toISOString(),
    diagnosticLog: await readDiagnosticLog(),
    ...extraPayload,
    lastStudioScan
  };
  const response = await fetchWithTimeout(`${cleanAppUrl(settings.appUrl)}/api/connector/heartbeat`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${settings.connectorToken}`
    },
    body: JSON.stringify({
      connectorId: settings.connectorId,
      actorName: settings.actorName,
      version: EXTENSION_VERSION,
      channels: reportedChannels,
      status: "online",
      capabilities: EXTENSION_CAPABILITIES,
      ...heartbeatPayload
    })
  }, 20_000);
  const responsePayload = await response.json().catch(() => ({}));
  if (response.status === 503 && responsePayload.type === QUOTA_CODE) await rememberQuota(settings);
  if (response.status === 401 || response.status === 403) await chrome.storage.local.set({ lastConnectorQuota: null });
  if (response.ok && responsePayload.connectorId && responsePayload.connectorId !== settings.connectorId) {
    await chrome.storage.sync.set({ connectorId: responsePayload.connectorId }).catch(() => {});
  }
  await chrome.storage.local.set({
    ...(response.ok && lastStudioScan?.scanId && responsePayload.verificationReceipt?.scanId === lastStudioScan.scanId
      ? { verificationReceipt: { scanId:lastStudioScan.scanId, endsAt:responsePayload.verificationReceipt.endsAt, appUrl:settings.appUrl } }
      : {}),
    lastHeartbeatAt: new Date().toISOString(),
    lastHeartbeatOk: response.ok,
    lastHeartbeatResult: responsePayload
  });
  if (!response.ok) {
    await appendDiagnosticLog({
      category: "heartbeat",
      severity: "error",
      message: responsePayload.error || `Heartbeat failed: ${response.status}`,
      context: { status: response.status }
    });
    throw new Error(responsePayload.error || `Heartbeat failed: ${response.status}`);
  }
  return responsePayload;
}

async function pendingQueueState() {
  const local = await chrome.storage.local.get([PENDING_EVENT_QUEUE_KEY, DEAD_EVENT_QUEUE_KEY, UNSCOPED_QUEUE_KEY]);
  const queue = Array.isArray(local[PENDING_EVENT_QUEUE_KEY]) ? local[PENDING_EVENT_QUEUE_KEY] : [];
  const dead = Array.isArray(local[DEAD_EVENT_QUEUE_KEY]) ? local[DEAD_EVENT_QUEUE_KEY] : [];
  return {
    count: queue.length,
    deadCount: dead.length,
    unscopedCount: local[UNSCOPED_QUEUE_KEY]?.length || 0,
    oldestQueuedAt: queue[0]?.queuedAt || "",
    newestQueuedAt: queue[queue.length - 1]?.queuedAt || "",
    maxAttempts: queue.reduce((max, item) => Math.max(max, Number(item.attempts || 0)), 0)
  };
}

function buildQuietSelfTest({ settings, studioTabs, youtubeTabs, notificationWatcherTab, appBridge, pendingState, pendingFlush }) {
  const issues = [];
  if (!settings.appUrl) issues.push("missing_app_url");
  if (!settings.connectorToken) issues.push("missing_connector_token");
  if (!studioTabs.length) issues.push("no_studio_tabs");
  if (appBridge?.ok === false || Number(appBridge?.failed || 0) > 0) issues.push("dashboard_bridge_failed");
  if (Number(pendingState?.count || 0) > 0) issues.push("pending_events");
  if (pendingState?.unscopedCount) issues.push("unscoped_legacy_events");
  if (Number(pendingState?.deadCount || 0) > 0) issues.push("failed_deliveries");
  if (pendingFlush?.ok === false) issues.push("pending_retry_failed");
  return {
    ok: issues.length === 0,
    issues,
    checkedAt: new Date().toISOString()
  };
}

async function collectStudioTabDetails(studioTabs) {
  return Promise.all(studioTabs.slice(0, 10).map(async tab => {
    const base = {
      tabId: tab.id,
      tabTitle: tab.title || "",
      tabUrl: tab.url || "",
      channel: "",
      channelId: "",
      notificationButtonFound: false,
      visibleNotificationContainers: 0,
      bodySnippetCount: 0,
      rawWindowCount: 0,
      finishHintCount: 0,
      ok: true,
      error: ""
    };
    try {
      if (tab.discarded || tab.frozen) throw new Error("Studio tab is sleeping.");
      await ensureContentScript(tab.id);
      const status = await boundedTabCall(chrome.tabs.sendMessage(tab.id, { type: "studio-tab-status" }));
      return {
        ...base,
      channel: status?.channel || "",
      channelId: status?.channelId || "",
      notificationButtonFound: Boolean(status?.notificationButtonFound),
      pageIdentity: status?.pageIdentity || null,
      visibleNotificationContainers: Number(status?.visibleNotificationContainers || 0),
        bodySnippetCount: Number(status?.bodySnippetCount || 0),
        rawWindowCount: Number(status?.rawWindowCount || 0),
        finishHintCount: Number(status?.finishHintCount || 0)
      };
    } catch (error) {
      return { ...base, ok: false, error: error.message };
    }
  }));
}

async function buildLastStudioScanPayload() {
  const local = await chrome.storage.local.get(["lastStudioScanAt", "lastStudioScanResult", "verificationReceipt"]);
  if (!local.lastStudioScanAt) return null;
  const result = local.lastStudioScanResult || {};
  return {
    checkedAt: local.lastStudioScanAt,
    witnesses: result.scope?.testType === "all" && result.scanId !== local.verificationReceipt?.scanId
      ? result.witnesses : undefined,
    scanId: result.scanId || "", jobId: result.jobId || "", receipts: result.receipts || [], status: result.status || "partial",
    totals: result.totals || {},
      tabs: Array.isArray(result.tabs)
        ? result.tabs.slice(0, 8).map((tab) => ({
          tabTitle: tab.tabTitle || "",
          tabUrl: tab.tabUrl || "",
          ok: tab.ok !== false,
          error: tab.error || "",
          received: Number(tab.received || 0),
          matched: Number(tab.matched || 0),
          unmatched: Number(tab.unmatched || 0),
          ignored: Number(tab.ignored || 0),
          candidates: Number(tab.candidates || 0),
          queued: Number(tab.queued || 0),
          duplicate: Number(tab.duplicate || 0),
          menuOpened: Boolean(tab.diagnostics?.menuOpened),
          channel: tab.diagnostics?.channel || "",
          channelId: tab.diagnostics?.channelId || "",
          observedChannelId: tab.diagnostics?.channelId || "",
          expectedChannelId: tab.expectedChannelId || "",
          rawWindowCount: Number(tab.diagnostics?.rawWindowCount || 0),
          finishHintCount: Number(tab.diagnostics?.finishHintCount || 0),
          accessibleNotificationCount: Number(tab.diagnostics?.accessibleNotificationCount || 0),
          debugSample: tab.diagnostics?.debugSample || "",
          notificationOpenResult: tab.diagnostics?.notificationOpenResult || null,
          pageIdentity: null,
          readMethod: tab.diagnostics?.readMethod || "unread",
          identityConflict: Boolean(tab.identityConflict),
          previews: Array.isArray(tab.previews) ? tab.previews.slice(0, 3) : []
        }))
      : [],
    scope: result.scope || null,
    runtimeConfigVersion: result.runtimeConfigVersion || "",
    diagnosis: sanitizeDiagnosis(result.diagnosis)
  };
}

async function runtimeConfigForScan() {
  const settings = await getSettings().catch(() => null);
  if (!settings?.appUrl || !settings?.connectorToken) {
    return normalizeRuntimeConfig((await cachedRuntimeConfig()) || DEFAULT_RUNTIME_CONFIG);
  }
  try {
    const payload = await fetchRuntimeConfig(settings);
    const runtimeConfig = normalizeRuntimeConfig(payload.runtimeConfig || {});
    await chrome.storage.local.set({
      [RUNTIME_CONFIG_STORAGE_KEY]: runtimeConfig,
      lastRuntimeConfigAt: new Date().toISOString(),
      lastRuntimeConfigOk: true,
      lastRuntimeConfigError: ""
    });
    return runtimeConfig;
  } catch (error) {
    await chrome.storage.local.set({
      lastRuntimeConfigAt: new Date().toISOString(),
      lastRuntimeConfigOk: false,
      lastRuntimeConfigError: error.message || "Runtime config fetch failed"
    }).catch(() => {});
    return normalizeRuntimeConfig((await cachedRuntimeConfig()) || DEFAULT_RUNTIME_CONFIG);
  }
}

async function fetchRuntimeConfig(settings) {
  const response = await fetchWithTimeout(`${cleanAppUrl(settings.appUrl)}/api/connector/runtime-config`, {
    headers: {
      "Authorization": `Bearer ${settings.connectorToken}`
    }
  }, 15_000);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Runtime config failed: ${response.status}`);
  return payload;
}

async function cachedRuntimeConfig() {
  const local = await chrome.storage.local.get([RUNTIME_CONFIG_STORAGE_KEY]).catch(() => ({}));
  return local[RUNTIME_CONFIG_STORAGE_KEY] || null;
}

function normalizeRuntimeConfig(value = {}) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    ...DEFAULT_RUNTIME_CONFIG,
    ...input,
    passiveScanMinutes: clampRuntimeNumber(input.passiveScanMinutes, 15, 240, DEFAULT_RUNTIME_CONFIG.passiveScanMinutes),
    commandPollMinutes: clampRuntimeNumber(input.commandPollMinutes, 1, 15, DEFAULT_RUNTIME_CONFIG.commandPollMinutes),
    startupCatchupMinutes: clampRuntimeNumber(input.startupCatchupMinutes, 5, 120, DEFAULT_RUNTIME_CONFIG.startupCatchupMinutes),
    waitAfterOpenMs: clampRuntimeNumber(input.waitAfterOpenMs, 300, 6000, DEFAULT_RUNTIME_CONFIG.waitAfterOpenMs),
    waitForRowsMs: clampRuntimeNumber(input.waitForRowsMs, 1000, 12000, DEFAULT_RUNTIME_CONFIG.waitForRowsMs),
    scrollRounds: clampRuntimeNumber(input.scrollRounds, 0, 8, DEFAULT_RUNTIME_CONFIG.scrollRounds),
    scrollDelayMs: clampRuntimeNumber(input.scrollDelayMs, 150, 3000, DEFAULT_RUNTIME_CONFIG.scrollDelayMs),
    minTextLength: clampRuntimeNumber(input.minTextLength, 8, 120, DEFAULT_RUNTIME_CONFIG.minTextLength),
    maxTextLength: clampRuntimeNumber(input.maxTextLength, 140, 2000, DEFAULT_RUNTIME_CONFIG.maxTextLength),
    maxEvents: clampRuntimeNumber(input.maxEvents, 5, 120, DEFAULT_RUNTIME_CONFIG.maxEvents),
    scanOrder: input.scanOrder === "studio_first" ? "studio_first" : "youtube_first",
    openYoutubeFallback: input.openYoutubeFallback === true,
    deepScanFallbackEnabled: input.deepScanFallbackEnabled === true,
    includeSeenOnManualScan: input.includeSeenOnManualScan !== false,
    accessibleLabelsEnabled: input.accessibleLabelsEnabled !== false,
    notificationSelectors: mergeRuntimeSelectors(input.notificationSelectors, 48),
    notificationButtonSelectors: mergeRuntimeSelectors(input.notificationButtonSelectors, 48),
    notificationSurfaceSelectors: mergeRuntimeSelectors(input.notificationSurfaceSelectors, 32),
    finishPhrases: mergeRuntimePhrases(DEFAULT_RUNTIME_CONFIG.finishPhrases, input.finishPhrases, 80),
    ignorePhrases: mergeRuntimePhrases(DEFAULT_RUNTIME_CONFIG.ignorePhrases, input.ignorePhrases, 100)
  };
}

function mergeRuntimeSelectors(value, maxItems) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value
    .map((item) => String(item || "").trim())
    .filter((item) => item.length >= 2 && item.length <= 180)
    .filter((item) => !/[{};<>]/.test(item))))
    .slice(0, maxItems);
}

function mergeRuntimePhrases(required, custom, maxItems) {
  const values = [
    ...(Array.isArray(required) ? required : []),
    ...(Array.isArray(custom) ? custom : [])
  ]
    .map((item) => String(item || "").trim())
    .filter((item) => item.length >= 2 && item.length <= 140);
  return Array.from(new Set(values)).slice(0, maxItems);
}

function clampRuntimeNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function sanitizeDiagnosis(value) {
  if (!value || typeof value !== "object") return null;
  return {
    severity: String(value.severity || "info").slice(0, 20),
    code: String(value.code || "").slice(0, 80),
    message: String(value.message || "").slice(0, 240),
    action: String(value.action || "").slice(0, 240)
  };
}

async function appendDiagnosticLog({ category, severity = "info", message = "", context = {} }) {
  const local = await chrome.storage.local.get(["diagnosticLog"]).catch(() => ({ diagnosticLog: [] }));
  const entries = Array.isArray(local.diagnosticLog) ? local.diagnosticLog : [];
  const next = [
    ...entries,
    {
      at: new Date().toISOString(),
      category,
      severity,
      message,
      context: redactDiagnosticContext(context)
    }
  ].slice(-50);
  await chrome.storage.local.set({ diagnosticLog: next }).catch(() => {});
}

async function readDiagnosticLog() {
  const local = await chrome.storage.local.get(["diagnosticLog"]).catch(() => ({ diagnosticLog: [] }));
  return Array.isArray(local.diagnosticLog) ? local.diagnosticLog.slice(-20) : [];
}

function redactDiagnosticContext(value) {
  if (Array.isArray(value)) return value.slice(0, 20).map(redactDiagnosticContext);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).slice(0, 30).map(([key, item]) => {
      if (/token|password|secret|key|authorization|credential/i.test(key)) return [key, item ? "[redacted]" : ""];
      if (typeof item === "string") return [key, item.slice(0, 300)];
      return [key, redactDiagnosticContext(item)];
    })
  );
}

async function getSettings() {
  const [sync, local] = await Promise.all([
    chrome.storage.sync.get(Object.keys(DEFAULT_SETTINGS)),
    chrome.storage.local.get(["connectorToken"])
  ]);
  if (sync.connectorToken) {
    if (!local.connectorToken) await chrome.storage.local.set({ connectorToken: sync.connectorToken });
    await chrome.storage.sync.remove("connectorToken");
  }
  return {
    ...DEFAULT_SETTINGS,
    ...sync,
    connectorToken: local.connectorToken || sync.connectorToken || ""
  };
}

function requireConfigured(settings) {
  if (!settings.appUrl || !settings.connectorToken) {
    throw new Error("Open extension options and configure cloud app URL plus connector token.");
  }
}

function cleanAppUrl(value) {
  return String(value || "").replace(/\/+$/, "");
}

function splitChannels(value) {
  return String(value || "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function uniqueStudioTargets(activeTests) {
  const map = new Map();
  for (const run of activeTests) {
    if (!run?.videoId) continue;
    if (map.has(run.videoId)) continue;
    map.set(run.videoId, {
      videoId: run.videoId,
      channel: run.channel || "",
      videoTitle: run.videoTitle || ""
    });
  }
  return Array.from(map.values());
}

function minutesUntilNextHour() {
  const now = new Date();
  const next = new Date(now);
  next.setMinutes(0, 0, 0);
  next.setHours(now.getHours() + 1);
  return Math.max(1, Math.ceil((next - now) / 60000));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted) throw new Error(`Request timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
