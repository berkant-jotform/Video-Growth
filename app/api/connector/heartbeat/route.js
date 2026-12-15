import { sanitizeReceipts } from "@/lib/channel-receipts.mjs";
import { dispatchAlerts } from "@/lib/dispatch-alerts.js";
import { recordStudioAudit } from "@/lib/studio-audit.js";
import { requireConnector } from "@/lib/connector-auth.js";
import { json, errorJson } from "@/lib/http.js";
import { extractAccessibleFinishEventsFromScan, parseConnectorChannels } from "@/lib/finish-events.mjs";
import { recordConnectorEvents, recordConnectorHeartbeat, recordDiagnosticLog } from "@/lib/repository.js";
import { updateConnectorDeviceIdentity } from "@/lib/connector-tokens.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const connectorConfig = await requireConnector(request);
    const body = await request.json();
    const connectorId = connectorConfig.connectorDevice?.connectorId || body.connectorId || "";
    if (connectorConfig.connectorDevice?.tokenId) {
      await updateConnectorDeviceIdentity(connectorConfig.connectorDevice.tokenId, {
        connectorId,
        capabilities: body.capabilities,
        version: body.version
      });
    }
    const lastStudioScan = sanitizeLastStudioScan(body.lastStudioScan);
    const { status, firstObservation } = await recordConnectorHeartbeat({
      connectorId,
      actorName: body.actorName || body.reviewerInitials || "",
      channels: parseConnectorChannels(body.channels || []),
      version: body.version || "",
      status: body.status || "online",
      payload: {
        location: body.location || "",
        openStudioTabs: Number(body.openStudioTabs || 0),
        studioTabUrls: Array.isArray(body.studioTabUrls)
          ? body.studioTabUrls.map(String).filter(Boolean).slice(0, 20)
          : [],
        studioTabs: sanitizeStudioTabs(body.studioTabs),
        ownedWatchers: sanitizeOwnedWatchers(body.ownedWatchers),
        openYoutubeTabs: Number(body.openYoutubeTabs || 0),
        notificationWatcherOpen: Boolean(body.notificationWatcherOpen),
        pendingQueue: sanitizePendingQueue(body.pendingQueue),
        pendingFlush: sanitizePendingFlush(body.pendingFlush),
        selfTest: sanitizeSelfTest(body.selfTest),
        capabilities: sanitizePlainContext(body.capabilities || {}),
        runtimeConfigVersion: String(body.runtimeConfigVersion || "").slice(0, 80),
        userAgent: body.userAgent || "",
        observedAt: body.observedAt || new Date().toISOString(),
        lastStudioScan,
        channelReceipts: Object.fromEntries((lastStudioScan?.receipts || []).map(r => [r.expectedChannelId || r.channel, r])),
        diagnosticLog: sanitizeExtensionDiagnosticLog(body.diagnosticLog)
      }
    });
    let verificationReceipt;
    if (Array.isArray(body.lastStudioScan?.witnesses)) {
      try {
        verificationReceipt = await recordStudioAudit(connectorId,body.lastStudioScan,body.version);
      } catch (error) {
        // Never disrupt delivery or log the bell contents.
        console.warn("Studio audit sample not saved", error?.code || "storage unavailable");
      }
    }
    const diagnosis = lastStudioScan?.diagnosis || null;
    const totals = lastStudioScan?.totals || {};
    // v2 sends durable, individually acknowledged events. Do not replay debug text.
    const recoveredEvents = firstObservation && !lastStudioScan?.scanId && !lastStudioScan?.jobId &&
      !body.lastStudioScan?.receipts && !["failed", "cancelled"].includes(lastStudioScan?.status)
      ? extractAccessibleFinishEventsFromScan(lastStudioScan || {}) : [];
    let recoveredSignals = [];
    if (recoveredEvents.length) {
      try {
        recoveredSignals = await recordConnectorEvents({
          events: recoveredEvents,
          actorName: body.actorName || body.reviewerInitials || "",
          connectorId,
          source: "studio_accessibility_label",
          // Keep heartbeats fast. The normal event endpoint and subsequent
          // sheet scans perform YouTube title resolution for unmatched labels.
          youtubeApiKey: "",
          channelScope: parseConnectorChannels(body.channels || [])
        });
      } catch (recoveryError) {
        await recordDiagnosticLog({
          category: "extension_recovery",
          severity: "warning",
          message: "Background notification labels could not be promoted",
          actorName: body.actorName || body.reviewerInitials || "",
          context: { connectorId, events: recoveredEvents.length, error: recoveryError.message }
        }).catch(() => {});
      }
    }
    if (firstObservation && diagnosis?.severity && diagnosis.severity !== "ok") {
      await recordDiagnosticLog({
        category: "extension_scan",
        severity: diagnosis.severity === "warn" ? "warning" : diagnosis.severity,
        message: diagnosis.message || "Extension scan diagnosis",
        actorName: body.actorName || body.reviewerInitials || "",
        context: {
          connectorId,
          version: body.version || "",
          channels: parseConnectorChannels(body.channels || []),
          openStudioTabs: Number(body.openStudioTabs || 0),
          scanCheckedAt: lastStudioScan?.checkedAt || "",
          totals,
          diagnosis,
          diagnosticLog: Array.isArray(body.diagnosticLog) ? body.diagnosticLog.slice(-10) : []
        }
      }).catch(() => {});
    }
    dispatchAlerts();
    return json({
      ok: true,
      connectorId,
      connectorStatus: status,
      verificationReceipt,
      recoveredSignals: {
        found: recoveredEvents.length,
        matched: recoveredSignals.filter((item) => item.processingStatus === "matched").length,
        unregistered: recoveredSignals.filter((item) => item.processingStatus === "unmatched").length
      }
    });
  } catch (error) {
    if (error.status !== 401) await recordDiagnosticLog({
      category: "extension_heartbeat",
      severity: "error",
      message: "Connector heartbeat failed",
      context: { error: error.message }
    }).catch(() => {});
    return errorJson(error);
  }
}

function sanitizeStudioTabs(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).map((tab) => ({
    tabTitle: String(tab?.tabTitle || "").slice(0, 160),
    tabUrl: String(tab?.tabUrl || "").slice(0, 300),
    channel: String(tab?.channel || "").slice(0, 120),
    channelId: String(tab?.channelId || "").slice(0, 40),
    notificationButtonFound: Boolean(tab?.notificationButtonFound),
    visibleNotificationContainers: Number(tab?.visibleNotificationContainers || 0),
    bodySnippetCount: Number(tab?.bodySnippetCount || 0),
    rawWindowCount: Number(tab?.rawWindowCount || 0),
    finishHintCount: Number(tab?.finishHintCount || 0),
    accessibleNotificationCount: Number(tab?.accessibleNotificationCount || 0),
    ok: tab?.ok !== false,
    error: String(tab?.error || "").slice(0, 240)
  }));
}

function sanitizePendingQueue(value) {
  if (!value || typeof value !== "object") return null;
  return {
    count: Number(value.count || 0),
    deadCount: Number(value.deadCount || 0),
    oldestQueuedAt: String(value.oldestQueuedAt || "").slice(0, 40),
    newestQueuedAt: String(value.newestQueuedAt || "").slice(0, 40),
    maxAttempts: Number(value.maxAttempts || 0)
  };
}

function sanitizeOwnedWatchers(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 30).map((item) => ({
    tabId: Number(item?.tabId || 0),
    label: String(item?.label || "").slice(0, 120),
    channelId: String(item?.channelId || "").slice(0, 40),
    url: String(item?.url || "").slice(0, 300)
  }));
}

function sanitizePendingFlush(value) {
  if (!value || typeof value !== "object") return null;
  return {
    ok: value.ok !== false,
    flushed: Number(value.flushed || 0),
    remaining: Number(value.remaining || 0),
    duplicate: Number(value.duplicate || 0),
    error: String(value.error || "").slice(0, 240)
  };
}

function sanitizeSelfTest(value) {
  if (!value || typeof value !== "object") return null;
  return {
    ok: value.ok !== false,
    issues: Array.isArray(value.issues) ? value.issues.map(String).slice(0, 12) : [],
    checkedAt: String(value.checkedAt || "").slice(0, 40)
  };
}

function sanitizeExtensionDiagnosticLog(value) {
  if (!Array.isArray(value)) return [];
  return value.slice(-20).map((item) => ({
    at: String(item?.at || "").slice(0, 40),
    category: String(item?.category || "").slice(0, 60),
    severity: String(item?.severity || "info").slice(0, 20),
    message: String(item?.message || "").slice(0, 240),
    context: sanitizePlainContext(item?.context || {})
  }));
}

function sanitizePlainContext(value) {
  if (Array.isArray(value)) return value.slice(0, 20).map(sanitizePlainContext);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).slice(0, 30).map(([key, item]) => {
      if (/token|password|secret|key|authorization|credential/i.test(key)) return [key, item ? "[redacted]" : ""];
      if (typeof item === "string") return [key, item.slice(0, 300)];
      return [key, sanitizePlainContext(item)];
    })
  );
}

function sanitizeLastStudioScan(value) {
  if (!value || typeof value !== "object") return null;
  const totals = value.totals && typeof value.totals === "object" ? value.totals : {};
  const sanitizedTotals = {
    tabs: Number(totals.tabs || 0),
    failed: Number(totals.failed || 0),
    received: Number(totals.received || 0),
    matched: Number(totals.matched || 0),
    unmatched: Number(totals.unmatched || 0),
    ignored: Number(totals.ignored || 0),
    youtubeResolved: Number(totals.youtubeResolved || 0),
    queued: Number(totals.queued || 0),
    duplicate: Number(totals.duplicate || 0),
    candidates: Number(totals.candidates || 0)
  };
  return {
    checkedAt: value.checkedAt || "",
    scanId: String(value.scanId || "").slice(0, 160),
    jobId: String(value.jobId || "").slice(0, 160),
    status: String(value.status || "").slice(0, 32),
    receipts: value.scanId ? sanitizeReceipts(value, Date.now()) : [],
    cancelled: Boolean(value.cancelled),
    ok: value.ok !== false,
    totals: sanitizedTotals,
    tabs: Array.isArray(value.tabs)
      ? value.tabs.slice(0, 8).map((tab) => ({
          tabTitle: String(tab.tabTitle || "").slice(0, 160),
          tabUrl: String(tab.tabUrl || "").slice(0, 300),
          ok: tab.ok === true,
          cancelled: Boolean(tab.cancelled),
          identityConflict: Boolean(tab.identityConflict),
          identityRejected: Number(tab.identityRejected || 0),
          expectedChannelId: String(tab.expectedChannelId || "").slice(0, 40),
          error: String(tab.error || "").slice(0, 240),
          received: Number(tab.received || 0),
          matched: Number(tab.matched || 0),
          unmatched: Number(tab.unmatched || 0),
          ignored: Number(tab.ignored || 0),
          youtubeResolved: Number(tab.youtubeResolved || 0),
          queued: Number(tab.queued || 0),
          duplicate: Number(tab.duplicate || 0),
          candidates: Number(tab.candidates || 0),
          menuOpened: Boolean(tab.menuOpened),
          channel: String(tab.channel || "").slice(0, 120),
          channelId: String(tab.channelId || "").slice(0, 40),
          rawWindowCount: Number(tab.rawWindowCount || 0),
          finishHintCount: Number(tab.finishHintCount || 0),
          accessibleNotificationCount: Number(tab.accessibleNotificationCount || 0),
          debugSample: String(tab.debugSample || "").slice(0, 700),
          notificationOpenResult: sanitizeNotificationOpenResult(tab.notificationOpenResult),
          pageIdentity: sanitizePageIdentity(tab.pageIdentity),
          previews: Array.isArray(tab.previews)
            ? tab.previews.slice(0, 3).map((preview) => ({
                title: String(preview.title || "").slice(0, 180),
                videoId: String(preview.videoId || "").slice(0, 32),
                text: String(preview.text || "").slice(0, 240)
              }))
            : []
        }))
      : [],
    diagnosis: value.cancelled || ["cancelled", "partial", "failed"].includes(value.status)
      ? sanitizeScanDiagnosis(value.diagnosis)
      : normalizeScanDiagnosis(value.diagnosis, sanitizedTotals)
  };
}

function sanitizeNotificationOpenResult(value) {
  if (!value || typeof value !== "object") return null;
  return {
    foundButton: Boolean(value.foundButton),
    buttonLabel: String(value.buttonLabel || "").slice(0, 120),
    opened: Boolean(value.opened),
    attempts: Number(value.attempts || 0),
    surfaceVisible: Boolean(value.surfaceVisible)
  };
}

function sanitizePageIdentity(value) {
  if (!value || typeof value !== "object") return null;
  return {
    title: String(value.title || "").slice(0, 160),
    url: String(value.url || "").slice(0, 300),
    accountHints: Array.isArray(value.accountHints)
      ? value.accountHints.map((item) => String(item || "").slice(0, 400)).slice(0, 40)
      : [],
    hasStudioText: Boolean(value.hasStudioText),
    hasYoutubeNotificationsText: Boolean(value.hasYoutubeNotificationsText)
  };
}

function normalizeScanDiagnosis(value, totals) {
  if (
    Number(totals.candidates || 0) > 0 &&
    Number(totals.received || 0) === 0 &&
    Number(totals.unmatched || 0) === 0 &&
    Number(totals.matched || 0) === 0 &&
    Number(totals.queued || 0) === 0 &&
    Number(totals.duplicate || 0) >= Number(totals.candidates || 0)
  ) {
    return {
      severity: "ok",
      code: "already_processed",
      message: "The extension saw A/B finish text that was already processed.",
      action: ""
    };
  }
  return sanitizeScanDiagnosis(value);
}

function sanitizeScanDiagnosis(value) {
  if (!value || typeof value !== "object") return null;
  return {
    severity: String(value.severity || "info").slice(0, 20),
    code: String(value.code || "").slice(0, 80),
    message: String(value.message || "").slice(0, 240),
    action: String(value.action || "").slice(0, 240)
  };
}
