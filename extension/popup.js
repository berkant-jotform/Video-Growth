import { channelKey, monitoringScope, offlineReviewSnapshot, watcherId } from "./reliability-core.js";

const $ = id => document.getElementById(id);
const send = message => chrome.runtime.sendMessage(message);
const time = value => Number.isFinite(Date.parse(value))
  ? new Date(value).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
  : "Never";
const list = value => Array.isArray(value) ? value : [];
let busy = false;
let revision = 0;
let missing = [];
let active = false;
let configured = false;
let displayedRows = [];

function node(tag, text, className = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = className;
  return el;
}

function receiptState(scan, receipt) {
  if (!receipt) return "Unchecked";
  if (scan.cancelled || scan.status === "cancelled") return "Cancelled";
  const elapsed = Date.now() - Date.parse(receipt.checkedAt);
  if (!Number.isFinite(elapsed) || elapsed < -60000 || elapsed >= 3 * 3600000) return "Stale";
  if (!scan.scanId || receipt.scanId !== scan.scanId || !receipt.expectedChannelId ||
      receipt.expectedChannelId !== receipt.observedChannelId || receipt.readVerified !== true ||
      !["rows", "empty", "accessibility"].includes(receipt.readMethod) || receipt.truncated) return "Partial";
  if (scan.diagnosis?.code === "offline_capture" && receipt.committed === false) return "Read locally";
  if (receipt.status !== "checked" || receipt.committed !== true ||
      receipt.error || receipt.deferred || receipt.queued) return "Partial";
  const scope = receipt.scope?.testType || scan.scope?.testType || "all";
  if (scope !== "all") return scope === "title" ? "Titles only" : "Scoped";
  return "Verified";
}

function channelRows(targets, openIds, scan, primaryId, uncertain) {
  const open = new Set(openIds);
  const validIds = new Set(monitoringScope("", targets, openIds).ids);
  const displayed = new Set();
  return targets.filter(target => {
    const id = watcherId(target);
    if (!validIds.has(id)) return true;
    if (displayed.has(id)) return false;
    displayed.add(id);
    return true;
  }).map(target => {
    const label = target.label || target.channel || watcherId(target) || "Studio";
    const id = watcherId(target);
    const valid = validIds.has(id);
    const receipts = list(scan.receipts).filter(item => item.expectedChannelId === id);
    const receipt = receipts.length === 1 ? receipts[0] : null;
    const status = !valid ? "Needs ID" : receipts.length > 1 ? "Partial" : receiptState(scan, receipt);
    const primary = Boolean(primaryId && id === primaryId);
    const unknown = uncertain && valid && !open.has(id);
    const optional = Boolean(primaryId && !primary && !open.has(id) && !unknown);
    return { target, label, valid, receipt, status: optional && valid ? "On demand" : status, unknown,
      primary, optional, open: valid && open.has(id) };
  });
}

function drawChannels(rows, progress) {
  $("coverage").hidden = !rows.length;
  $("watcherCount").textContent = rows.filter(row => row.open).length + " of " + rows.length + " tabs open";
  $("watcherButtons").replaceChildren(...rows.map(row => {
    const line = node("div", "", "channel");
    const info = node("div", "");
    const last = ["Verified", "Read locally"].includes(row.status) ? " · " + time(row.receipt.checkedAt) :
      row.receipt ? " · Last verified: " + time(row.lastVerified) : "";
    let detail = row.open ? "Tab open" : row.unknown ? "Tab unknown" : row.valid ? "Tab closed" : "Not configured";
    if (row.open && row.status === "Verified" && row.receipt.candidates === 0) detail = "No A/B finishes found";
    if (row.open && row.status === "Partial" && row.receipt) {
      if (row.receipt.expectedChannelId !== row.receipt.observedChannelId) detail = "Check Studio account";
      else if (row.receipt.deferred || row.receipt.queued) detail = "Delivery pending";
      else if (row.receipt.readMethod === "unread") detail = "Bell not verified";
    }
    const checking = progress?.channels?.includes(watcherId(row.target));
    const subtitle = row.optional && row.valid ? "Tab closed" : (row.primary ? "Primary · " : "") + detail + last;
    info.append(node("strong", row.label), node("small", checking ? "Reading notifications" : subtitle));
    const badge = checking ? node("span", progress.retryingId === watcherId(row.target) ? "Retrying" : "Checking", "badge") :
      node("span", row.status, "badge " + (row.status === "Verified" ? "ok" : row.optional || row.status === "Unchecked" ? "" : "warn"));
    line.append(info, badge);
    if (row.valid && !row.open && !row.unknown) {
      const button = node("button", "Open", "open");
      button.title = "Open " + row.label + " and check channels";
      button.setAttribute("aria-label", button.title);
      button.onclick = () => perform({ type: "open-watcher-tabs", targets: [row.target], onlyMissing: true }, "Opening Studio and checking channels...");
      line.append(button);
    }
    return line;
  }));
}

// Finishes stay readable here while the dashboard is down.
async function drawQueued(count) {
  $("queued").hidden = !count;
  if (!count) return;
  const { pendingConnectorEvents } = await chrome.storage.local.get(["pendingConnectorEvents"]);
  const { events } = await offlineReviewSnapshot(pendingConnectorEvents);
  $("queuedList").replaceChildren(...events.map(event => {
    const line = node("div", "", "channel");
    const info = node("div", "");
    const title = node(event.videoId ? "a" : "strong", event.title || event.rawText);
    if (event.videoId) {
      title.href = "https://studio.youtube.com/video/" + event.videoId + "/edit";
      title.target = "_blank";
    }
    info.append(title, node("small", [event.channel, event.type === "unknown" ? "" : event.type,
      event.outcome.replaceAll("_", " ")].filter(Boolean).join(" · ")));
    line.append(info);
    return line;
  }));
}

function drawLog(scan, local) {
  $("scanLogSummary").textContent = time(local.lastStudioScanAt);
  $("scanLogBody").replaceChildren(...list(scan.receipts).map(item => {
    const entry = node("div", "", "log");
    const status = receiptState(scan, item);
    entry.append(node("strong", item.channel + " · " + status, status === "Verified" ? "ok" : "warn"),
      node("small", time(item.checkedAt) + " · " + (item.readMethod || "Unread")),
      node("p", (item.accepted || 0) + " saved · " + (item.duplicate || 0) + " duplicates · " +
        (item.deferred || 0) + " pending · " + (item.ignored || 0) + " ignored"));
    if (item.error) entry.append(node("p", item.error, "warn"));
    return entry;
  }));
  if (!scan.receipts?.length && scan.diagnosis?.message) $("scanLogBody").textContent = scan.diagnosis.message;
  const bridge = local.lastAppBridgeRepairResult;
  $("dashboardBridge").textContent = !bridge ? "Not checked" : bridge.error || bridge.failed ? "Needs attention" :
    bridge.checked ? "Ready" : "No dashboard tab";
  for (const [id, key] of [["lastHeartbeat", "lastHeartbeat"], ["lastEvent", "lastEventPost"]]) {
    const stamp = local[key + "At"];
    $(id).textContent = time(stamp) + (stamp ? local[key + "Ok"] ? " · OK" : " · Failed" : "");
  }
}

function health(title, text, action, label, tone = "") {
  $("healthPanel").className = "health " + tone;
  $("healthTitle").textContent = title;
  $("healthText").textContent = text;
  $("smartStart").dataset.action = action;
  $("primaryTitle").textContent = label;
}

function showProgress(progress) {
  active = true;
  health("Check in progress", progress?.message || "Preparing Studio check...", "refresh", "Refresh status");
  $("summary").textContent = "Counts reflect the last completed check.";
  drawChannels(displayedRows, progress);
  controls();
}

function controls() {
  for (const button of document.querySelectorAll("button:not(#options)")) {
    button.disabled = busy || (button.id !== "smartStart" && (active || !configured));
  }
  $("smartStart").setAttribute("aria-busy", String(busy));
}

async function render() {
  const current = ++revision;
  try {
    const [control, config, local] = await Promise.all([
      send({ type: "get-control-status" }),
      send({ type: "get-connector-config" }).catch(error => ({ ok: false, error: error.message })),
      chrome.storage.local.get(["lastHeartbeatAt", "lastHeartbeatOk", "lastEventPostAt", "lastEventPostOk",
        "lastStudioScanResult", "lastStudioScanAt", "lastAppBridgeRepairResult", "verifiedBellTimes"])
    ]);
    if (current !== revision) return;
    if (!control?.ok) throw new Error(control?.error || "Watcher status unavailable.");
    if (!Array.isArray(control.openIds)) throw new Error("Studio tab status unavailable.");
    configured = Boolean(control.configured);
    active = Boolean(control.activeJob || control.progress);
    const scan = control.lastScan || local.lastStudioScanResult || {};
    const targets = [...list(config?.watcherTabs)];
    for (const channel of list(config?.channels)) {
      if (!targets.some(target => watcherId(target) === channel ||
          channelKey(target.label || target.channel) === channelKey(channel))) {
        targets.push({ label: channel });
      }
    }
    const openIds = list(control.openIds);
    const { scopeError, missingPrimary } = monitoringScope(control.primaryId, targets, openIds, control.unresolvedEditors);
    const rows = channelRows(targets, openIds, scan, control.primaryId, Boolean(control.unresolvedEditors));
    for (const row of rows) row.lastVerified = local.verifiedBellTimes?.[watcherId(row.target)];
    const tracked = rows.filter(row => !row.optional);
    displayedRows = rows;
    const count = tracked.filter(row => row.status === "Verified").length;
    missing = rows.filter(row => row.valid && !row.open && !row.unknown).map(row => row.target);
    $("openAll").hidden = !control.primaryId || !missing.length;
    $("ratio").textContent = !scopeError && tracked.length ? count + "/" + tracked.length : "—";
    $("meter").style.setProperty("--progress", (scopeError ? 0 : count / (tracked.length || 1) * 100) + "%");
    drawChannels(rows);
    drawLog(scan, local);
    const pending = control.pending || {};
    $("exportPending").hidden = !pending.count;
    drawQueued(pending.count).catch(() => {});
    $("summary").textContent = [
      pending.count && pending.count + " awaiting delivery",
      pending.unscopedCount && pending.unscopedCount + " held without scope",
      pending.deadCount && pending.deadCount + " failed deliveries"
    ].filter(Boolean).join(" · ");
    if (active) {
      showProgress(control.progress);
    } else if (configured && config?.code === "database_quota_exceeded") {
      health("Dashboard quota reached",
        scan.diagnosis?.code === "offline_capture" ? scan.diagnosis.message : config.offlineCapture
          ? "Keep Studio open. Captured finishes wait for automatic delivery."
          : "No saved Studio channel scope is available for offline capture.",
        "offline-scan", "Check open tabs", "warn");
    } else if (!configured || config?.code === "connection_rejected") {
      health("Connect your browser",
        configured ? config.error : "No dashboard connection configured.",
        "settings", "Connection settings", "warn");
    } else if (!config || config.ok === false) {
      health("Dashboard unavailable", config?.error || "Could not load channels.",
        "refresh", "Retry status", "warn");
    } else if (missingPrimary) {
      health("Primary channel missing", "Choose a current channel on the dashboard's Extension page.",
        "settings", "Connection settings", "warn");
    } else if (scopeError) {
      health("Incomplete Studio scope", scopeError, "scan", "Check now", "warn");
    } else if (!rows.some(row => row.valid)) {
      health("No channels ready", "Channel IDs are missing from the dashboard.", "settings", "Connection settings", "warn");
    } else {
      const complete = count === tracked.length && scan.status === "completed";
      const openMissing = !control.primaryId && missing.length;
      const problem = pending.count || pending.deadCount || pending.unscopedCount || local.lastHeartbeatOk === false;
      const title = problem ? local.lastHeartbeatOk === false ? "Connection failed" : "Delivery needs attention" :
        complete ? control.primaryId ? "Monitoring verified" : "All channels verified" : scan.status === "cancelled" ? "Check cancelled" :
        scan.receipts?.length ? "Partial coverage" : "Ready to check";
      const summary = control.primaryId && tracked.length === 1
        ? tracked[0].label + " is primary. Other channels are checked when open."
        : count + " of " + tracked.length + " channels verified in the last 3 hours.";
      health(title, summary,
        openMissing ? "open" : "scan", openMissing ? "Open missing tabs & check" : "Check now",
        complete && !problem ? "ok" : "warn");
    }
  } catch (error) {
    if (current !== revision) return;
    configured = false;
    drawChannels([]);
    $("ratio").textContent = "—";
    $("meter").style.setProperty("--progress", "0%");
    health("Status unavailable", error.message, "refresh", "Try again", "warn");
  } finally {
    if (current === revision) controls();
  }
}

function resultText(type, result) {
  const scan = result?.scan || result;
  if (["scope", "offline_capture"].includes(scan?.diagnosis?.code)) return scan.diagnosis.message;
  if (scan?.receipts?.length) {
    const verified = scan.receipts.filter(item => receiptState(scan, item) === "Verified").length;
    const sum = key => scan.receipts.reduce((total, item) => total + Number(item[key] || 0), 0);
    return verified + "/" + scan.receipts.length + " verified · " + sum("accepted") + " saved · " + sum("deferred") + " pending";
  }
  if (!result?.ok) return result?.error || scan?.error || "Check incomplete. See diagnostics.";
  if (type === "send-heartbeat") return "Dashboard connection successful.";
  if (type === "open-notification-page") return "YouTube home is open.";
  if (type === "deep-scan-active-videos") return (result.scanned || 0) + " pages checked · " + (result.received || 0) + " received";
  return "No verified channel reads.";
}

async function perform(message, text, tool = false) {
  if (busy || active) return;
  busy = true;
  controls();
  const output = $(tool ? "toolStatus" : "summary");
  output.textContent = text;
  if (["scan-studio-tab", "open-watcher-tabs"].includes(message.type)) showProgress();
  try {
    const response = await send(message);
    await render();
    if (tool || (response?.scan || response)?.diagnosis?.code !== "offline_capture") {
      output.textContent = resultText(message.type, response);
    }
  } catch (error) {
    await render();
    output.textContent = error.message || "Action failed.";
  } finally {
    busy = false;
    controls();
  }
}

$("versionBadge").textContent = "v" + chrome.runtime.getManifest().version;
$("openAll").onclick = () => perform({ type: "open-watcher-tabs", targets: missing, onlyMissing: true }, "Opening channels...", true);
$("options").onclick = () => chrome.runtime.openOptionsPage();
$("smartStart").onclick = () => {
  const action = $("smartStart").dataset.action;
  if (action === "settings") return chrome.runtime.openOptionsPage();
  if (action === "refresh") return render();
  if (action === "offline-scan") return perform({ type: "scan-studio-tab", userInitiated: true, openTabsOnly: true }, "Checking open tabs...");
  if (action === "open") return perform({ type: "open-watcher-tabs", targets: missing, onlyMissing: true }, "Opening Studio and checking channels...");
  return perform({ type: "scan-studio-tab", userInitiated: true }, "Checking Studio notifications...");
};
$("scan").onclick = () => perform({ type: "scan-studio-tab", userInitiated: true, openTabsOnly: true }, "Checking open tabs...", true);
$("openNotifications").onclick = () => perform({ type: "open-notification-page" }, "Opening YouTube...", true);
$("deepScan").onclick = () => perform({ type: "deep-scan-active-videos" }, "Checking active test pages...", true);
$("heartbeat").onclick = () => perform({ type: "send-heartbeat" }, "Testing connection...", true);
$("exportPending").onclick = async () => {
  const output = $("toolStatus");
  try {
    const { pendingConnectorEvents } = await chrome.storage.local.get(["pendingConnectorEvents"]);
    const snapshot = await offlineReviewSnapshot(pendingConnectorEvents);
    if (!snapshot.events.length) {
      output.textContent = "No queued finishes to download.";
      return;
    }
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "video-growth-queued-finishes-" + snapshot.exportedAt.slice(0, 10) + ".json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    output.textContent = snapshot.events.length + " local finishes exported. The delivery queue is unchanged.";
  } catch {
    output.textContent = "Could not download queued finishes. The delivery queue is unchanged.";
  }
};
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.studioProgress?.newValue) {
    showProgress(changes.studioProgress.newValue);
  } else if (!busy && ["lastStudioScanResult", "activeConnectorJob", "pendingLocalScan", "studioProgress"].some(key => key in changes)) {
    render();
  }
});
render();
