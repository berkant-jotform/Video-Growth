export const EXTENSION_VERSION = "2.2.6";
export const PARSER_VERSION = "structured-notifications-v2";

export const EXTENSION_CAPABILITIES = Object.freeze({
  channelReceipts: true,
  structuredStatus: true,
  targetedVerification: true,
  durableJobs: true,
  acknowledgedOutbox: true,
  ownedWatchers: true,
  exactChannelIdentity: true,
  remoteProfiles: true,
  safeCancellation: true,
  startupCatchup: true,
  remoteWatcherSync: true,
  verifiedBellCoverage: true,
  retestAwareDedupe: true
});

export const JOB_TERMINAL_STATUSES = new Set(["completed", "partial", "failed", "cancelled"]);

export function stableEventKey(event = {}) {
  const id = cleanId(event.notificationId);
  const channel = cleanId(event.channelId) || channelKey(event.channel);
  if (id && !/^(synthetic|aria|page|dom|text):/i.test(id)) {
    return JSON.stringify(["native", channel, event.notificationId, event.testType || "", normalizeOutcome(event.detectedOutcome)]);
  }
  // A verified status interval is stronger evidence than identical bell copy.
  if (event.source === "studio_page_status" && event.verifiedStatusElement === true) {
    return JSON.stringify(["status", channel, event.videoId || "", event.testType || "", normalizeText(event.rawText)]);
  }
  const age = String(event.notificationAge?.label || event.notificationAge || "");
  const match = age.match(/^(\d+) (minute|hour|day|week|month)s? ago$/i);
  const observed = Date.parse(event.observedAt);
  const unit = { minute: 60, hour: 3600, day: 86400, week: 604800, month: 2592000 };
  const estimated = match && new Date(observed - Number(match[1]) * unit[match[2].toLowerCase()] * 1000);
  const estimate = estimated && Number.isFinite(estimated.getTime()) ? estimated.toISOString().slice(0, 10) : "";
  return JSON.stringify(["v2", channel, event.videoId || "", event.testType || "",
    normalizeNotificationText(event.rawText || event.text || event.videoTitle || id),
    normalizeOutcome(event.detectedOutcome), event.occurredAt || estimate]);
}

// An offline review export is not a replay payload or a browser backup.
export async function offlineReviewSnapshot(queue, now = new Date()) {
  const entries = new Map();
  const short = (value, limit) => typeof value === "string" ? value.trim().slice(0, limit) : "";
  for (const item of (Array.isArray(queue) ? queue : []).slice(0, 1000)) {
    const event = item?.event;
    const rawText = short(event?.rawText, 700);
    if (!rawText || !/^UC[\w-]{22}$/.test(event?.channelId || "")) continue;
    const key = short(item.key, 2000) || stableEventKey(event);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
    const id = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, "0")).join("");
    if (entries.has(id)) continue;
    entries.set(id, {
      id, channelId: event.channelId, channel: short(event.channel, 120),
      title: short(event.videoTitle, 240), videoId: /^[\w-]{11}$/.test(event.videoId || "") ? event.videoId : "",
      type: ["title", "thumbnail"].includes(event.testType) ? event.testType : "unknown",
      rawText, outcome: short(event.detectedOutcome, 80),
      observedAt: short(event.observedAt || item.queuedAt, 32)
    });
  }
  return { format: "video-growth-offline-finishes-v1", exportedAt: now.toISOString(), events: [...entries.values()] };
}

export function normalizeNotificationText(value) {
  return normalizeText(value)
    .replace(/\s+(?:\d+\s+(?:minute|hour|day|week|month)s?\s+ago|today|yesterday|this week|older)$/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 500);
}

export function normalizeChannels(value) {
  const input = Array.isArray(value) ? value : String(value || "").split(/[\n,]/);
  return Array.from(new Set(input.map((item) => String(item || "").trim()).filter(Boolean)));
}

export function channelKey(value) {
  return normalizeText(value).replace(/[^\p{L}\p{N}]+/gu, "");
}

export function channelIdentityMatches(left = {}, right = {}) {
  const leftId = cleanId(left.channelId || left.id);
  const rightId = cleanId(right.channelId || right.id);
  if (leftId && rightId) return leftId === rightId;
  const leftName = channelKey(left.channel || left.label || left.name);
  const rightName = channelKey(right.channel || right.label || right.name);
  return Boolean(leftName && rightName && leftName === rightName);
}

export function channelIdentityConflict(expectedChannelId, observedChannelIds = [], tabUrl = "") {
  const expected = cleanId(expectedChannelId);
  if (!expected) return false;
  const urlChannelId = String(tabUrl || "").match(/\/channel\/(UC[A-Za-z0-9_-]{10,})/i)?.[1] || "";
  if (urlChannelId && urlChannelId !== expected) return true;
  return (Array.isArray(observedChannelIds) ? observedChannelIds : [observedChannelIds])
    .map(cleanId)
    .filter(Boolean)
    .some((channelId) => channelId !== expected);
}

export function summarizeChannelCoverage(tabs = [], requestedChannels = []) {
  const channels = normalizeChannels(requestedChannels);
  return channels.map((channel) => {
    const matches = tabs.filter((tab) => channelIdentityMatches(
      { channel },
      { channel: tab.channel, channelId: tab.channelId }
    ));
    const successful = matches.filter((tab) => tab.ok !== false && tab.checked === true && tab.bellRead === true);
    const partial = matches.filter((tab) => tab.ok !== false && tab.checked === true && tab.bellRead !== true);
    const conflicts = matches.filter((tab) => tab.identityConflict);
    return {
      channel,
      status: conflicts.length ? "wrong_account" : successful.length ? "checked" : partial.length ? "partial" : matches.length ? "failed" : "missing_tab",
      tabs: matches.length,
      successfulTabs: successful.length,
      candidates: successful.reduce((sum, tab) => sum + Number(tab.candidates || 0), 0),
      received: successful.reduce((sum, tab) => sum + Number(tab.received || 0), 0),
      error: conflicts[0]?.error || matches.find((tab) => tab.error)?.error || ""
    };
  });
}

export function recentlySeenEvent(cache, event = {}, now = Date.now(), ttlMs = 10 * 60_000) {
  const key = [event.videoId || "", event.rawText || "", event.url || ""].join("|");
  const seenAt = Number(cache.get(key) || 0);
  for (const [itemKey, timestamp] of cache) {
    if (now - Number(timestamp || 0) > ttlMs) cache.delete(itemKey);
  }
  cache.set(key, now);
  return Boolean(seenAt && now - seenAt <= ttlMs);
}

export function finalJobStatus(coverage = [], cancelled = false) {
  if (cancelled) return "cancelled";
  if (!coverage.length) return "partial";
  return coverage.every((item) => item.status === "checked") ? "completed" : "partial";
}

export function shouldRetryOutboxItem(item, now = Date.now()) {
  if (!item) return false;
  if (item.expiresAt && new Date(item.expiresAt).getTime() <= now) return false;
  return !item.nextAttemptAt || new Date(item.nextAttemptAt).getTime() <= now;
}

export function nextRetryAt(attempts, now = Date.now()) {
  const exponent = Math.max(0, Math.min(8, Number(attempts || 0)));
  const base = Math.min(30 * 60_000, 2 ** exponent * 15_000);
  const jitter = Math.floor(base * 0.15);
  return new Date(now + base + jitter).toISOString();
}

export function progressPercent(completed, total) {
  if (!total) return 95;
  return Math.max(5, Math.min(95, Math.round((Number(completed || 0) / total) * 90) + 5));
}

function normalizeOutcome(value) {
  return normalizeText(value || "unknown").replace(/[^a-z0-9]+/g, "_");
}

function normalizeText(value) {
  return String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
}

function cleanId(value) {
  return String(value || "").trim().slice(0, 160);
}

export function studioChannelId(url) {
  return String(url || "").match(/^https:\/\/studio\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{10,})(?:[/?#]|$)/)?.[1] || "";
}

export function watcherId(target) {
  const urlId = studioChannelId(target?.url);
  const id = cleanId(target?.channelId);
  if (id && urlId && id !== urlId) return "";
  return urlId || (/^UC[A-Za-z0-9_-]{10,}$/.test(id) ? id : "");
}

export function expectedChannel(channel, targets = []) {
  if (/^UC[\w-]{10,}$/.test(channel)) return targets.some(target => watcherId(target) === channel) ? channel : "";
  const key = channelKey(channel);
  if (!key) return "";
  const ids = new Set(targets.filter(target =>
    channelKey(target?.label || target?.channel) === key).map(watcherId).filter(Boolean));
  return ids.size === 1 ? [...ids][0] : "";
}

// Labels can change. Do not silently transfer a primary to a replacement ID,
// or treat an empty selection as permission to scan every configured channel.
export function monitoringScope(primaryId, targets, openIds, unresolvedEditors = 0) {
  const open = new Set(openIds.filter(Boolean));
  const byId = new Map();
  const ambiguous = new Set();
  for (const target of targets) {
    const id = watcherId(target);
    const label = target.label || target.channel;
    if (!id || !label || studioChannelId(target.url) !== id || expectedChannel(label, targets) !== id ||
        (byId.has(id) && channelKey(byId.get(id)) !== channelKey(label))) {
      for (const candidate of [target.channelId, studioChannelId(target.url)]) {
        if (candidate) ambiguous.add(candidate);
      }
      continue;
    }
    if (!byId.has(id)) byId.set(id, label);
  }
  for (const id of ambiguous) byId.delete(id);
  const primary = byId.get(primaryId);
  const ids = [...byId.keys()].filter(id => !primaryId || id === primaryId || open.has(id));
  if (primary) ids.sort((a,b) => Number(b === primaryId) - Number(a === primaryId));
  const missingPrimary = Boolean(primaryId && !primary);
  const scopeError = !primaryId ? "" : missingPrimary ? "Primary channel missing or ambiguous. Check Extension settings." :
    [...ambiguous].some(id => open.has(id)) ? "An open Studio channel has ambiguous watcher settings." :
    unresolvedEditors ? "Cannot identify all open Studio editors. Wake or close them and check again." : "";
  return { primaryId, missingPrimary, scopeError, ids,
    channels: ids.map(id => byId.get(id)), openIds: ids.filter(id => open.has(id)) };
}

// Independent evidence, never input to event counts or receipt verification.
export function scanWitnesses(tabs, { scope, watcherTabs }) {
  if (scope?.testType !== "all") return [];
  const allowed = new Set(normalizeChannels(scope.channels).map(channel => expectedChannel(channel, watcherTabs)));
  const selected = new Map();
  for (const tab of tabs) {
    const channelId = tab.expectedChannelId;
    const witness = tab.diagnostics?.witness;
    if (!channelId || !allowed.has(channelId) || tab.captureVerified !== true || tab.identityConflict ||
        tab.cancelled || tab.diagnostics?.channelId !== channelId || !Array.isArray(witness?.items) ||
        (witness.channelId !== undefined && witness.channelId !== channelId)) continue;
    if (!selected.has(channelId)) selected.set(channelId, []);
    selected.get(channelId).push(witness);
  }
  let remaining = 200;
  return Array.from(selected, ([channelId, samples]) => {
    const limit = Math.min(60, remaining);
    const items = [];
    const readable = samples.some(sample => sample.readable === true);
    let truncated = samples.some(sample => sample.truncated === true || sample.items.length > 60);
    for (const sample of samples) for (const item of sample.items.slice(0, 60)) {
      if (typeof item?.text !== "string" || !item.text.trim()) {
        truncated = true;
        continue;
      }
      const age = typeof item.age === "string" ? item.age : "";
      if (item.text.length > 700 || age.length > 80) truncated = true;
      const row = { text: item.text.slice(0, 700), age: age.slice(0, 80) };
      if (items.some(existing => existing.text === row.text && existing.age === row.age)) continue;
      if (items.length < limit) items.push(row);
      else truncated = true;
    }
    remaining -= items.length;
    return { channelId, readable, truncated, items };
  });
}

export function passiveHealth(previous, receipts, incompleteScope = false) {
  const failures = [...new Set(receipts.filter(row => !row.committed)
    .map(row => row.expectedChannelId || "label:" + row.channel))];
  if (incompleteScope) failures.push("scope");
  const recovered = receipts.length > 0 && failures.length === 0;
  const warning = !recovered && (previous?.warning === true ||
    failures.some(key => previous?.failures?.includes(key)));
  return { failures, warning };
}

// A receipt describes one requested channel, never a guess based on a tab title.
export function channelReceipts(tabs, { scanId, jobId = "", scope, watcherTabs, pending = [] }) {
  return normalizeChannels(scope.channels).map(channel => {
    const expectedChannelId = expectedChannel(channel, watcherTabs);
    const related = tabs.filter(tab => expectedChannelId &&
      (tab.expectedChannelId || tab.diagnostics?.channelId) === expectedChannelId);
    const verified = related.filter(tab => !tab.identityConflict &&
      tab.diagnostics?.channelId === expectedChannelId && !tab.cancelled);
    const read = verified.find(tab => !tab.diagnostics?.truncated && (tab.ok === true || tab.captureVerified === true) &&
      ["empty", "rows", "accessibility"].includes(tab.diagnostics?.readMethod));
    const evidence = read || verified[0] || related[0];
    const observedChannelId = evidence?.diagnostics?.channelId || "";
    const total = key => verified.reduce((n, tab) => n + Number(tab[key] || 0), 0);
    // A later empty bell cannot clear older deliveries. This scan's failures
    // may already be in the queue, so don't count them twice.
    const outstanding = pending.filter(item => item.event.channelId === expectedChannelId &&
      (scope.testType === "all" || item.scope.testType === "all" || item.scope.testType === scope.testType));
    const deferred = Math.max(total("deferred"), outstanding.length);
    const failure = verified.find(tab => tab.ok === false && !tab.deferred && tab.candidates);
    const unaccounted = verified.some(tab => tab.candidates > 0 &&
      tab.candidates !== (tab.accepted || 0) + (tab.duplicate || 0) + (tab.ignored || 0) + (tab.deferred || 0));
    const truncated = !read && verified.some(tab => tab.diagnostics?.truncated);
    const committed = Boolean(read && !deferred && !failure && !unaccounted && !truncated);
    const status = committed ? "checked" : !expectedChannelId ? "error" : !related.length ? "missing" :
      !verified.length || failure || (!read && evidence?.ok === false) ? "error" : "partial";
    const error = committed ? "" : !expectedChannelId ? "Missing or ambiguous configured channel ID." :
      failure?.error || evidence?.error || (!related.length ? "No matching Studio tab." :
        deferred ? "Delivery pending." : read ? "Incomplete notification capture." : "Notification list not verified.");
    return {
      scanId, jobId, channel, channelId: observedChannelId, observedChannelId, expectedChannelId, scope,
      checkedAt: evidence?.diagnostics?.checkedAt || new Date().toISOString(),
      readMethod: read?.diagnostics.readMethod || "unread", readVerified: Boolean(read && !truncated), truncated, committed, status,
      tabs: related.length, successfulTabs: read ? 1 : 0, candidates: total("candidates"), received: total("received"),
      accepted: total("accepted"), duplicate: total("duplicate"), deferred, ignored: total("ignored"), error
    };
  });
}
