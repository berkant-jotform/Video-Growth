"use client";
import useBrowserMonitoring from "./useBrowserMonitoring";

import { createContext, useContext, useEffect, useMemo, useRef, useState } from "react";
import { reviewActionLabel } from "@/lib/review-outcomes.mjs";
import OutcomePicker from "@/components/OutcomePicker.jsx";
import { LATEST_EXTENSION_VERSION } from "@/lib/app-version.js";
import {
  ArrowRight,
  BellRing,
  Check,
  ChevronDown,
  Clipboard,
  Ellipsis,
  ExternalLink,
  Filter,
  Image,
  Info as InfoIcon,
  RefreshCw,
  Search,
  Square,
  Type,
  X
} from "lucide-react";
import { DetectorDialog } from "@/components/DetectorDialog.jsx";
import { useQueueSync } from "@/components/useQueueSync.js";
import { verificationRefreshAt } from "@/lib/review-session.mjs";
import { Activity, CircleHelp, LayoutGrid, Rows3, Settings2 } from "lucide-react";
import CheckActivity from "./CheckActivity.jsx";
import FinishEvidence from "./FinishEvidence.jsx";
import { evidenceResultLabel, resultSource } from "@/lib/finish-evidence.mjs";
import { refreshWarning, scanAdvice, staleScan } from "@/lib/check-activity.mjs";
import { studioDestination } from "@/lib/studio-url.mjs";
import { StudioPulse, ReviewMetrics } from "@/components/StudioPulse.jsx";
import { channelProof, coverageReceipts } from "@/lib/channel-receipts.mjs";
import AppShell from "@/components/AppShell.jsx";
import { CHANNEL_PRIORITY, canonicalChannelName, compareChannels } from "@/lib/channels.mjs";
import { TEST_DAYS, testDay } from "@/lib/date-only.mjs";
import { readSavedInbox, saveInbox } from "@/lib/saved-inbox.mjs";
import {
  finishSignalSourceName,
  hasFreshConnectorData,
  isStudioFinishSignalSource
} from "@/lib/finish-signal-source.mjs";
import { explicitOutcomeAction } from "@/lib/queue-status.mjs";
import {
  isDetectorActionable as isActionableQueueStatus, matchesDetectorScope,
  createQueueReader, followStudioJob, notificationDelta, runFinishCheckWorkflow, studioReceipt
} from "@/lib/finish-check-workflow.mjs";
import { selectConnectorTarget } from "@/lib/connector-routing.mjs";
import { matchesDetectorSearch } from "@/lib/detector-filters.mjs";
import { countNewToday, HISTORICAL_MANUAL_DAYS, istanbulDay, manualCheckView, matchesFinishWindow } from "@/lib/detector-dates.mjs";
import { reviewChannel, reviewKey, reviewVariants, scopedTests } from "@/lib/review-session.mjs";
import { CaseControls, CaseDecision, CaseFacts, PossibleCard } from "@/components/FinishCase.jsx";
import { caseSaveNotice, resolveFinishCase } from "@/lib/case-review.mjs";
import { pruneChannelFilters } from "@/lib/scan-scope.mjs";
import {
  highestShareDescription,
  resultDisplayLabel
} from "@/lib/result-semantics.mjs";

const SECTION_ORDER = [
  "action_conflict",
  "confirmed_finished",
  "possible_finish",
  "applied_change_observed",
  "past_due_check",
  "uncovered",
  "watching",
  "historical_manual",
  "missing_data"
];

const SECTION_LABELS = {
  action_conflict: "Action Conflict",
  confirmed_finished: "Confirmed Finished",
  possible_finish: "Possible finishes",
  applied_change_observed: "Applied Change Observed",
  past_due_check: "Needs Manual Check",
  historical_manual: `Historical Manual Checks (${HISTORICAL_MANUAL_DAYS}d+)`,
  uncovered: "Needs Signal",
  watching: "Watching",
  needs_review: "Explicit Sheet Finish",
  missing_data: "Missing Data",
  result_logged: "Already Logged in Sheet",
  sheet_marked_done: "Marked Done in Sheet",
  running: "Running"
};

const OTHER_CHANNELS_LABEL = "Other channels";


const CHANNEL_ACCENTS = new Map([
  ["Jotform", "#c5162e"],
  ["AI Agents Podcast", "#6f5cc2"],
  ["AI Agents", "#287d6b"],
  ["Apps", "#2f6f9f"],
  ["Sign", "#9b6a21"]
]);

const DEFAULT_CHANNEL_ACCENTS = ["#697386", "#596d7a", "#6f6a5c", "#70607a", "#5f7464"];
const OPENED_STUDIO_STORAGE_KEY = "youtube-ab-opened-studio-runs";
const COLLAPSED_CHANNELS_STORAGE_KEY = "youtube-ab-collapsed-channels";
const DETECTOR_VIEW_STORAGE_KEY = "youtube-ab-detector-view";
const EXTENSION_RECONNECT_STORAGE_KEY = "youtube-ab-extension-reconnect-attempted";
const SCAN_CHANNELS_STORAGE_KEY = "youtube-ab-scan-channels";
const SCAN_TYPE_STORAGE_KEY = "youtube-ab-scan-type";
const ACTIVE_SCAN_STORAGE_KEY = "youtube-ab-active-scan-id";
const ACTIVE_JOB_STORAGE_KEY = "youtube-ab-active-studio-job";

export default function DetectorPage({ session }) {
  const [runs, setRuns] = useState([]);
  const [unmatchedEvents, setUnmatchedEvents] = useState([]);
  const [connectorStatus, setConnectorStatus] = useState([]);
  const [connectorConfig, setConnectorConfig] = useState({ configured: false, channels: [], watcherTabs: [] });
  const [logos, setLogos] = useState({});
  const [scanTools, setScanTools] = useState(false);
  const [activity, setActivity] = useState(false);
  const [clock, setClock] = useState(() => Date.now());
  useEffect(() => {
    const update = () => { if (!document.hidden) setClock(Date.now()); };
    // Align to the minute so the calendar filters roll over at Istanbul midnight.
    let timer;
    const tick = () => {
      update();
      timer = setTimeout(tick, 60000 - Date.now() % 60000);
    };
    tick();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pageshow", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pageshow", update);
    };
  }, []);
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const [lastRead, setLastRead] = useState(null);
  const [recentResolved, setRecentResolved] = useState({ days: 30, total: 0, channels: {} });
  const [lastScan, setLastScan] = useState(null);
  const [lastSuccessfulScan, setLastSuccessfulScan] = useState(null);
  const [scanProgress, setScanProgress] = useState(null);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [stoppingScan, setStoppingScan] = useState(false);
  const cancelRequestedRef = useRef(false);
  const activeScanIdRef = useRef("");
  const activeConnectorJobIdRef = useRef("");
  const lifetime = useRef(null);
  const queueReader = useRef(null);
  const displayedRuns = useRef(null);
  const scanPosting = useRef(false);
  const checkRunning = useRef(false);
  const quickActionPending = useRef(false);
  const caseRetry = useRef(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [scanInfo, setScanInfo] = useState([]);
  const [selected, setSelected] = useState(null);
  const [modalRun, setModalRun] = useState(null);
  const [modalInitialAction, setModalInitialAction] = useState("");
  const [missedTextModalOpen, setMissedTextModalOpen] = useState(false);
  const [quickSaving, setQuickSaving] = useState("");
  const [manualChannels, setScanChannels] = useState([]);
  const [manualScope, setManualScope] = useState(false);
  const [scanType, setScanType] = useState("all");
  const [refreshThumbnails, setRefreshThumbnails] = useState(false);
  const [detectorView, setDetectorView] = useState("classic");
  const [viewChannel, setViewChannel] = useState("all");
  const [viewType, setViewType] = useState("all");
  const [resultFilter, setResultFilter] = useState("actionable");
  const [finishWindow, setFinishWindow] = useState("all");
  const [retestFilter, setRetestFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedStatus, setAdvancedStatus] = useState("all");
  const [openedStudioRuns, setOpenedStudioRuns] = useState(() => new Set());
  const [collapsedChannels, setCollapsedChannels] = useState(() => new Set());
  const [extensionRequest, setExtensionRequest] = useState({ status: "idle", message: "" });
  const [checkOperation, setCheckOperation] = useState(null);
  const [undoAction, updateUndoAction] = useState(null);
  const scanBusy = scanning || checkOperation?.running;
  const sync = useQueueSync({
    refreshAt: runs.reduce((time, run) => Math.min(time, verificationRefreshAt(run)), Infinity),
    blocked: loading || scanBusy || quickSaving || (selected && selected.queueStatus !== "possible_finish") || modalRun || missedTextModalOpen || undoAction,
    refresh
  });

  useEffect(() => {
    function dismiss(event) {
      if (event.type === "keydown" && event.key !== "Escape") return;
      if (!event.target.closest?.(".advanced-filter") || event.type === "keydown") setAdvancedOpen(false);
      const more = document.querySelector(".command-more-channels[open]");
      if (more && (!more.contains(event.target) || event.type === "keydown")) more.open = false;
    }
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, []);
  function setUndoAction(value) {
    if (value && typeof value !== "function" && (!value.undoToken || value.duplicate)) return;
    updateUndoAction(value);
  }
  const [extensionBridge, setExtensionBridge] = useState({
    status: "checking",
    version: "",
    message: "Checking dashboard extension bridge..."
  });
  const monitoringEnabled = versionAtLeast(extensionBridge.version, "2.1.3");
  const [monitoring, readMonitoring] = useBrowserMonitoring(monitoringEnabled);
  const autoScope = Boolean(monitoring?.primaryId && !manualScope);
  const scanChannels = autoScope ? monitoring.channels : manualChannels;

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    queueReader.current = createQueueReader();
    let jobId = "";
    try {
      activeScanIdRef.current = window.sessionStorage.getItem(ACTIVE_SCAN_STORAGE_KEY) || "";
      jobId = window.sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY) || "";
    } catch {
      activeScanIdRef.current = "";
    }
    if (activeScanIdRef.current) setScanning(true);
    refresh();
    if (jobId) checkStudioOnly(jobId);
    return () => {
      controller.abort();
      queueReader.current.cancel();
      checkRunning.current = false;
    };
  }, []);

  useEffect(() => {
    let bridgeReady = false;
    let cancelled = false;
    let retryTimer = null;
    let probeInterval = null;
    function markReady(version = "") {
      if (cancelled) return;
      bridgeReady = true;
      setExtensionBridge({
        status: "ready",
        version,
        message: version ? `Dashboard bridge ready (v${version}).` : "Dashboard bridge ready."
      });
      try {
        window.sessionStorage.removeItem(EXTENSION_RECONNECT_STORAGE_KEY);
      } catch {}
      setExtensionRequest((current) =>
        current.status === "warn" && (!current.message || isBridgeOfflineMessage(current.message))
          ? { status: "idle", message: "" }
          : current
      );
    }
    function onMessage(event) {
      if (event.source !== window) return;
      const message = event.data || {};
      if (message.source !== "youtube-ab-tests-extension" || message.type !== "bridge-ready") return;
      markReady(message.version || "");
    }
    window.addEventListener("message", onMessage);
    async function probe(attempt = 0) {
      if (cancelled || bridgeReady) return;
      try {
        const response = await requestExtension("ping-extension", { timeoutMs: 1600 });
        if (response?.ok) {
          markReady(response.version || "");
          return;
        }
        if (isExtensionContextInvalidated(response?.error)) {
          recoverInvalidatedExtensionContext();
          return;
        }
      } catch (error) {
        if (isExtensionContextInvalidated(error.message)) {
          recoverInvalidatedExtensionContext();
          return;
        }
      }
      if (attempt < 2) {
        retryTimer = window.setTimeout(() => probe(attempt + 1), 700 + attempt * 500);
        return;
      }
      if (!cancelled && !bridgeReady) {
        setExtensionBridge({
          status: "missing",
          version: "",
          message: "The extension is not connected to this tab. Open the extension popup once; this page will reconnect when the bridge becomes available."
        });
      }
    }
    function onFocus() {
      if (!bridgeReady) probe(0);
    }
    probe(0);
    probeInterval = window.setInterval(() => {
      if (!bridgeReady) probe(0);
    }, 10000);
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      if (retryTimer) window.clearTimeout(retryTimer);
      if (probeInterval) window.clearInterval(probeInterval);
      window.removeEventListener("message", onMessage);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(DETECTOR_VIEW_STORAGE_KEY);
      if (stored === "classic" || stored === "board") setDetectorView(stored);
    } catch {
      setDetectorView("classic");
    }
  }, []);

  useEffect(() => {
    try {
      const storedChannels = JSON.parse(window.localStorage.getItem(SCAN_CHANNELS_STORAGE_KEY) || "[]");
      const storedType = window.localStorage.getItem(SCAN_TYPE_STORAGE_KEY);
      if (Array.isArray(storedChannels)) setScanChannels(storedChannels.filter(Boolean));
      if (["all", "title", "thumbnail"].includes(storedType)) setScanType(storedType);
    } catch {
      setScanChannels([]);
      setScanType("all");
    } finally {
      setPreferencesLoaded(true);
    }
  }, []);

  useEffect(() => {
    try {
      if (!preferencesLoaded) return;
      window.localStorage.setItem(SCAN_CHANNELS_STORAGE_KEY, JSON.stringify(manualChannels));
      window.localStorage.setItem(SCAN_TYPE_STORAGE_KEY, scanType);
    } catch {
      // Scan scope is a personal convenience only.
    }
  }, [manualChannels, scanType, preferencesLoaded]);

  useEffect(() => {
    if (!undoAction || undoAction.busy) return undefined;
    const timer = window.setTimeout(() => setUndoAction(null), 8000);
    return () => window.clearTimeout(timer);
  }, [undoAction]);

  useEffect(() => {
    try {
      window.localStorage.removeItem(OPENED_STUDIO_STORAGE_KEY);
      const stored = window.sessionStorage.getItem(OPENED_STUDIO_STORAGE_KEY);
      if (stored) setOpenedStudioRuns(new Set(JSON.parse(stored)));
    } catch {
      setOpenedStudioRuns(new Set());
    }
  }, []);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(COLLAPSED_CHANNELS_STORAGE_KEY);
      if (stored) setCollapsedChannels(new Set(JSON.parse(stored)));
    } catch {
      setCollapsedChannels(new Set());
    }
  }, []);

  useEffect(() => {
    if (!scanning) return undefined;
    const scanId = activeScanIdRef.current;
    const controller = new AbortController();
    let timer;
    let misses = 0;
    async function poll() {
      if (controller.signal.aborted || activeScanIdRef.current !== scanId) return;
      const result = await pollScanStatus(scanId, controller.signal);
      if (controller.signal.aborted || activeScanIdRef.current !== scanId) return;
      misses = result ? 0 : misses + 1;
      if (!scanPosting.current && ((result && result.status !== "running") || staleScan(result) || misses >= 5)) {
        clearActiveScanId();
        setScanning(false);
        if (!checkRunning.current) setStoppingScan(false);
        if (!result) setError("Scan status could not be verified. Reload to check the queue.");
        else {
          const read = await refresh({ notify: result.status === "ok" });
          if (!checkRunning.current) setCheckOperation(null);
          if (read.ok && result.status === "failed") setError("The server scan failed.");
          if (staleScan(result)) setError("The scan stopped reporting. Check activity before restarting.");
          if (result.status === "cancelled") setNotice("Scan stopped.");
        }
        return;
      }
      timer = window.setTimeout(poll, misses ? 4000 : 1500);
    }
    timer = window.setTimeout(poll, 1000);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [scanning]);

  async function notifyChanges(before, after) {
    if (!before || window.Notification?.permission !== "granted") return;
    try {
      const response = await fetch("/api/notification-profiles", { cache: "no-store", signal: lifetime.current.signal });
      if (!response.ok) return;
      const data = await response.json();
      if (!data.ok || lifetime.current.signal.aborted) return;
      const changes = notificationDelta(before, after, data.profiles || [], session?.actorName);
      const count = changes.filter((run) => displayedRuns.current?.some((item) =>
        reviewKey(item) === reviewKey(run) && item.queueStatus === run.queueStatus
      )).length;
      if (count) notifyBrowser("YouTube A/B Tests", count + (count === 1 ? " new item needs review." : " new items need review."));
    } catch {
      // Browser settings and profile lookups must not change a committed scan's outcome.
    }
  }

  async function refresh({ notify = false, background = false } = {}) {
    if (lifetime.current?.signal.aborted) return { ok: false, cancelled: true };
    if (!background) {
      setLoading(true);
      setError("");
    }
    const result = await queueReader.current.read(async (signal) => {
      const options = { cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]) };
      const [queueResponse, statusResponse] = await Promise.all([
        fetch("/api/queue", options),
        fetch("/api/status", options)
      ]);
      const queue = await queueResponse.json();
      const status = await statusResponse.json();
      if (!queueResponse.ok || !queue.ok || !Array.isArray(queue.runs)) throw new Error(queue.error || "Queue failed.");
      if (!statusResponse.ok || !status.ok || status.authenticated === false || status.databaseError) {
        throw new Error(status.error || "Could not verify dashboard status.");
      }
      return { ...queue, status };
    }, (queue) => {
      const before = displayedRuns.current;
      displayedRuns.current = Object.assign([...queue.runs], { revision: queue.queueRevision });
      setRuns(queue.runs);
      setSelected(current => current?.caseId
        ? queue.runs.find(item => item.caseId === current.caseId) || null : current);
      setUnmatchedEvents(queue.unmatchedEvents || []);
      setConnectorStatus(queue.connectorStatus || []);
      setConnectorConfig(queue.status.connector || { configured: false, channels: [], watcherTabs: [] });
      setLogos(queue.channelLogos || {});
      setLastRead(new Date());
      sync.published(queue.stamp);
      setRecentResolved(queue.recentResolved || { days: 30, total: 0, channels: {} });
      void saveInbox(queue);
      setLastSuccessfulScan(queue.status.lastSuccessfulScan || null);
      if (!activeScanIdRef.current || (queue.status.lastScan?.scanId === activeScanIdRef.current &&
          queue.status.lastScan.status !== "running")) {
        setLastScan(queue.status.lastScan || null);
        setScanProgress(queue.status.lastScan?.progress || null);
      }
      if (notify) void notifyChanges(before, queue.runs);
    });
    if (!result.cancelled) {
      const saved = !result.ok && !displayedRuns.current ? await readSavedInbox() : null;
      if (saved) {
        setRuns(saved.runs);
        setLogos(saved.channelLogos || {});
        setLastRead(new Date(saved.savedAt));
      }
      if (!result.ok && !background) setError(result.error + (saved?.note || " Displayed results may be stale."));
      setLoading(false);
    }
    return result;
  }

  async function pollScanStatus(scanId, signal) {
    try {
      const response = await fetch("/api/scan/progress?scanId=" + encodeURIComponent(scanId), {
        cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(10000)])
      });
      const payload = await response.json();
      const scan = payload.scan;
      if (!response.ok || !payload.ok || !scan?.status || scan.scanId !== scanId ||
          signal.aborted || activeScanIdRef.current !== scanId) return null;
      if (scan.status === "running" && cancelRequestedRef.current && scan.progress?.stage !== "cancel_requested") return scan;
      setLastScan((previous) => previous?.scanId === scanId ? { ...previous, ...scan } : scan);
      setScanProgress(scan.progress || null);
      if (scan.progress?.stage === "cancel_requested") setStoppingScan(true);
      return scan;
    } catch {
      return null;
    }
  }

  function rememberActiveScanId(scanId) {
    activeScanIdRef.current = scanId;
    try {
      window.sessionStorage.setItem(ACTIVE_SCAN_STORAGE_KEY, scanId);
    } catch {}
  }

  function clearActiveScanId() {
    activeScanIdRef.current = "";
    try {
      window.sessionStorage.removeItem(ACTIVE_SCAN_STORAGE_KEY);
    } catch {}
  }

  function setViewMode(value) {
    setDetectorView(value);
    try {
      window.localStorage.setItem(DETECTOR_VIEW_STORAGE_KEY, value);
    } catch {
      // View mode is personal presentation state only.
    }
  }

  async function liveScope() {
    if (manualScope || !monitoringEnabled) return null;
    const current = await readMonitoring();
    if (current.scopeError) throw new Error(current.scopeError);
    if (!current.primaryId && autoScope) throw new Error("Your primary channel changed. Check the selected scope and retry.");
    if (!current.primaryId) return null;
    if (current.missingPrimary || !current.channels.length) throw new Error("Choose a valid primary channel in Extension settings.");
    return current;
  }

  async function checkForFinishedTests({ channels: requested, testType: requestedType = scanType, full = false } = {}) {
    if (activeScanIdRef.current || checkRunning.current) return;
    if (activeConnectorJobIdRef.current) {
      if (full) setNotice("Resuming the previous Studio check. Run Full refresh again when it finishes.");
      return checkStudioOnly(activeConnectorJobIdRef.current);
    }
    checkRunning.current = true;
    cancelRequestedRef.current = false;
    setStoppingScan(false);
    setError("");
    try {
      // An empty channel list means every configured channel on both endpoints.
      const personal = full || requested ? null : await liveScope();
      const channels = full ? [] : requested || personal?.channels || manualChannels;
      const testType = full ? "all" : requestedType;
      const outcome = await runFinishCheckWorkflow({
        initialRuns: displayedRuns.current, channels, testType,
        checkSignals: (onProgress) => sendExtensionCommand("check-studio-now", { quiet: true, onProgress, channels, testType, personal }),
        refreshQueue: (onDashboardRead) => runScanRequest({
          onDashboardRead, channels, testType, refreshThumbnails: full && refreshThumbnails,
          label: full ? "full refresh" : "selected scope"
        }),
        refreshDashboard: () => refresh({ notify: true }),
        publishStudio: full && refreshThumbnails ? () => refresh({ notify: true, background: true }) : undefined,
        onStage: stage => setCheckOperation({ ...stage, channels, testType }),
        shouldStop: () => cancelRequestedRef.current || lifetime.current.signal.aborted
      });
      if (!outcome.refreshResult?.detached && !lifetime.current.signal.aborted) {
        notifyCheck(outcome.operation, outcome.refreshResult?.payload?.warnings?.length);
      }
    } catch (error) {
      setError(error.message);
    } finally {
      checkRunning.current = false;
      setStoppingScan(false);
    }
  }

  function scanChannelNow(channels) {
    if (!channels.length || activeScanIdRef.current || checkRunning.current) return;
    window.scrollTo({ top:0, behavior:window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
    return checkForFinishedTests({ channels, testType: "all" });
  }

  async function runScanRequest({ channel = "all", channels = [], testType = "all", refreshThumbnails = false, label = "", onDashboardRead } = {}) {
    if (cancelRequestedRef.current) {
      return { ok: false, cancelled: true, message: "Check stopped before the queue scan began." };
    }
    const selectedChannels = channels.length ? channels : channel !== "all" ? [channel] : [];
    const scoped = {
      channel: selectedChannels.length === 1 ? selectedChannels[0] : "all",
      channels: selectedChannels,
      testType: testType !== "all" ? testType : "all",
      refreshThumbnails
    };
    const scopedText = [
      selectedChannels.length ? selectedChannels.join(", ") : "",
      scoped.testType !== "all" ? `${titleCase(scoped.testType)} tests` : ""
    ].filter(Boolean).join(" · ");
    const previousLastScan = lastScan;
    const optimisticStartedAt = new Date().toISOString();
    const requestedScanId = globalThis.crypto?.randomUUID?.() || `scan-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    rememberActiveScanId(requestedScanId);
    scanPosting.current = true;
    let detached = false;
    setScanning(true);
    setError("");
    setNotice("");
    setScanInfo([]);
    setLastScan({
      scanId: requestedScanId,
      startedAt: optimisticStartedAt,
      completedAt: null,
      status: "running",
      actorName: session?.actorName || "Reviewer"
    });
    setScanProgress({
      stage: "starting",
      label: "Starting scan",
      detail: scopedText
        ? `Scanning only ${scopedText}.`
        : refreshThumbnails
          ? "Running a full refresh and rebuilding thumbnail previews."
          : `Running ${label || "scan"} without rebuilding thumbnail previews.`,
      percent: 2,
      counts: {}
    });
    try {
      const response = await fetch("/api/scan", {
        method: "POST",
        signal: lifetime.current.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...scoped, scanId: requestedScanId })
      });
      const payload = await response.json();
      if (payload.cancelled) {
        setNotice(payload.message || "Scan stopped safely. The existing queue remains available.");
        setScanInfo([]);
        await refresh();
        return { ok: false, cancelled: true, payload };
      }
      if (!response.ok || !payload.ok) {
        setError(response.status === 409 ? payload.error || "Another scan is running." :
          response.status === 401 ? "Sign in again to run a check." :
          scanAdvice([payload.error])[0].fix);
        setLastScan(payload.activeScan || previousLastScan);
        return { ok: false, error: payload.error || "Scan failed." };
      }
      if (payload.warnings?.length) {
        setNotice(refreshWarning(payload.warnings));
      }
      if (payload.notices?.length) {
        setScanInfo(payload.notices);
      }
      onDashboardRead?.();
      const read = await refresh({ notify: true });
      return { ...read, committed: true, payload };
    } catch (err) {
      // A lost HTTP response is not evidence that the server stopped this scan.
      detached = true;
      setError("Scan response lost. Checking server progress.");
      return { ok: false, error: err.message, detached: true };
    } finally {
      scanPosting.current = false;
      if (!detached && !lifetime.current.signal.aborted) {
        setScanning(false);
        if (!checkRunning.current) setStoppingScan(false);
        clearActiveScanId();
      }
    }
  }

  async function cancelJob(jobId) {
    const response = await fetch("/api/connector/jobs", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jobId }),
      signal: AbortSignal.timeout(10000)
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok || payload.job?.jobId !== jobId ||
        !["cancel_requested", "cancelled", "completed", "partial", "failed"].includes(payload.job.status)) {
      throw new Error(payload.error || "Studio stop was not confirmed.");
    }
  }

  async function cancelScan(scanId) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (activeScanIdRef.current !== scanId) return;
      const response = await fetch("/api/scan/cancel", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scanId }),
        signal: AbortSignal.timeout(10000)
      });
      const payload = await response.json();
      if (activeScanIdRef.current !== scanId) return;
      if (response.ok && payload.ok && payload.scan?.scanId === scanId) {
        if (!payload.alreadyFinished) setScanProgress(payload.scan.progress);
        return;
      }
      if (response.status !== 404 || attempt === 7) throw new Error(payload.error || "Scan stop was not confirmed.");
      await new Promise((resolve) => window.setTimeout(resolve, 250));
    }
  }

  async function stopChecking() {
    if ((!scanning && !checkRunning.current) || stoppingScan) return;
    cancelRequestedRef.current = true;
    setStoppingScan(true);
    setError("");
    setCheckOperation((current) => current?.running
      ? { ...current, message: "Stop requested. Waiting for confirmation..." }
      : current);
    const jobId = activeConnectorJobIdRef.current;
    const scanId = activeScanIdRef.current;
    const results = await Promise.allSettled([jobId && cancelJob(jobId), scanId && cancelScan(scanId)]);
    const failures = results.filter((result, index) => result.status === "rejected" &&
      (index === 0 ? jobId === activeConnectorJobIdRef.current : scanId === activeScanIdRef.current));
    if (failures.length) {
      setStoppingScan(false);
      setError(failures.map((result) => result.reason.message).join(" ") + " Retry Stop or check progress.");
    }
  }

  async function checkStudioOnly(resumeId = "") {
    if (checkRunning.current || (!resumeId && activeScanIdRef.current)) return;
    resumeId ||= activeConnectorJobIdRef.current;
    const signal = lifetime.current.signal;
    checkRunning.current = true;
    cancelRequestedRef.current = false;
    try {
      const outcome = await runFinishCheckWorkflow({
        checkSignals: async (onProgress) => {
          const personal = resumeId ? null : await liveScope();
          return sendExtensionCommand("check-studio-now", { quiet: true, resumeId, onProgress, personal, channels: personal?.channels || manualChannels });
        },
        refreshQueue: () => refresh({ notify: true }),
        onStage: (stage) => { if (!signal.aborted) setCheckOperation(stage); },
        shouldStop: () => signal.aborted || cancelRequestedRef.current
      });
      if (!signal.aborted) notifyCheck(outcome.operation);
    } finally {
      if (!signal.aborted) {
        checkRunning.current = false;
        if (!activeScanIdRef.current) setStoppingScan(false);
      }
    }
  }

  async function followConnector(jobId, onProgress, signal, resumeId) {
    activeConnectorJobIdRef.current = jobId;
    try {
      window.sessionStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
    } catch {}
    // Stop may have arrived while the POST was still allocating the job.
    if (cancelRequestedRef.current) {
      try {
        await cancelJob(jobId);
      } catch (error) {
        setStoppingScan(false);
        setError(error.message + " Retry Stop.");
      }
    } else if (!resumeId && versionAtLeast(extensionBridge?.version, "1.0.0")) {
      void requestExtension("run-scan-job", { timeoutMs: 5000, payload: { jobId } }).catch(() => {});
    }
    const result = await followStudioJob({
      jobId, signal, onProgress,
      wait: (ms) => new Promise((resolve) => window.setTimeout(resolve, ms)),
      read: async (id) => {
        const response = await fetch("/api/connector/jobs?jobId=" + encodeURIComponent(id), {
          cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(12000)])
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || !payload.ok) {
          throw Object.assign(new Error(payload.error || "Could not read Studio job."), { status: response.status });
        }
        return payload.job;
      }
    });
    if (!signal.aborted) {
      activeConnectorJobIdRef.current = "";
      try {
        window.sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
      } catch {}
    }
    return result;
  }

  async function sendExtensionCommand(type, { quiet = false, resumeId = "", onProgress, channels = scanChannels, testType = scanType, personal } = {}) {
    const checking = type === "check-studio-now";
    if (checking && !quiet) return checkStudioOnly();
    const signal = lifetime.current.signal;
    setExtensionRequest({ status: "running", message: extensionCommandLoadingText(type) });
    try {
      const scopeChannels = checking ? channels : [];
      if (checking && (resumeId || connectorSupportsDurableJobs(extensionBridge, connectorStatus))) {
        const jobId = resumeId || (await createConnectorJob(scopeChannels, testType, personal))?.jobId;
        if (!jobId) throw new Error("Studio did not return a job ID.");
        if (signal.aborted) return { ok: false, cancelled: true };
        const result = await followConnector(jobId, onProgress, signal, resumeId);
        if (!signal.aborted) setExtensionRequest({ status: result.ok ? "ok" : "warn", message: result.message });
        return result;
      }
      const response = await requestExtension(type, {
        timeoutMs: 12000,
        payload: { channels: scopeChannels, testType }
      });
      if (checking) {
        const receipt = studioReceipt({ ...response, channels: scopeChannels, status: response.status || "completed" });
        setExtensionRequest({ status: receipt.ok ? "ok" : "warn", message: receipt.message });
        return receipt;
      }
      if (!response?.ok) throw new Error(response?.error || "Extension did not complete the request.");
      setExtensionBridge((current) => ({
        status: "ready",
        version: current.version || connectorConfig?.latestExtensionVersion || "",
        message: "Website controls are connected to the extension."
      }));
      const message = type === "open-notification-page"
        ? response.reused ? "YouTube home is already open for bell checks." : "YouTube home opened for automatic bell checks."
        : "Miss report sent with the latest scan diagnostics.";
      setExtensionRequest({ status: "ok", message });
      return { ok: true, response, message };
    } catch (err) {
      if (signal.aborted) return { ok: false, cancelled: true };
      if (checking && activeConnectorJobIdRef.current) {
        const missing = err.status === 404;
        if (missing) {
          activeConnectorJobIdRef.current = "";
          try { window.sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY); } catch {}
        }
        const message = missing ? "Studio job not found. Run a new check." :
          "Studio job status unavailable. It may still be running. Reload to reconnect.";
        setExtensionRequest({ status: "warn", message });
        return { ok: false, status: "unverified", message };
      }
      if (isExtensionContextInvalidated(err.message)) recoverInvalidatedExtensionContext();
      else {
        if (isBridgeOfflineMessage(err.message)) {
          setExtensionBridge({ status: "missing", version: "", message: "Website controls could not reach the extension." });
        }
        setExtensionRequest({ status: "warn", message: err.message || "Extension request failed." });
      }
      return { ok: false, error: err.message || "Extension request failed." };
    }
  }

  async function createConnectorJob(channels, testType, personal) {
    const targetConnectorId = personal?.connectorId || selectConnectorTarget(connectorStatus, channels);
    const response = await fetch("/api/connector/jobs", {
      method: "POST",
      signal: AbortSignal.timeout(20000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ channels, testType, mode: personal ? "monitoring" : "notifications", targetConnectorId })
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not queue the browser check.");
    return payload.job;
  }

  function recoverInvalidatedExtensionContext() {
    const message = "Extension was updated or reloaded. Open its popup once to reconnect website controls; background scans remain safe.";
    setExtensionBridge({
      status: "missing",
      version: "",
      message
    });
    setExtensionRequest({ status: "warn", message });
    try {
      window.sessionStorage.removeItem(EXTENSION_RECONNECT_STORAGE_KEY);
    } catch {}
  }

  function toggleScanChannel(channel) {
    setManualScope(true);
    if (channel === "all") {
      setScanChannels([]);
      return;
    }
    if (autoScope) return setScanChannels([channel]);
    if (monitoring?.primaryId && manualChannels.length === 1 && manualChannels[0] === channel) {
      setManualScope(false);
      return;
    }
    setScanChannels(current => current.includes(channel)
      ? current.filter(item => item !== channel) : [...current, channel]);
  }

  async function ignoreRun(run) {
    if (!run?.testRunId) return;
    setQuickSaving(`${run.testRunId}:IGNORE`);
    setError("");
    const targetType = run.unregistered ? "finish_event" : "test_run";
    const targetId = run.unregistered ? run.finishEventId : run.testRunId;
    try {
      const response = await fetch("/api/resolutions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetType,
          targetId,
          operationId: crypto.randomUUID(),
          action: "ignore",
          metadata: { queueStatus: run.queueStatus, videoId: run.videoId, unregistered: Boolean(run.unregistered) }
        })
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not ignore item.");
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setQuickSaving("");
    }
  }

  async function ignoreEvent(event) {
    if (!event?.eventId) return;
    setError("");
    try {
      const response = await fetch("/api/resolutions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetType: "finish_event",
          targetId: event.eventId,
          operationId: crypto.randomUUID(),
          action: "ignore",
          metadata: { videoId: event.videoId, source: event.source }
        })
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not ignore signal.");
      await refresh();
    } catch (err) {
      setError(err.message);
    }
  }

  async function matchEvent(event, testRunId) {
    if (!event?.eventId || !testRunId) return;
    setError("");
    try {
      const response = await fetch("/api/resolutions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetType: "finish_event",
          targetId: event.eventId,
          operationId: crypto.randomUUID(),
          action: "match",
          testRunId,
          metadata: { videoId: event.videoId, source: event.source }
        })
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not match signal.");
      await refresh();
    } catch (err) {
      setError(err.message);
    }
  }

  async function matchUnregisteredRun(run, suggestion) {
    if (!run?.finishEventId || !suggestion?.testRunId) return;
    setQuickSaving(`${run.testRunId}:MATCH`);
    setError("");
    try {
      const response = await fetch("/api/resolutions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          targetType: "finish_event",
          targetId: run.finishEventId,
          operationId: crypto.randomUUID(),
          action: "match",
          testRunId: suggestion.testRunId,
          metadata: { videoId: run.videoId, source: run.finishEventSource, acceptedSuggestion: suggestion }
        })
      });
      const payload = await response.json();
      if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not accept match.");
      setSelected(null);
      await refresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setQuickSaving("");
    }
  }

  async function importMissedNotificationText(text) {
    const scopedChannels = scanChannels.length
      ? scanChannels
      : viewChannel !== "all"
        ? [viewChannel]
        : [];
    const response = await fetch("/api/finish-signals/import-text", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        channelScope: scopedChannels,
        testTypeScope: scanType
      })
    });
    const payload = await response.json();
    if (!response.ok || !payload.ok) throw new Error(payload.error || "Could not import notification text.");
    await refresh();
    return payload;
  }

  async function resolveCase(run, action, changes) {
    if (quickActionPending.current) return;
    quickActionPending.current = true;
    setQuickSaving(`case:${run.caseId}`);
    setError("");
    setNotice("");
    setUndoAction(null);
    try {
      const receipt = await resolveFinishCase(run, action, changes, caseRetry);
      setSelected(null);
      setUndoAction({ ...receipt, run });
      const read = await refresh();
      setNotice(caseSaveNotice(run, action, changes, read.runs));
    } catch (err) {
      if (err.stale) {
        setSelected(null);
        await refresh();
      }
      setError(err.message);
      throw err;
    } finally {
      quickActionPending.current = false;
      setQuickSaving("");
    }
  }

  async function quickComplete(run, action) {
    if (run.queueStatus === "possible_finish") return;
    if (quickActionPending.current) return;
    if (requiresRetestConfirmation(run)) {
      setModalInitialAction(action);
      setModalRun(run);
      return;
    }
    try {
      await saveAction(run, action, false);
    } catch (err) {
      setError(err.message);
    }
  }

  async function saveAction(run, action, retestConfirmed) {
    if (quickActionPending.current) throw new Error("Another review action is in progress.");
    quickActionPending.current = true;
    setQuickSaving(`${run.testRunId}:${action}`);
    setError("");
    setNotice("");
    setUndoAction(null);
    try {
      const response = await fetch("/api/actions/complete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          testRunId: run.testRunId,
          action,
          expectedActionId: run.latestActionId || run.currentActionId || "",
          operationId: crypto.randomUUID(),
          retestConfirmed,
          replacePrevious: run.queueStatus === "action_conflict"
        })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        if (response.status === 409 || response.status === 404) {
          setModalRun(null);
          setModalInitialAction("");
          await refresh();
          setError(payload.error || "This item changed. Review the refreshed queue.");
          return;
        }
        throw new Error(payload.error || "Could not verify the save. Check History.");
      }
      const standalone = run.testRunId.startsWith("finish_event:");
      if (payload.test?.testRunId !== run.testRunId || (!payload.duplicate &&
          (!payload.undoToken || !(standalone ? payload.resolutionId : payload.actionId)))) {
        throw new Error("Could not verify the save receipt. Check History.");
      }
      if (!payload.duplicate) {
        setUndoAction({
          actionId: standalone ? "" : payload.actionId, resolutionId: standalone ? payload.resolutionId : "",
          undoToken: payload.undoToken, run, action, label: actionLabel(action)
        });
      }
      const read = await refresh();
      if (payload.conflict || read.runs?.some((item) => item.queueStatus === "action_conflict" && reviewKey(item) === reviewKey(run))) {
        setNotice("The saved decision still conflicts with the recorded result.");
      } else if (payload.duplicate) {
        setNotice("This decision was already recorded.");
      } else if (read.ok && payload.corrected) {
        setNotice(`Conflict resolved. ${actionLabel(action)} now replaces the previous recorded decision.`);
      }
    } finally {
      quickActionPending.current = false;
      setQuickSaving("");
    }
  }

  async function undoCompletedAction() {
    if (quickActionPending.current || !undoAction?.undoToken || undoAction.busy || (!undoAction.actionId && !undoAction.resolutionId)) return;
    quickActionPending.current = true;
    const current = undoAction;
    setUndoAction((value) => value ? { ...value, busy: true } : value);
    try {
      const response = await fetch("/api/actions/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ actionId: current.actionId, resolutionId: current.resolutionId, undoToken: current.undoToken })
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.ok) {
        if (response.status === 409) await refresh();
        throw new Error(payload.error || "Could not undo action.");
      }
      if (current.resolutionId ? payload.resolutionId !== current.resolutionId : payload.actionId !== current.actionId) {
        throw new Error("Could not verify the undo receipt. Check History.");
      }
      setNotice(`${current.label} was undone.`);
      await refresh();
    } catch (err) {
      setError(err.message || "Could not undo action.");
    } finally {
      quickActionPending.current = false;
      setUndoAction((value) => value?.undoToken === current.undoToken ? null : value);
    }
  }

  function markStudioOpened(run) {
    if (!run?.testRunId) return;
    setOpenedStudioRuns((current) => {
      const next = new Set(current);
      next.add(run.testRunId);
      try {
        window.sessionStorage.setItem(OPENED_STUDIO_STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // Session visual state is helpful but non-critical.
      }
      return next;
    });
  }

  function toggleChannelCollapsed(channelName) {
    setCollapsedChannels((current) => {
      const next = new Set(current);
      if (next.has(channelName)) {
        next.delete(channelName);
      } else {
        next.add(channelName);
      }
      try {
        window.localStorage.setItem(COLLAPSED_CHANNELS_STORAGE_KEY, JSON.stringify(Array.from(next)));
      } catch {
        // Accordion state is local presentation only.
      }
      return next;
    });
  }

  const channels = useMemo(
    () => [
      "all",
      ...Array.from(new Set([
        ...(connectorConfig?.channels || []).map(displayChannel),
        ...(connectorConfig?.watcherTabs || []).map((tab) => displayChannel(tab.label)),
        ...runs.map((run) => displayChannel(run))
      ].filter(Boolean))).sort(compareChannels)
    ],
    [runs, connectorConfig]
  );

  useEffect(() => {
    if (!displayedRuns.current) return;
    setScanChannels((current) => {
      const next = pruneChannelFilters(current, channels);
      return next.length === current.length && next.every((item, index) => item === current[index]) ? current : next;
    });
    if (viewChannel !== "all" && !channels.includes(viewChannel)) setViewChannel("all");
  }, [channels, viewChannel]);

  const [chances, setChances] = useState({});
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/worth-testing", { cache: "no-store", signal: controller.signal })
      .then(response => response.ok ? response.json() : null)
      .then(payload => setChances(payload?.videos || {})).catch(() => {});
    return () => controller.abort();
  }, []);

  const today = istanbulDay(clock);
  const activeTests = useMemo(() => scopedTests(runs), [runs]);
  const scopedRuns = useMemo(() => viewChannel === "all" && viewType === "all"
    ? activeTests
    : scopedTests(runs, { channel: viewChannel, testType: viewType }),
  [runs, activeTests, viewChannel, viewType]);
  const filtered = useMemo(() => {
    return scopedRuns.filter((run) => {
      if (!matchesQueueView(run, resultFilter, today)) return false;
      if (!matchesFinishWindow(run, finishWindow, today)) return false;
      if (retestFilter === "only" && !run.possibleRetest) return false;
      if (retestFilter === "hide" && run.possibleRetest) return false;
      if (advancedStatus !== "all" && queueSection(run, today) !== advancedStatus) return false;
      if (!matchesDetectorSearch(run, displayChannel(run), search)) return false;
      return true;
    });
  }, [scopedRuns, resultFilter, finishWindow, today, retestFilter, advancedStatus, search]);
  const activeViewFilterCount = [
    viewChannel !== "all",
    viewType !== "all",
    resultFilter !== "actionable",
    finishWindow !== "all",
    retestFilter !== "all",
    advancedStatus !== "all",
    Boolean(search.trim())
  ].filter(Boolean).length;
  const allActionableRuns = activeTests.filter((run) => isActionableQueueStatus(run.queueStatus));
  const selectedChannelHasNoActionableWork =
    viewChannel !== "all" &&
    resultFilter === "actionable" &&
    activeViewFilterCount === 1 &&
    !scopedRuns.some((run) => isActionableQueueStatus(run.queueStatus));
  const selectedChannelResolved = viewChannel === "all"
    ? null
    : recentResolved.channels?.[viewChannel] || null;

  function clearViewFilters() {
    setViewChannel("all");
    setViewType("all");
    setResultFilter("actionable");
    setFinishWindow("all");
    setRetestFilter("all");
    setAdvancedStatus("all");
    setSearch("");
    setAdvancedOpen(false);
  }

  const grouped = useMemo(
    () => groupRuns(filtered, { groupOtherChannels: viewChannel === "all", today }),
    [filtered, viewChannel, today]
  );
  const primaryScanChannels = channels.filter((item) => item === "all" || isPrimaryScanChannel(item));
  const extraScanChannels = channels.filter((item) => item !== "all" && !isPrimaryScanChannel(item));
  const coveredChannels = coverageChannelNames({connectorConfig, runs: [], selectedChannels: scanChannels});
  const checkedChannels = checkOperation?.channels
    ? coverageChannelNames({ connectorConfig, runs: [], selectedChannels: checkOperation.channels })
    : coveredChannels;
  const recentPassiveStudioData = hasFreshConnectorData(connectorStatus, checkedChannels, clock, undefined, checkOperation?.testType || scanType);
  const failedScan = lastScan?.status === "failed" || staleScan(lastScan, clock);
  const needsUpdate = connectorStatus.some(d=>d.active && isOlderVersion(d.version,LATEST_EXTENSION_VERSION)) &&
    !connectorStatus.some(d=>d.active && !isOlderVersion(d.version,LATEST_EXTENSION_VERSION));
  const attention = failedScan || needsUpdate || lastScan?.warnings?.length || checkOperation?.extension === "warn" && !checkOperation.stopped;
  const firstLoad = loading && !lastRead;

  return (
    <Chances.Provider value={chances}>
    <AppShell session={session} active="detector">
      <main className="workspace detector-workspace">
        <section className="detector-command-center">
          <header className="detector-command-header">
            <div className="detector-heading">
              <h2>Finish inbox</h2>
              <span className="inbox-subtitle">{firstLoad ? "Loading queue" : !lastRead ? "Queue unavailable" : activeTests.length + " active overall · " + countNewToday(activeTests, today) + " confirmed today and pending (Istanbul)"}</span>
            </div>
            <div className="detector-command-meta">
              <DetectorHealthIndicators
                failedScan={failedScan}
                lastSuccessfulScan={lastSuccessfulScan}
                connectorStatus={connectorStatus}
                connectorConfigured={connectorConfig?.configured}
              />
              <button type="button" className={"activity-open"+(attention?" attention":"")} onClick={()=>setActivity(true)} aria-haspopup="dialog">
                <Activity size={16}/>Activity
              </button>
              <div className="detector-view-toggle segmented" role="group" aria-label="Detector view">
                <button className={detectorView === "classic" ? "active" : ""} aria-pressed={detectorView === "classic"} onClick={() => setViewMode("classic")} type="button"><LayoutGrid size={15}/>Classic</button>
                <button className={detectorView === "board" ? "active" : ""} aria-pressed={detectorView === "board"} onClick={() => setViewMode("board")} type="button"><Rows3 size={16}/>Channel Board</button>
              </div>
            </div>
          </header>
          <div className="daily-command-strip">
            <div className="scan-channel-control command-channel-control">
              <span className="filter-label">Scan channels</span>
              <div className="command-channel-row">
                <div className="scan-channel-chips" role="group" aria-label="Scan channels">
                  {monitoring?.primaryId && <button type="button" aria-pressed={autoScope} disabled={scanBusy}
                    title="Primary channel and open Studio tabs" className={autoScope ? "active" : ""}
                    onClick={() => setManualScope(false)}>Auto</button>}
                  {primaryScanChannels.map((item) => {
                    const active = item === "all" ? !autoScope && scanChannels.length === 0 : scanChannels.includes(item);
                    return <button key={item} type="button" aria-pressed={active} disabled={scanBusy} className={active ? "active" : ""} style={scanChipStyle(item)} onClick={() => toggleScanChannel(item)}>
                      {item === "all" ? "All" : <>
                        <ChannelAvatar channel={item} logoUrl={logos[item] || runs.find(r => displayChannel(r) === item && r.youtubeChannelThumbnailUrl)?.youtubeChannelThumbnailUrl} />
                        {item}{active && <Check size={14}/>}
                      </>}
                    </button>;
                  })}
                </div>
                {extraScanChannels.length ? (
                  <details className="more-scan-channels command-more-channels">
                    <summary>More <ChevronDown size={13}/>{scanChannels.some(c => extraScanChannels.includes(c)) ? " (" + scanChannels.filter(c => extraScanChannels.includes(c)).length + ")" : ""}</summary>
                    <div className="scan-channel-chips compact" role="group" aria-label="More scan channels">
                      {extraScanChannels.map((item) => <button disabled={scanBusy} aria-pressed={scanChannels.includes(item)} key={item} type="button" className={scanChannels.includes(item) ? "active" : ""} style={scanChipStyle(item)} onClick={() => toggleScanChannel(item)}>{item}</button>)}
                    </div>
                  </details>
                ) : null}
              </div>
            </div>
            <div className="filter-control scan-type-control command-type-control">
              <span className="filter-label">Test type</span>
              <div className="segmented" role="group" aria-label="Scan type">
                {["all", "title", "thumbnail"].map((item) => <button key={item} aria-pressed={scanType === item} disabled={scanBusy} className={scanType === item ? "active" : ""} onClick={() => setScanType(item)} type="button">{item === "all" ? "All" : titleCase(item)}</button>)}
              </div>
            </div>
            <div className="check-actions">
            {scanBusy ? (
              <button className="secondary-button primary-check-button stop-check-button" onClick={stopChecking} disabled={stoppingScan}>
                <Square size={15} />
                {stoppingScan ? "Stopping safely" : "Stop check"}
              </button>
            ) : (
              <button className="primary-button primary-check-button" title={scanScopeSummary(scanChannels, scanType)} disabled={firstLoad || (autoScope && monitoring.missingPrimary)} onClick={() => checkForFinishedTests()}>
                <BellRing size={18} />
                Check now
              </button>
            )}
              <button className="icon-button scan-tools-trigger" aria-label="Scan tools and diagnostics" title="Scan tools and diagnostics" onClick={() => setScanTools(true)}><Settings2 size={18}/></button>
            </div>
          </div>
          <div className="command-footer">
            {autoScope && (monitoring.scopeError || monitoring.missingPrimary) && <div className="sync-delay" role="alert">
              {monitoring.scopeError || "Primary channel removed."} <a href="/extension">Check channels</a> or select a channel manually.
            </div>}
            <StudioPulse runs={activeTests} devices={connectorStatus} loading={loading} watchers={connectorConfig?.watcherTabs || []}
              channels={coveredChannels} type={scanType} />
            {sync.delayed && <div className="sync-delay" role="status">Live queue updates delayed. <button disabled={loading} onClick={() => refresh()}>Reconnect</button></div>}
            {needsUpdate && <div className="sync-delay" role="status">Extension {LATEST_EXTENSION_VERSION} also checks the Studio page of tests that reached two weeks without a bell message. <a href="/extension">Update extension</a></div>}
            {failedScan && !scanBusy && <div className="sync-delay" role="alert">Latest refresh {lastScan?.status === "failed" ? "failed" : "stopped reporting"}. Earlier results may be stale. <button onClick={()=>setActivity(true)}>See what happened</button></div>}
            {checkOperation ? <UnifiedCheckStatus operation={checkOperation} recentPassiveStudioData={recentPassiveStudioData} /> : null}
          </div>
        </section>

        {scanning ? <ScanProgress scan={lastScan} lastSuccessfulScan={lastSuccessfulScan} progress={scanProgress} scanning stopping={stoppingScan} /> : null}

        <section className="review-queue-panel">
          <ReviewMetrics channel={viewChannel} testType={viewType} runs={scopedRuns} today={today} matchesView={matchesQueueView}
            selected={resultFilter} loading={loading && !runs.length}
            select={filter => { clearViewFilters(); setViewChannel(viewChannel); setViewType(viewType); setResultFilter(filter); }} />
          <QueueTrustState operation={checkOperation} scan={lastSuccessfulScan || lastScan} recentPassiveStudioData={recentPassiveStudioData} />

        <section className="filters" aria-label="View filters">
          <label>
            View channel
            <select value={viewChannel} onChange={(event) => setViewChannel(event.target.value)}>
              {channels.map((item) => (
                <option key={item} value={item}>
                  {item === "all" ? "All channels" : item}
                </option>
              ))}
            </select>
          </label>
          <div className="filter-control test-type-control">
            <span className="filter-label">View type</span>
            <div className="segmented" role="group" aria-label="View type">
              {["all", "title", "thumbnail", "unknown"].map((item) => (
                <button
                  aria-pressed={viewType === item}
                  key={item}
                  className={viewType === item ? "active" : ""}
                  onClick={() => setViewType(item)}
                  type="button"
                >
                  {item === "all" ? "All" : titleCase(item)}
                </button>
              ))}
            </div>
          </div>
          <label>
            Show
            <select value={resultFilter} onChange={(event) => setResultFilter(event.target.value)}>
              <option value="actionable">Action needed</option>
              <option value="studio_inbox">Studio only</option>
              <option value="disputed">Conflicting results</option>
              <option value="monitoring">Monitoring</option>
              <option value="all">Everything</option>
              <option value="action_conflict">Action conflict</option>
              <option value="confirmed">Confirmed finished</option>
              <option value="possible_finish">Possible finishes</option>
              <option value="observed">Applied change observed</option>
              <option value="past_due_check">Needs manual check</option>
              <option value="historical_manual">Historical manual ({HISTORICAL_MANUAL_DAYS}d+)</option>
              <option value="watching">Watching</option>
              <option value="uncovered">Needs signal</option>
              <option value="missing_data">Cannot determine</option>
              <option value="winner">YouTube winner</option>
              <option value="no_clear">Inconclusive / performed similarly</option>
              <option value="unknown_result">Result unknown</option>
            </select>
          </label>
          <label>
            Signal time (Istanbul)
            <select value={finishWindow} onChange={(event) => setFinishWindow(event.target.value)}>
              <option value="all">Any time</option>
              <option value="7">Last 7 days</option>
              <option value="14">Last 14 days</option>
              <option value="30">Last 30 days</option>
              <option value="older">30+ days ago</option>
              <option value="missing">Missing date</option>
            </select>
          </label>
          <label className="filter-control search-control">
            <span className="filter-label">Search</span>
            <span className="search-box">
              <Search size={16} />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder="Search video, ID, channel"
              />
              {search && <button type="button" className="search-reset" aria-label="Clear search" onClick={() => setSearch("")}><X size={14}/></button>}
            </span>
          </label>
          <div className="advanced-filter">
            <span className="filter-label">Options</span>
            <button aria-expanded={advancedOpen} className="secondary-button" onClick={() => setAdvancedOpen((value) => !value)}>
              <Filter size={16} />
              More
              <ChevronDown size={16} />
            </button>
            {advancedOpen ? (
              <div className="filter-menu">
                <label>
                  Status
                  <select
                    value={advancedStatus}
                    onChange={(event) => setAdvancedStatus(event.target.value)}
                  >
                    <option value="all">All statuses</option>
                    {SECTION_ORDER.map((key) => (
                      <option key={key} value={key}>
                        {SECTION_LABELS[key]}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  Retests
                  <select
                    value={retestFilter}
                    onChange={(event) => setRetestFilter(event.target.value)}
                  >
                    <option value="all">Show all</option>
                    <option value="only">Only retests</option>
                    <option value="hide">Hide retests</option>
                  </select>
                </label>
              </div>
            ) : null}
          </div>
          <div className="queue-filter-feedback" role="status">
            <span>
              <strong>{filtered.length}</strong> of {scopedRuns.length} tests shown · Totals and review: {viewChannel === "all" ? "all channels" : viewChannel}, {viewType === "all" ? "all types" : viewType}
            </span>
            {activeViewFilterCount ? (
              <button className="quiet-button compact-button" type="button" onClick={clearViewFilters}>
                <X size={14} />
                Reset {activeViewFilterCount} filter{activeViewFilterCount === 1 ? "" : "s"}
              </button>
            ) : null}
            <button className="quiet-button compact-button" type="button" onClick={() => refresh()} disabled={loading || scanBusy} title="Reload shared results without scanning">
              <RefreshCw size={13} className={loading ? "is-syncing" : ""} />{loading ? "Updating" : "Refresh inbox"}
            </button>
          </div>
        </section>
        </section>

        {activity && <CheckActivity runs={activeTests} busy={Boolean(scanBusy)} onClose={()=>setActivity(false)} />}
        {scanTools && <DetectorDialog panel label="Scan tools and diagnostics" onClose={() => setScanTools(false)}>
          <div className="scan-tools-sheet">
            <header><h2>Scan tools</h2><button className="icon-button" aria-label="Close scan tools" title="Close scan tools" onClick={() => setScanTools(false)}><X size={18}/></button></header>
          <div className="detector-operations-content">
            <div className="advanced-scan-actions">
              <button className="secondary-button full-refresh-button" onClick={() => { setScanTools(false); checkForFinishedTests({ full: true }); }} disabled={scanBusy}>
                <RefreshCw size={17} /> Full refresh all sources
              </button>
              <label className="refresh-thumb-toggle">
                <input type="checkbox" checked={refreshThumbnails} onChange={(event) => setRefreshThumbnails(event.target.checked)} />
                Rebuild thumbnail previews during full refresh
              </label>
              <p>Checks Studio, Sheets and YouTube for all channels and test types. Missing rows are previewed, not removed.</p>
            </div>
            <p className="muted">Studio-only check: {scanScopeSummary(scanChannels, scanType)}</p>
            <ExtensionQuickCheck
              request={extensionRequest}
              bridge={extensionBridge}
              extensionActive={connectorStatus.some((item) => item.active)}
              onCheck={() => { setScanTools(false); sendExtensionCommand("check-studio-now"); }}
              onOpenNotifications={() => sendExtensionCommand("open-notification-page")}
              onPasteMiss={() => { setScanTools(false); setMissedTextModalOpen(true); }}
            />
            <ConnectorCoveragePanel connectorConfig={connectorConfig} connectorStatus={connectorStatus} runs={runs} selectedChannels={scanChannels} />
            {!scanning ? <ScanProgress scan={lastScan} lastSuccessfulScan={lastSuccessfulScan} progress={scanProgress} scanning={false} /> : null}
            <ExtensionScanReceipt connectorStatus={connectorStatus} compact />
          </div>
          </div>
        </DetectorDialog>}

        {error ? <div className="error-banner" role="alert">{error} <button className="quiet-button" disabled={loading || scanBusy} onClick={() => refresh()}>Reload inbox</button></div> : null}
        {notice ? <div className="warning-banner" role="status">{notice} <button className="quiet-button" onClick={()=>setActivity(true)}>Activity</button></div> : null}
        {scanInfo.length > 0 && <details className="scan-notes"><summary>Scan notes ({scanInfo.length})</summary>
          <ul>{scanInfo.map((message, index) => <li key={index}>{message}</li>)}</ul>
        </details>}
        {firstLoad ? <div className="queue-loading" role="status" aria-label="Loading queue"><i/><i/><i/></div> : null}
        {!loading && lastRead && filtered.length === 0 ? (
          <div className="empty-state queue-empty-state">
            <strong>{selectedChannelHasNoActionableWork ? `No ${viewChannel} tests need action` : "No tests match this view"}</strong>
            <span>
              {selectedChannelHasNoActionableWork
                ? selectedChannelResolved?.count
                  ? `${selectedChannelResolved.count} ${viewChannel} finish signal${selectedChannelResolved.count === 1 ? " was" : "s were"} already completed in the sheet or handled by the team during the last ${recentResolved.days} days. ${allActionableRuns.length} tests still need action in other channels.`
                  : `${allActionableRuns.length} tests are ready in other channels. ${scopedRuns.length} ${viewChannel} tests remain active.`
                : activeViewFilterCount
                  ? "Reset the view filters to return to the active queue."
                  : "Run a scan or check History for completed work."}
            </span>
            {selectedChannelHasNoActionableWork ? (
              <div className="queue-empty-actions">
                <button className="primary-button compact-button" type="button" onClick={() => setViewChannel("all")}>
                  Show all ready tests
                </button>
                <button className="secondary-button compact-button" type="button" onClick={() => setResultFilter("all")}>
                  Show all {viewChannel} tests
                </button>
                {selectedChannelResolved?.count ? (
                  <a className="secondary-button compact-button" href="/history">
                    Open team history
                  </a>
                ) : null}
              </div>
            ) : null}
            {selectedChannelHasNoActionableWork && selectedChannelResolved?.count ? (
              <small>Completed tests leave the action queue automatically. Sheet-complete tests remain available in exports; team actions appear in History.</small>
            ) : activeViewFilterCount ? (
              <button className="secondary-button compact-button" type="button" onClick={clearViewFilters}>Reset filters</button>
            ) : null}
          </div>
        ) : null}

        {!loading && unmatchedEvents.length ? (
          <UnmatchedEvents events={unmatchedEvents} runs={runs} onIgnore={ignoreEvent} onMatch={matchEvent} />
        ) : null}

        {detectorView === "board" ? (
          <ChannelBoard
            runs={filtered}
            today={today}
            connectorConfig={connectorConfig}
            connectorStatus={connectorStatus}
            onDetails={setSelected}
            onDone={(run) => {
              setModalInitialAction("");
              setModalRun(run);
            }}
            onQuickAction={quickComplete}
            onResolve={resolveCase}
            onIgnore={ignoreRun}
            onScanChannel={scanChannelNow}
            quickSaving={quickSaving}
            scanning={scanBusy}
            openedStudioRuns={openedStudioRuns}
            onStudioOpen={markStudioOpened}
            collapsedChannels={collapsedChannels}
            onToggleCollapsed={toggleChannelCollapsed}
          />
        ) : (
          <section className="channel-list">
            {grouped.map((group) => (
              <ChannelGroup
                key={group.channel}
                group={group}
                onDetails={setSelected}
                onDone={(run) => {
                  setModalInitialAction("");
                  setModalRun(run);
                }}
                onQuickAction={quickComplete}
                onResolve={resolveCase}
                onIgnore={ignoreRun}
                quickSaving={quickSaving}
                openedStudioRuns={openedStudioRuns}
                onStudioOpen={markStudioOpened}
                collapsed={collapsedChannels.has(group.channel)}
                onToggleCollapsed={toggleChannelCollapsed}
              />
            ))}
          </section>
        )}
      </main>
      {selected ? (
        <DetectorDialog label="Test details" panel busy={Boolean(quickSaving)} onClose={() => setSelected(null)}>
        <DetailDrawer
          run={selected}
          onClose={() => setSelected(null)}
          opened={openedStudioRuns.has(selected.testRunId)}
          onStudioOpen={markStudioOpened}
          onAcceptMatch={matchUnregisteredRun}
          onResolve={resolveCase}
          quickSaving={quickSaving}
        />
        </DetectorDialog>
      ) : null}
      {modalRun ? (
        <DoneModal
          run={modalRun}
          onClose={() => setModalRun(null)}
          initialAction={modalInitialAction}
          onDone={async (action, retestConfirmed) => {
            await saveAction(modalRun, action, retestConfirmed);
            setModalRun((current) => current === modalRun ? null : current);
            setModalInitialAction("");
          }}
        />
      ) : null}
      {missedTextModalOpen ? (
        <MissedNotificationModal
          scanChannels={scanChannels}
          viewChannel={viewChannel}
          scanType={scanType}
          onClose={() => setMissedTextModalOpen(false)}
          onImport={importMissedNotificationText}
        />
      ) : null}
      {undoAction ? (
        <div className="undo-toast" role="status">
          <span><strong>{undoAction.label}</strong> saved for {undoAction.run?.videoTitle || undoAction.run?.videoId || "this test"}.</span>
          <button type="button" onClick={undoCompletedAction} disabled={undoAction.busy}>{undoAction.busy ? "Undoing..." : "Undo"}</button>
        </div>
      ) : null}
    </AppShell>
    </Chances.Provider>
  );
}

function DetectorHealthIndicators({ lastSuccessfulScan, failedScan, connectorStatus = [], connectorConfigured = false }) {
  const scanAt = lastSuccessfulScan?.completedAt || "";
  const scanAge = scanAt ? Date.now() - new Date(scanAt).valueOf() : Number.POSITIVE_INFINITY;
  const cachedSourceCount = (lastSuccessfulScan?.warnings || []).filter(isCachedSourceWarning).length;
  const scanTone = failedScan || !scanAt || scanAge > 24 * 60 * 60 * 1000 || cachedSourceCount ? "warn" : "ok";
  const scanLabel = failedScan ? "Refresh incomplete" : !scanAt
    ? "Queue not scanned"
    : scanAge > 24 * 60 * 60 * 1000
      ? "Queue is stale"
      : cachedSourceCount
        ? "Some sources unavailable"
        : "Queue is fresh";
  const active = connectorStatus.filter((item) => item.active);
  const studioTone = active.length ? "ok" : connectorConfigured ? "warn" : "neutral";
  const studioLabel = active.length
    ? "Extension online"
    : connectorConfigured
      ? "Studio extension offline"
      : "Studio setup needed";

  return (
    <div className="detector-health-block">
      <div className="detector-health-indicators" role="group" aria-label="Detector health">
        <span className={`health-indicator ${scanTone}`} title={scanAt ? `Last successful scan: ${formatDateTime(scanAt)}` : "No successful scan recorded"}>
          <i />
          {scanLabel}
        </span>
        <span className={`health-indicator ${studioTone}`} title={active.length ? "Recent extension data is available." : "Live Studio-only finishes may be missing until the extension reconnects."}>
          <i />
          {studioLabel}
        </span>
      </div>
      <small>Last success {scanAt ? `${relativeAgeShort(scanAt)} · ${formatDateTime(scanAt)}` : "not recorded"}</small>
    </div>
  );
}

function QueueTrustState({ operation, scan, recentPassiveStudioData = false }) {
  const cachedWarnings = (scan?.warnings || []).filter(isCachedSourceWarning);
  const studioUnavailable = operation?.extension === "warn" && operation?.extensionStatus !== "partial" && operation?.refresh === "ok";
  if (!studioUnavailable && !cachedWarnings.length) return null;
  return (
    <div className="queue-trust-state" role="status">
      {studioUnavailable ? (
        <span className="studio-incomplete">
          <strong>Live Studio check missed</strong>
          {recentPassiveStudioData
            ? "Recent Studio signals are included, but this check could not verify a fresh read."
            : "A fresh Studio read was not verified. Newly finished tests may be missing."}
        </span>
      ) : null}
      {cachedWarnings.length ? (
        <span className="cached-source">
          <strong>Incomplete sheet coverage</strong>
          {cachedWarnings.some(message => /no cached rows available/i.test(message))
            ? "A linked workbook is unavailable and has no cached rows. Other sources still update."
            : `${cachedWarnings.length} source warning${cachedWarnings.length === 1 ? "" : "s"}. Earlier rows may be stale.`}
        </span>
      ) : null}
    </div>
  );
}

function UnifiedCheckStatus({ operation, recentPassiveStudioData = false }) {
  const partial = operation.extensionStatus === "partial";
  const stopped = operation.refresh === "stopped" || operation.stopped;
  return (
    <div role="status" className={`unified-check-status ${stopped ? "stopped" : operation.refresh === "error" ? "error" : operation.extension === "warn" || operation.warnings ? "warn" : operation.running ? "running" : "ok"}`}>
      <span>{operation.extension === "ok" ? "Studio: checked" : stopped ? "Studio: stopped" : operation.extension === "running" ? operation.extensionStatus === "queued" ? "Studio: waiting for Chrome" : "Studio: checking" : partial ? "Studio: partial" : recentPassiveStudioData ? "Studio: recent data" : "Studio: unavailable"}</span>
      <span>{operation.refresh === "pending" ? "Queue: waiting" : operation.refresh === "running" ? "Queue: updating" : operation.refresh === "ok" ? "Queue: updated" : stopped ? "Queue: stopped" : "Queue: failed"}</span>
      <strong>{operation.running && operation.extension === "running" && operation.extensionMessage ? operation.extensionMessage : operation.message}</strong>
    </div>
  );
}

function scanScopeSummary(channels, testType) {
  const channelText = channels.length ? channels.join(", ") : "All channels";
  const typeText = testType === "all" ? "all tests" : `${testType} tests`;
  return `${channelText} · ${typeText}`;
}

function actionLabel(action) {
  return reviewActionLabel(action);
}

function ScanProgress({ scan, lastSuccessfulScan, progress, scanning, stopping = false }) {
  const staleScan = isStaleRunningScan(scan);
  const stale = !scanning && staleScan;
  const stopped = !scanning && scan?.status === "cancelled";
  const active = scanning || (scan?.status === "running" && !stale);
  const elapsedScan = scanning && (scan?.status !== "running" || staleScan) ? null : scan;
  if (!active && !stale && !stopped && !lastSuccessfulScan) return null;
  const percent = clampPercent(progress?.percent ?? 0);
  const counts = progress?.counts || {};
  const steps = progress?.steps || [];
  const countItems = [
    ["Title rows read", counts.titleRows],
    ["Thumbnail rows read", counts.thumbnailRows],
    ["Skipped by filter", counts.filteredRows],
    ["Variant images read", counts.thumbnailPreviews],
    ["Complete thumbnail sets", counts.thumbnailSets],
    ["Missing sets", counts.thumbnailMissingSets],
    ["Compared", counts.thumbnailCompared],
    ["In scope", counts.enrichedRows],
    ["Saved", counts.savedRows],
    ["Signals", counts.appliedSignals]
  ].filter(([, value]) => Number.isFinite(Number(value)) && Number(value) > 0);
  const timingItems = Object.entries(counts.timings || {})
    .filter(([key, value]) => key !== "total" && Number(value) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, 5);

  return (
    <section className={`scan-progress-panel ${stale ? "stale" : stopped ? "stopped" : ""}`}>
      <div className="scan-progress-header">
        <div>
          <span className="eyebrow">{active ? "Current scan" : stale ? "Stale scan" : stopped ? "Stopped scan" : "Last successful scan"}</span>
          <h3>{stopping ? "Stopping safely" : active ? progress?.label || "Scanning" : stale ? "Previous scan did not finish cleanly" : stopped ? "Scan stopped" : "Queue is ready"}</h3>
          <p>
            {stopping
              ? "The current safe step will finish, then this run will stop without publishing an incomplete scan as successful."
              : active
              ? stillWorkingText(elapsedScan, progress)
              : stale
                ? `Last update was ${progress?.updatedAt ? formatDateTime(progress.updatedAt) : "not recorded"}. Start a new scan if counts look old.`
                : stopped
                  ? progress?.detail || "The existing queue remains available. You can start another scan now."
                : `Completed ${formatDateTime(lastSuccessfulScan.completedAt)}.`}
          </p>
        </div>
        <strong>{active ? `${percent}%` : stopped ? "Stopped" : "OK"}</strong>
      </div>
      {active || stale || stopped ? (
        <div className="scan-progress-track" role="progressbar" aria-label="Scan progress" aria-valuenow={Math.round(percent)}>
          <span style={{ width: `${percent}%` }} />
        </div>
      ) : null}
      {(active || stale || stopped) && steps.length ? (
        <div className="scan-step-list">
          {steps.map((step) => (
            <span className={`scan-step ${step.state}`} key={step.stage}>
              {step.label}
            </span>
          ))}
        </div>
      ) : null}
      {(active || stale || stopped) && countItems.length ? (
        <div className="scan-count-list">
          {countItems.map(([label, value]) => (
            <span key={label}>
              {label}: <strong>{value}</strong>
            </span>
          ))}
        </div>
      ) : null}
      {timingItems.length ? (
        <div className="scan-timing-list">
          {timingItems.map(([key, value]) => (
            <span key={key}>
              {timingLabel(key)}: <strong>{formatDuration(value)}</strong>
            </span>
          ))}
        </div>
      ) : null}
      {lastSuccessfulScan?.completedAt ? (
        <div className="last-successful-scan">
          Last successful scan: <strong>{formatDateTime(lastSuccessfulScan.completedAt)}</strong>
        </div>
      ) : null}
    </section>
  );
}

function ConnectorCoveragePanel({ connectorConfig, connectorStatus, runs, selectedChannels = [] }) {
  const coverage = buildConnectorCoverage({ connectorConfig, connectorStatus, runs, selectedChannels });
  if (!coverage.channels.length) return null;

  return (
    <section className={`connector-coverage-panel ${coverage.tone}`}>
      <div className="connector-coverage-copy">
        <span className="eyebrow">Extension coverage</span>
        <h3>{coverage.title}</h3>
        <p>{coverage.message}</p>
        {coverage.versionWarning ? <p className="connector-version-warning">{coverage.versionWarning}</p> : null}
      </div>
      <div className="connector-channel-list">
        {coverage.channels.map((item) => (
          <span className={`connector-channel-chip ${item.state}`} key={item.channel}>
            <strong>{item.channel}</strong>
            <em>{item.label}</em>
          </span>
        ))}
      </div>
    </section>
  );
}

function ExtensionScanReceipt({ connectorStatus, compact = false }) {
  const receipt = latestExtensionScanReceipt(connectorStatus);
  if (!receipt) return null;
  const totals = receipt.scan.totals || {};
  const tabs = Array.isArray(receipt.scan.tabs) ? receipt.scan.tabs : [];
  const found = Number(totals.candidates || 0);
  const matched = Number(totals.matched || 0);
  const unmatched = Number(totals.unmatched || 0);
  const ignored = Number(totals.ignored || 0);
  const duplicate = Number(totals.duplicate || 0);
  const queued = Number(totals.queued || 0);
  const failed = Number(totals.failed || 0);
  const duplicateOnly = found > 0 && duplicate >= found && !matched && !unmatched && !queued && !Number(totals.received || 0);
  const diagnosis = duplicateOnly
    ? {
        severity: "ok",
        code: "already_processed",
        message: "The extension saw A/B finish text that was already processed.",
        action: ""
      }
    : receipt.scan.diagnosis || null;
  const diagnosisWarn = diagnosis?.severity === "warn" || diagnosis?.severity === "error";
  const received = Number(totals.received || 0);
  const processed = received + duplicate + queued;
  const tone = failed || diagnosisWarn || (ignored && ignored >= found && !matched && !unmatched) ? "warn" : found || duplicate ? "ok" : "neutral";
  const stages = extensionScanStages(tabs, totals);
  const tabCount = Number(totals.tabs || tabs.length);
  const scopeText = extensionScanScopeText(receipt.scan.scope);
  const rulesText = receipt.scan.runtimeConfigVersion ? ` Rules ${receipt.scan.runtimeConfigVersion}.` : "";
  const serverReceipt = receipt.connector.serverReceipt;
  const serverText = queued && serverReceipt?.completedAt
    ? ` Latest server receipt (${formatDateTime(serverReceipt.completedAt)}): ${Number(serverReceipt.received || 0)} received, ${Number(serverReceipt.matched || 0)} matched, ${Number(serverReceipt.unmatched || 0)} unregistered. Confirmation of the browser's pending batch is still unavailable.`
    : "";
  const summaryText = `Checked ${tabCount} tab${tabCount === 1 ? "" : "s"}${scopeText ? ` for ${scopeText}` : ""}${receipt.scan.checkedAt ? ` at ${formatDateTime(receipt.scan.checkedAt)}` : ""}.${rulesText} Browser report for ${processed} signal${processed === 1 ? "" : "s"}: ${received} submitted, ${duplicate} already seen, ${queued} awaiting delivery confirmation, ${ignored} ignored. ${matched} matched, ${unmatched} unregistered.${serverText}`;
  if (compact) {
    return (
      <details className={`extension-scan-receipt compact ${tone}`} open={Boolean(found || failed || diagnosisWarn)}>
        <summary>
          <span>
            <strong>Latest extension scan</strong>
            <em>{found ? `${found} A/B candidate${found === 1 ? "" : "s"} found` : "No finish candidates found"}</em>
          </span>
          <span className="extension-scan-mini-stats">
            <em>{matched} matched</em>
            <em>{unmatched} unregistered</em>
            {ignored ? <em>{ignored} ignored</em> : null}
            {duplicate ? <em>{duplicate} already seen</em> : null}
          </span>
          <ChevronDown size={16} />
        </summary>
        <div className="extension-scan-receipt-body">
          <div className="extension-scan-copy">
            <p>{summaryText}</p>
            {diagnosis && diagnosis.severity !== "ok" ? (
              <div className={`extension-scan-diagnosis ${diagnosisWarn ? "warn" : "info"}`}>
                <strong>{diagnosisWarn ? "Scan warning" : "Scan note"}</strong>
                <span>{diagnosis.message}</span>
                {diagnosis.action ? <em>{diagnosis.action}</em> : null}
              </div>
            ) : null}
          </div>
          <div className="extension-scan-stage-row" role="group" aria-label="Extension scan stages">
            {stages.map((stage) => (
              <span className={`extension-scan-stage ${stage.state}`} key={stage.key}>
                <strong>{stage.label}</strong>
                <em>{stage.value}</em>
              </span>
            ))}
          </div>
        </div>
      </details>
    );
  }
  return (
    <section className={`extension-scan-receipt ${tone}`}>
      <div className="extension-scan-copy">
        <span className="eyebrow">Latest extension scan</span>
        <h3>
          {found
            ? `${found} A/B candidate${found === 1 ? "" : "s"} found`
            : "No A/B finish candidates found"}
        </h3>
        <p>{summaryText}</p>
        {diagnosis && diagnosis.severity !== "ok" ? (
          <div className={`extension-scan-diagnosis ${diagnosisWarn ? "warn" : "info"}`}>
            <strong>{diagnosisWarn ? "Scan warning" : "Scan note"}</strong>
            <span>{diagnosis.message}</span>
            {diagnosis.action ? <em>{diagnosis.action}</em> : null}
          </div>
        ) : null}
      </div>
      <div className="extension-scan-stats">
        <span>
          Candidates <strong>{found}</strong>
        </span>
        <span>
          Matched <strong>{matched}</strong>
        </span>
        {Number(totals.youtubeResolved || 0) ? (
          <span>
            YouTube resolved <strong>{Number(totals.youtubeResolved || 0)}</strong>
          </span>
        ) : null}
        <span>
          Needs matching <strong>{unmatched}</strong>
        </span>
        {ignored ? (
          <span>
            Ignored text <strong>{ignored}</strong>
          </span>
        ) : null}
        {duplicate ? (
          <span>
            Already seen <strong>{duplicate}</strong>
          </span>
        ) : null}
        {queued ? (
          <span>
            Queued retry <strong>{queued}</strong>
          </span>
        ) : null}
        {failed ? (
          <span>
            Failed tabs <strong>{failed}</strong>
          </span>
        ) : null}
      </div>
      <div className="extension-scan-stage-row" role="group" aria-label="Extension scan stages">
        {stages.map((stage) => (
          <span className={`extension-scan-stage ${stage.state}`} key={stage.key}>
            <strong>{stage.label}</strong>
            <em>{stage.value}</em>
          </span>
        ))}
      </div>
      {tabs.length ? (
        <details className="extension-scan-tabs">
          <summary>Checked tabs</summary>
          <div>
            {tabs.slice(0, 5).map((tab, index) => (
              <article key={`${tab.tabUrl || tab.tabTitle || "tab"}-${index}`}>
                <strong>{tab.channel || tab.tabTitle || "Studio tab"}</strong>
                <span>
                  {tab.menuOpened
                    ? "Notification menu opened"
                    : Number(tab.accessibleNotificationCount || 0)
                      ? "Background bell labels read"
                      : "Bell data unavailable"} · {Number(tab.candidates || 0)} candidate
                  {Number(tab.candidates || 0) === 1 ? "" : "s"} · {Number(tab.matched || 0)} matched
                </span>
                {tab.error ? <em>{tab.error}</em> : null}
                {Array.isArray(tab.previews) && tab.previews.length ? (
                  <ul>
                    {tab.previews.slice(0, 3).map((preview, previewIndex) => (
                      <li key={`${preview.title || preview.videoId || previewIndex}`}>
                        {preview.title || preview.videoId || preview.text || "A/B notification"}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </article>
            ))}
          </div>
        </details>
      ) : null}
    </section>
  );
}

function extensionScanScopeText(scope) {
  if (!scope || typeof scope !== "object") return "";
  const channels = Array.isArray(scope.channels) ? scope.channels.filter(Boolean) : [];
  const testType = ["title", "thumbnail"].includes(String(scope.testType || "").toLowerCase())
    ? String(scope.testType).toLowerCase()
    : "";
  const parts = [];
  if (channels.length) parts.push(channels.join(", "));
  if (testType) parts.push(`${titleCase(testType)} tests`);
  return parts.join(" · ");
}

function extensionScanStages(tabs, totals) {
  const openedMenus = tabs.filter((tab) => tab.menuOpened).length;
  const accessibleLabels = tabs.reduce((sum, tab) => sum + Number(tab.accessibleNotificationCount || 0), 0);
  const visibleTextTabs = tabs.filter((tab) => Number(tab.candidates || 0) > 0 || Number(tab.received || 0) > 0).length;
  const sent = Number(totals.received || 0);
  const matched = Number(totals.matched || 0);
  const unregistered = Number(totals.unmatched || 0);
  const youtubeResolved = Number(totals.youtubeResolved || 0);
  const ignored = Number(totals.ignored || 0);
  const duplicate = Number(totals.duplicate || 0);
  const queued = Number(totals.queued || 0);
  return [
    {
      key: "tabs",
      label: "Tabs checked",
      value: `${Number(totals.tabs || tabs.length || 0)}`,
      state: Number(totals.tabs || tabs.length || 0) ? "ok" : "warn"
    },
    {
      key: "bell",
      label: "Bell source",
      value: openedMenus ? `${openedMenus} menu${openedMenus === 1 ? "" : "s"}` : accessibleLabels ? `${accessibleLabels} labels` : "Unavailable",
      state: openedMenus || accessibleLabels ? "ok" : "warn"
    },
    {
      key: "text",
      label: "Finish text",
      value: `${Number(totals.candidates || 0)}`,
      state: Number(totals.candidates || 0) || visibleTextTabs ? "ok" : "neutral"
    },
    {
      key: "sent",
      label: "Signals processed",
      value: `${sent}`,
      state: sent ? "ok" : duplicate || queued ? "neutral" : "warn"
    },
    {
      key: "duplicate",
      label: "Already seen",
      value: `${duplicate}`,
      state: duplicate ? "ok" : "neutral"
    },
    {
      key: "queued",
      label: "Queued retry",
      value: `${queued}`,
      state: queued ? "warn" : "neutral"
    },
    {
      key: "ignored",
      label: "Ignored text",
      value: `${ignored}`,
      state: ignored ? "warn" : "neutral"
    },
    {
      key: "matched",
      label: "Auto-matched",
      value: `${matched}`,
      state: matched ? "ok" : sent && unregistered ? "warn" : "neutral"
    },
    {
      key: "youtube",
      label: "YouTube resolved",
      value: `${youtubeResolved}`,
      state: youtubeResolved ? "ok" : "neutral"
    },
    {
      key: "unregistered",
      label: "Unregistered",
      value: `${unregistered}`,
      state: unregistered ? "warn" : "neutral"
    }
  ];
}

function ExtensionQuickCheck({ request, bridge, extensionActive, onCheck, onOpenNotifications, onPasteMiss }) {
  const running = request.status === "running";
  const tone = request.status === "ok" ? "ok" : request.status === "warn" ? "warn" : "neutral";
  const bridgeTone = bridge?.status === "ready" || (bridge?.status === "missing" && extensionActive) ? "ok" : bridge?.status === "missing" ? "warn" : "neutral";
  const bridgeMissing = bridge?.status === "missing";
  const requestMessage = bridgeMissing && extensionActive
    ? ""
    : isBridgeOfflineMessage(request.message)
      ? ""
      : request.message;
  return (
    <section className={`extension-quick-check ${tone}`}>
      <div className="extension-quick-copy">
        <span className="eyebrow">Real signal scan</span>
        <h3>Check YouTube bell</h3>
        <p>
          Checks open tabs first. If recovery is enabled, missing Studio channels may open in the background.
        </p>
        <div className={`extension-bridge-status ${bridgeTone}`}>
          <strong>
            {bridge?.status === "ready"
              ? `Dashboard bridge ready${bridge.version ? ` · v${bridge.version}` : ""}`
              : bridge?.status === "missing"
                ? extensionActive ? "Extension active" : "Website controls not connected"
                : "Checking dashboard bridge"}
          </strong>
          <span>
            {bridge?.status === "ready"
              ? "Website buttons can talk to the extension."
              : bridge?.status === "missing"
                ? extensionActive
                  ? "Background detection is healthy. Open the extension popup only when you want to use Check now from this page."
                  : bridge.message || "Open the extension popup once to connect this page's buttons."
                : "This should only take a moment."}
          </span>
        </div>
        {requestMessage ? <em>{requestMessage}</em> : null}
      </div>
      <div className="extension-quick-actions">
        {bridgeMissing && !extensionActive ? (
          <>
            <button className="primary-button" type="button" onClick={onCheck} disabled={running}>
              Try connection
            </button>
            <a className="secondary-button" href="/extension">
              Extension setup
            </a>
          </>
        ) : (
          <>
            <button className="primary-button" type="button" onClick={onCheck} disabled={running}>
              <BellRing size={17} />
              {running ? "Checking" : "Check now"}
            </button>
            <button className="secondary-button" type="button" onClick={onOpenNotifications} disabled={running}>
              Open YouTube home
            </button>
            <button className="quiet-button" type="button" onClick={onPasteMiss} disabled={running}>
              Paste missed notifications
            </button>
          </>
        )}
      </div>
    </section>
  );
}

function UnmatchedEvents({ events, runs, onIgnore, onMatch }) {
  const [open, setOpen] = useState(() => hasUsefulDebugSignals(events));
  const [selection, setSelection] = useState({});

  useEffect(() => {
    if (hasUsefulDebugSignals(events)) setOpen(true);
  }, [events]);

  const matchableRuns = useMemo(
    () => runs.filter((run) => run.status !== "missing_data"),
    [runs]
  );

  return (
    <section className={`unmatched-events needs-matching-signals ${open ? "open" : ""}`}>
      <button className="debug-signals-toggle" type="button" onClick={() => setOpen((value) => !value)}>
        <span>
          <strong>Needs matching</strong>
          <em>{events.length} finished Studio signal{events.length === 1 ? "" : "s"} found but not linked to a sheet row</em>
        </span>
        <ChevronDown size={18} />
      </button>
      {open ? (
        <div className="unmatched-list">
          {events.slice(0, 6).map((event) => (
            <article className="unmatched-event" key={event.eventId}>
              <div>
                <strong>{event.videoTitle || event.channel || event.videoId || "Finished A/B test"}</strong>
                <span className="event-source-line">
                  Source: {eventSourceLabel(event.source)} · Needs matching to a sheet row
                  {event.videoId ? ` · Video ${event.videoId}` : ""}
                </span>
                <p>{event.rawText || "Studio notification captured without text."}</p>
                {event.notificationUrl ? (
                  <a href={event.notificationUrl} target="_blank" rel="noreferrer">
                    Open Studio page
                  </a>
                ) : null}
                <div className="match-signal-row">
                  <select
                    value={selection[event.eventId] || ""}
                    onChange={(changeEvent) =>
                      setSelection((current) => ({
                        ...current,
                        [event.eventId]: changeEvent.target.value
                      }))
                    }
                  >
                    <option value="">Select matching sheet row</option>
                    {suggestRunsForEvent(event, matchableRuns).slice(0, 12).map((run) => (
                      <option key={run.testRunId} value={run.testRunId}>
                        {displayChannel(run)} · {titleCase(run.testType)} · {matchStateLabel(run)} · {run.videoTitle || run.currentYoutubeTitle || run.videoId}
                      </option>
                    ))}
                  </select>
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={!selection[event.eventId]}
                    onClick={() => onMatch(event, selection[event.eventId])}
                  >
                    Match
                  </button>
                  <button className="text-button" type="button" onClick={() => onIgnore(event)}>
                    Ignore
                  </button>
                </div>
              </div>
              <span>{event.observedAt ? formatDateTimeWithExactAge(event.observedAt) : "No time"}</span>
            </article>
          ))}
        </div>
      ) : null}
    </section>
  );
}

function eventSourceLabel(source) {
  if (source === "studio_bell") return "Chrome extension Studio scrape";
  if (source === "studio_page_status") return "Studio page status";
  if (source === "metadata") return "YouTube metadata scan";
  if (source === "sheet") return "Sheet signal";
  return titleCase(source || "unknown source");
}

function ChannelBoard({
  onResolve,
  runs,
  today,
  connectorConfig,
  connectorStatus,
  onDetails,
  onDone,
  onQuickAction,
  onIgnore,
  onScanChannel,
  quickSaving,
  scanning,
  openedStudioRuns,
  onStudioOpen,
  collapsedChannels,
  onToggleCollapsed
}) {
  const lanes = buildBoardLanes(runs);
  if (!lanes.length) return null;

  return (
    <section className="channel-board">
      {lanes.map((lane) => (
        <BoardLane
          key={lane.channel}
          lane={lane}
          today={today}
          connectorConfig={connectorConfig}
          connectorStatus={connectorStatus}
          onDetails={onDetails}
          onDone={onDone}
          onQuickAction={onQuickAction}
          onResolve={onResolve}
          onIgnore={onIgnore}
          onScanChannel={onScanChannel}
          quickSaving={quickSaving}
          scanning={scanning}
          openedStudioRuns={openedStudioRuns}
          onStudioOpen={onStudioOpen}
          collapsed={collapsedChannels.has(lane.channel)}
          onToggleCollapsed={onToggleCollapsed}
        />
      ))}
    </section>
  );
}

function BoardLane({
  onResolve,
  lane,
  today,
  connectorConfig,
  connectorStatus,
  onDetails,
  onDone,
  onQuickAction,
  onIgnore,
  onScanChannel,
  quickSaving,
  scanning,
  openedStudioRuns,
  onStudioOpen,
  collapsed,
  onToggleCollapsed
}) {
  const coverage = boardCoverageForLane({ lane, connectorConfig, connectorStatus });
  const readyCount = lane.runs.filter((run) =>
    isActionableQueueStatus(run.queueStatus)
  ).length;
  const historical = new Set(lane.runs.filter(run => manualCheckView(run, today) === "historical_manual"));
  const manualCount = lane.runs.filter(run => run.queueStatus === "past_due_check").length - historical.size;
  return (
    <section
      className={`board-lane${collapsed ? " collapsed" : ""}`}
      style={{ "--channel-hue": channelHue(lane.channel), "--channel-accent": channelAccent(lane.channel) }}
    >
      <div className="board-lane-header">
        <button className="board-lane-title" type="button" onClick={() => onToggleCollapsed(lane.channel)}>
          <ChannelAvatar channel={lane.channel} logoUrl={lane.logoUrl} size="large" />
          <span>
            <strong>{lane.channel}</strong>
            <em>{coverage.label} · {lane.runs.length} active</em>
          </span>
          <ChevronDown size={18} />
        </button>
        <div className="board-lane-metrics">
          <span><strong>{readyCount}</strong> ready</span>
          <span><strong>{manualCount}</strong> manual</span>
          {historical.size > 0 && <span><strong>{historical.size}</strong> manual {HISTORICAL_MANUAL_DAYS}d+</span>}
        </div>
        <div className="board-lane-actions">
          <button className="secondary-button" type="button" onClick={() => onScanChannel([...new Set(lane.runs.map(displayChannel).filter(Boolean))])} disabled={scanning}>
            <RefreshCw size={16} />
            {lane.channel === OTHER_CHANNELS_LABEL ? "Check group" : "Check channel"}
          </button>
        </div>
      </div>
      {collapsed ? null : (
        <div className="board-card-list">
          {lane.runs.map((run) => run.queueStatus === "possible_finish" ? (
            <PossibleCard board key={reviewKey(run)} run={run} onDetails={onDetails} busy={Boolean(quickSaving)} onResolve={onResolve}
                opened={openedStudioRuns.has(run.testRunId)} onStudioOpen={onStudioOpen}/>
          ) : (
            <BoardCard
              run={run}
              historical={historical.has(run)}
              key={reviewKey(run)}
              onDetails={onDetails}
              onDone={onDone}
              onQuickAction={onQuickAction}
              onIgnore={onIgnore}
              quickSaving={quickSaving}
              opened={openedStudioRuns.has(run.testRunId)}
              onStudioOpen={onStudioOpen}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function BoardCard({ run, historical, onDetails, onDone, onQuickAction, onIgnore, quickSaving, opened, onStudioOpen }) {
  const result = cardResult(run);
  const quickActions = quickActionOptions(run);
  const TypeIcon = run.testType === "thumbnail" ? Image : run.testType === "title" ? Type : CircleHelp;
  return (
    <article
      className={`board-card ${statusKey(run)} ${run.testType}-test result-${result.key}${opened ? " studio-opened" : ""}`}
      data-test-run-id={run.testRunId}
      data-video-id={run.videoId || ""}
      data-source-kind={run.sourceKind || ""}
      data-video-title={run.videoTitle || ""}
      data-current-title={run.currentYoutubeTitle || ""}
      style={{ "--channel-hue": channelHue(displayChannel(run)), "--channel-accent": channelAccent(displayChannel(run)) }}
    >
      <div className="board-card-main">
        <CardVisual run={run} result={result} />
        <div className="board-card-copy">
          <div className="card-badges">
            <span className={`type-pill ${run.testType}-type`}>
              <TypeIcon size={14} />
              {run.testType === "unknown" ? "Type unknown" : titleCase(run.testType)}
            </span>
            <span className={`result-pill ${result.tone}`}>
              {historical && result.key === "past_due_check" ? `Manual ${HISTORICAL_MANUAL_DAYS}d+` : result.label}
            </span>
          </div>
          <h4>{run.videoTitle || run.currentYoutubeTitle || run.videoId || "Untitled video"}</h4>
          <p>{run.caseReason || outcomeLabel(run)}{run.caseReason && run.firstConfirmedAt && " · " + cardSignalDateLabel(run)}</p>
          {isAppManagedRun(run) || run.unregistered ? (
            <div className="board-card-context">
              {isAppManagedRun(run) ? <span className="badge app-managed">Studio finish · Not linked to sheet</span> : null}
              {run.unregistered ? <span className="badge warning">No unique sheet match</span> : null}
              {run.unregistered && run.signalResolution?.bestSuggestion ? <span className="signal-resolution-note">Possible row: {formatSuggestion(run.signalResolution.bestSuggestion)}</span> : null}
            </div>
          ) : null}
          <ConflictResolutionPrompt
            run={run}
            busy={quickSaving}
            onResolve={onQuickAction}
          />
        </div>
      </div>
      <div className="board-card-actions">
        <a
          className={`studio-button primary-studio-action${opened ? " opened" : ""}`}
          href={studioDestination(run)}
          target="_blank"
          rel="noreferrer"
          onClick={() => onStudioOpen(run)}
        >
          {opened ? <Check size={17} /> : <ExternalLink size={17} />}
          {opened ? "Opened Studio" : run.videoId ? "Open Studio" : run.youtubeChannelId ? "Open channel" : "Open Studio home"}
        </a>
        <div className="quick-actions" role="group" aria-label="Quick outcome actions">
          {quickActions.map((action) => (
            <button
              className={`quick-action ${action.toLowerCase()}${isRecommendedQuickAction(result, action) ? " recommended" : ""}`}
              key={action}
              title={`Mark ${quickActionLabel(action)} done`}
              disabled={Boolean(quickSaving)}
              onClick={() => onQuickAction(run, action)}
            >
              {quickSaving === `${run.testRunId}:${action}` ? "..." : quickActionLabel(action)}
            </button>
          ))}
        </div>
        <button className="mini-icon-button" title="More outcomes" aria-label="More outcomes" disabled={Boolean(quickSaving)} onClick={() => onDone(run)}>
          <Ellipsis size={16} />
        </button>
        <button className="mini-icon-button" title="Details" aria-label="Open details" onClick={() => onDetails(run)}>
          <InfoIcon size={14} />
        </button>
        <button
          className="mini-icon-button danger-mini-button"
          title="Ignore"
          aria-label="Ignore"
          disabled={quickSaving === `${run.testRunId}:IGNORE`}
          onClick={() => onIgnore(run)}
        >
          <X size={14} />
        </button>
      </div>
    </article>
  );
}

function ChannelGroup({
  onResolve,
  group,
  onDetails,
  onDone,
  onQuickAction,
  onIgnore,
  quickSaving,
  openedStudioRuns,
  onStudioOpen,
  collapsed,
  onToggleCollapsed
}) {
  return (
    <section
      className={`channel-group${collapsed ? " collapsed" : ""}`}
      style={{ "--channel-hue": channelHue(group.channel), "--channel-accent": channelAccent(group.channel) }}
    >
      <button
        className="channel-heading"
        type="button"
        aria-expanded={!collapsed}
        onClick={() => onToggleCollapsed(group.channel)}
      >
        <div className="channel-heading-main">
          <ChannelAvatar channel={group.channel} logoUrl={group.channelLogoUrl} size="large" />
          <span className="channel-heading-title">{group.channel}</span>
        </div>
        <span className="channel-heading-meta">
          <strong>{group.count} active</strong>
          <ChevronDown size={18} />
        </span>
      </button>
      {!collapsed && group.channelCount > 1 ? (
        <p className="channel-group-note">{group.channelCount} lower-volume channels grouped here.</p>
      ) : null}
      {collapsed ? null : SECTION_ORDER.map((section) => {
        const runs = group.sections[section] || [];
        if (!runs.length) return null;
        return (
          <div className={`status-section status-section-${section}`} key={section}>
            <div className="section-title">
              <span>{SECTION_LABELS[section]}</span>
              <span>{runs.length}</span>
            </div>
            <div className="card-grid">
              {runs.map((run) => run.queueStatus === "possible_finish" ? (
                <PossibleCard key={reviewKey(run)} run={run} onDetails={onDetails} busy={Boolean(quickSaving)} onResolve={onResolve}
                opened={openedStudioRuns.has(run.testRunId)} onStudioOpen={onStudioOpen}/>
              ) : (
                <TestCard
                  run={run}
                  key={reviewKey(run)}
                  onDetails={onDetails}
                  onDone={onDone}
                  onQuickAction={onQuickAction}
                  onIgnore={onIgnore}
                  quickSaving={quickSaving}
                  opened={openedStudioRuns.has(run.testRunId)}
                  onStudioOpen={onStudioOpen}
                />
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

const Chances = createContext({});

function TestCard({ run, onDetails, onDone, onQuickAction, onIgnore, quickSaving, opened, onStudioOpen }) {
  const day = ["watching", "uncovered"].includes(run.queueStatus) && !run.finishEventAt && !run.effectiveFinishDate
    ? testDay(run.startDate) : 0;
  const chance = useContext(Chances)[run.videoId]?.rate;
  const result = cardResult(run);
  const channel = displayChannel(run);
  const quickActions = quickActionOptions(run);
  const TypeIcon = run.testType === "thumbnail" ? Image : run.testType === "title" ? Type : CircleHelp;
  return (
    <article
      className={`test-card ${statusKey(run)} ${run.testType}-test result-${result.key}${opened ? " studio-opened" : ""}`}
      data-test-run-id={run.testRunId}
      data-video-id={run.videoId || ""}
      data-source-kind={run.sourceKind || ""}
      data-video-title={run.videoTitle || ""}
      data-current-title={run.currentYoutubeTitle || ""}
      style={{ "--channel-hue": channelHue(channel), "--channel-accent": channelAccent(channel) }}
    >
      <div className="card-topline">
        <span className="channel-pill">
          <ChannelAvatar channel={channel} logoUrl={run.youtubeChannelThumbnailUrl} size="small" />
          {channel || "Unknown channel"}
        </span>
        <span className="card-top-actions">
          <CopyVideoId id={run.videoId} />
          <button
            className="mini-icon-button"
            title="Details"
            aria-label="Open details"
            onClick={() => onDetails(run)}
          >
            <InfoIcon size={14} />
          </button>
          <span className={day ? "date-pill day-pill" : "date-pill"} style={{ "--day": day / TEST_DAYS }}>
            {day ? `Day ${day} of ${TEST_DAYS}` : cardSignalDateLabel(run)}
          </span>
        </span>
      </div>
      <div className="card-badges">
        <span className={`type-pill ${run.testType}-type`}>
          <TypeIcon size={14} />
          {run.testType === "unknown" ? "Type unknown" : titleCase(run.testType) + " test"}
        </span>
        <span className={`result-pill ${result.tone}`}>{result.label}</span>
        {day && chance?.verdict === "below" ? <span className="badge warning"
          title={`Only ${chance.hits} of ${chance.total} past tests on videos with similar daily views gave an answer.`}>Low chance of an answer</span> : null}
      </div>
      <h4 className="card-video-title">{run.videoTitle || run.currentYoutubeTitle || run.videoId || "Untitled video"}</h4>
      <CardVisual run={run} result={result} />
      <div className="card-copy">
        <p className="outcome compact">{run.caseReason || outcomeLabel(run)}</p>
        {isAppManagedRun(run) || run.unregistered || requiresRetestConfirmation(run) ? (
          <div className="card-context">
            {isAppManagedRun(run) ? <span className="badge app-managed">Studio finish · Not linked to sheet</span> : null}
            {run.unregistered ? <span className="badge warning">No unique sheet match</span> : null}
            {requiresRetestConfirmation(run) ? <span className="badge warning">Possible Retest</span> : null}
            {run.unregistered && run.signalResolution?.bestSuggestion ? (
              <span className="signal-resolution-note">Possible row: {formatSuggestion(run.signalResolution.bestSuggestion)}</span>
            ) : null}
          </div>
        ) : null}
      </div>
      <ConflictResolutionPrompt
        run={run}
        busy={quickSaving}
        onResolve={onQuickAction}
      />
      <div className="card-actions">
        <div className="card-primary-actions">
          <a
            className={`studio-button primary-studio-action${opened ? " opened" : ""}`}
            href={studioDestination(run)}
            target="_blank"
            rel="noreferrer"
            onClick={() => onStudioOpen(run)}
          >
            {opened ? <Check size={18} /> : <ExternalLink size={18} />}
            {opened ? "Opened Studio" : run.videoId ? "Open Studio" : run.youtubeChannelId ? "Open channel" : "Open Studio home"}
          </a>
          <div className="quick-actions" role="group" aria-label="Quick outcome actions">
            {quickActions.map((action) => (
              <button
                className={`quick-action ${action.toLowerCase()}${isRecommendedQuickAction(result, action) ? " recommended" : ""}`}
                key={action}
                title={`Mark ${quickActionLabel(action)} done`}
                disabled={Boolean(quickSaving)}
                onClick={() => onQuickAction(run, action)}
              >
                {quickSaving === `${run.testRunId}:${action}` ? "..." : quickActionLabel(action)}
              </button>
            ))}
          </div>
        </div>
        <div className="card-secondary-actions">
          <button className="done-button" onClick={() => onDone(run)}>
            <Check size={17} />
            More outcomes
          </button>
          <button
            className="ignore-button"
            onClick={() => onIgnore(run)}
            disabled={quickSaving === `${run.testRunId}:IGNORE`}
          >
            <X size={15} />
            {quickSaving === `${run.testRunId}:IGNORE` ? "Ignoring" : "Not relevant"}
          </button>
        </div>
      </div>
    </article>
  );
}

function CardVisual({ run, result }) {
  const channel = displayChannel(run);
  if (run.testType === "title" && Object.keys(run.options || {}).length) {
    return (
      <div className="card-visual title-option-visual">
        {["A", "B", "C"]
          .filter((key) => run.options?.[key])
          .map((key) => (
            <div className={`title-option-card option-${key.toLowerCase()}`} key={key}>
              <strong>{key}</strong>
              <span>{run.options[key]}</span>
            </div>
          ))}
      </div>
    );
  }

  const thumbnailKeys = ["A", "B", "C"].filter((key) => run.thumbnailPreviews?.[key]);
  if (run.testType === "thumbnail" && thumbnailKeys.length) {
    return (
      <div className={`card-visual thumbnail-visual-grid count-${thumbnailKeys.length}`}>
        {thumbnailKeys.map((key) => (
          <figure className={`option-${key.toLowerCase()}`} key={key}>
            <img src={run.thumbnailPreviews[key]} alt={`Thumbnail ${key}`} loading="lazy" />
            <figcaption>{key}</figcaption>
          </figure>
        ))}
      </div>
    );
  }

  if (run.currentYoutubeThumbnailUrl) {
    return (
      <div className="card-visual has-image">
        <img src={run.currentYoutubeThumbnailUrl} alt="" />
        <span>{run.testType === "thumbnail" ? "Current only · variants unavailable" : "Current YouTube thumbnail"}</span>
      </div>
    );
  }
  if (run.finishEventValid !== false && run.finishEventText && (run.unregistered || isAppManagedRun(run))) {
    return <div className="signal-excerpt">
      <strong><BellRing size={14} />{finishSignalSourceName(run.finishEventSource) || "Studio signal"}</strong>
      <span>{run.finishEventText.slice(0, 380)}</span>
    </div>;
  }
  return (
    <div className="card-visual visual-placeholder">
      <strong>{channelInitials(channel)}</strong>
      <em>Preview unavailable</em>
    </div>
  );
}

function DetailDrawer({ run, onClose, opened, onStudioOpen, onAcceptMatch, onResolve, quickSaving }) {
  const possible = run.queueStatus === "possible_finish";
  return (
    <aside className="drawer">
      <button className="icon-button drawer-close" onClick={onClose} title="Close details">
        <X size={18} />
      </button>
      <p className="eyebrow">{displayChannel(run)}</p>
      <h2>{run.videoTitle || run.currentYoutubeTitle || run.videoId || "Unidentified Studio signal"}</h2>
      {possible ?
        <CaseDecision key={run.caseId + ":" + run.caseRevision} run={run} opened={opened} onStudioOpen={onStudioOpen}
          busy={Boolean(quickSaving)} onResolve={onResolve}/> :
        <TestDetails run={run} opened={opened} onStudioOpen={onStudioOpen} onAcceptMatch={onAcceptMatch}
          onResolve={onResolve} quickSaving={quickSaving}/>}
    </aside>
  );
}

function TestDetails({ run, opened, onStudioOpen, onAcceptMatch, onResolve, quickSaving }) {
  const destination = studioDestination(run);
  return (
    <>
      <div className="detail-status">
        <span className={`badge ${statusKey(run)}`}>{SECTION_LABELS[statusKey(run)] || titleCase(statusKey(run))}</span>
        <strong>{evidenceResultLabel(run)}</strong>
      </div>
      <a
        className={`studio-button wide${opened ? " opened" : ""}`}
        href={destination}
        target="_blank"
        rel="noreferrer"
        onClick={() => onStudioOpen(run)}
      >
        {opened ? <Check size={18} /> : <ExternalLink size={18} />}
        {opened ? "Opened Studio" : destination.includes("/video/") ? "Open Studio" : destination.includes("/channel/") ? "Open channel" : "Open Studio home"}
      </a>
      {run.caseId && run.queueStatus === "confirmed_finished" && run.finishEventId && <>
        <CaseFacts run={run}/>
        <CaseControls key={run.caseId + ":" + run.caseRevision} run={run} busy={Boolean(quickSaving)} onResolve={onResolve}/>
      </>}
      <FinishEvidence run={run} />
      <div className="detail-grid">
        <Info label="Video ID" value={destination.includes("/video/") ? run.videoId || run.verificationVideoId : "Not identified"} />
        {run.duplicateCount ? <Info label="Merged copies" value={`${run.duplicateCount + 1} equivalent sheet rows`} /> : null}
        <Info label="Test type" value={titleCase(run.testType || "unknown")} />
        <Info label="Test lasted" value={testDurationLabel(run)} />
        {!run.notificationOnly && <Info label="Extension" value={run.connectorCovered ? `Watching${run.connectorActorName ? ` by ${run.connectorActorName}` : ""}` : "Not watching"} />}
      </div>
      {run.unregistered || run.signalResolution?.suggestions?.length ? (
        <section className="drawer-section">
          <h3>Sheet Match</h3>
          <p className="muted">{run.signalResolution?.reason || "No matching A/B sheet row found."}</p>
          {run.signalResolution?.suggestions?.length ? (
            <div className="match-suggestion-list">
              {run.signalResolution.suggestions.map((suggestion) => (
                <div className="match-suggestion-card" key={suggestion.testRunId}>
                  <div>
                    <strong>{suggestion.title || suggestion.videoId}</strong>
                    <span>
                      {suggestion.channel || "Unknown channel"} · {titleCase(suggestion.testType || "test")} · {suggestion.sheetName || "Sheet"} row {suggestion.rowNumber || "?"}
                    </span>
                    <em>{suggestion.reason} · {Math.round(Number(suggestion.score || 0) * 100)}% confidence</em>
                  </div>
                  {!run.caseId && <button
                    className="secondary-button"
                    type="button"
                    onClick={() => onAcceptMatch?.(run, suggestion)}
                    disabled={quickSaving === `${run.testRunId}:MATCH`}
                  >
                    {quickSaving === `${run.testRunId}:MATCH` ? "Matching" : "Accept match"}
                  </button>}
                </div>
              ))}
            </div>
          ) : (
            <p className="muted">No strong sheet candidate found.</p>
          )}
          {run.signalResolution?.youtubeCandidates?.length ? (
            <div className="youtube-candidate-note">
              <strong>YouTube API candidates</strong>
              {run.signalResolution.youtubeCandidates.map((candidate) => (
                <span key={candidate.videoId}>
                  {candidate.title} · {candidate.channel || "Unknown channel"} · {Math.round(Number(candidate.score || 0) * 100)}%
                </span>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
      <section className="drawer-section">
        <h3>Options</h3>
        {run.testType === "thumbnail" && Object.keys(run.thumbnailPreviews || {}).length ? (
          ["A","B","C"].filter(key => run.thumbnailPreviews[key]).map(key => (
            <div className="option-row" key={key}>
              <strong>{key}</strong>
              <img className="current-thumb" src={run.thumbnailPreviews[key]} alt={`Thumbnail ${key}`} />
            </div>
          ))
        ) : Object.entries(run.options || {}).length ? (
          Object.entries(run.options).map(([key, value]) => (
            <div className="option-row" key={key}>
              <strong>{key}</strong>
              <span>{value || "Blank"}</span>
            </div>
          ))
        ) : (
          <p className="muted">{run.testType === "thumbnail" ? "Test images unavailable. The current YouTube thumbnail is shown separately." : "No text options in the sheet row."}</p>
        )}
      </section>
      <section className="drawer-section">
        <h3>Watch-Time Share</h3>
        {Object.entries(run.watchTimeShare || {}).map(([key, value]) => (
          <div className="option-row" key={key}>
            <strong>{key}</strong>
            <span>{formatShare(value)}</span>
          </div>
        ))}
      </section>
      <section className="drawer-section">
        <h3>Current YouTube</h3>
        <p>{run.currentYoutubeTitle || "Not fetched"}</p>
        {run.currentYoutubeThumbnailUrl ? (
          <img className="current-thumb" src={run.currentYoutubeThumbnailUrl} alt="Current YouTube thumbnail" />
        ) : null}
      </section>
      {run.troubles?.length ? (
        <section className="drawer-section">
          <h3>Source Issues</h3>
          {run.troubles.map((trouble) => (
            <p className="issue" key={trouble.code}>
              <strong>{trouble.code}</strong> {trouble.message}
            </p>
          ))}
        </section>
      ) : null}
    </>
  );
}

function DoneModal({ run, initialAction = "", onClose, onDone }) {
  const [action, setAction] = useState(initialAction);
  const needsRetestConfirmation = requiresRetestConfirmation(run);
  const [retestConfirmed, setRetestConfirmed] = useState(!needsRetestConfirmation);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function submit() {
    if (busy) return;
    setError("");
    if (!action) {
      setError("Choose the outcome.");
      return;
    }
    if (needsRetestConfirmation && !retestConfirmed) {
      setError("Confirm this is a separate retest run.");
      return;
    }
    setBusy(true);
    try {
      await onDone(action, needsRetestConfirmation && retestConfirmed);
    } catch (err) {
      setError(err.message || "Could not verify the save. Check History.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <DetectorDialog onClose={onClose} busy={busy} label="Record outcome">
      <div className="modal">
        <button className="icon-button modal-close" disabled={busy} onClick={onClose} aria-label="Close" title="Close">
          <X size={18} />
        </button>
        <p className="eyebrow">Record outcome</p>
        <h2>{run.videoTitle || run.videoId}</h2>
        <OutcomePicker value={action} onChange={setAction} disabled={busy} run={run} variants={reviewVariants(run)}/>
        {needsRetestConfirmation ? (
          <label className="check-row">
            <input
              type="checkbox"
              checked={retestConfirmed}
              onChange={(event) => setRetestConfirmed(event.target.checked)}
            />
            This is a separate retest run for the same video.
          </label>
        ) : null}
        {error ? <p className="form-error">{error}</p> : null}
        <button className="primary-button wide" onClick={submit} disabled={busy || !action || !retestConfirmed}>
          {busy ? "Saving" : "Save outcome"}
        </button>
      </div>
    </DetectorDialog>
  );
}

function MissedNotificationModal({ scanChannels, viewChannel, scanType, onClose, onImport }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState(null);
  const scopedChannels = scanChannels.length ? scanChannels : viewChannel !== "all" ? [viewChannel] : [];
  const scopeLabel = [
    scopedChannels.length ? scopedChannels.join(", ") : "all channels",
    scanType !== "all" ? `${titleCase(scanType)} tests` : "all tests"
  ].join(" · ");

  async function submit() {
    setError("");
    setResult(null);
    if (text.trim().length < 20) {
      setError("Paste the visible YouTube notification text first.");
      return;
    }
    setBusy(true);
    try {
      const payload = await onImport(text);
      setResult(payload);
    } catch (err) {
      setError(err.message || "Could not import notification text.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <DetectorDialog onClose={onClose} busy={busy} label="Import notifications">
      <div className="modal missed-notification-modal">
        <button className="icon-button modal-close" disabled={busy} onClick={onClose} aria-label="Close" title="Close">
          <X size={18} />
        </button>
        <p className="eyebrow">Missed finish signals</p>
        <h2>Paste YouTube bell text</h2>
        <p className="muted">
          Use this when the bell shows finished A/B tests but the extension scan captures zero candidates. The app parses all A/B lines and auto-matches them to sheet rows.
        </p>
        <div className="scope-note">
          <span>Import scope</span>
          <strong>{scopeLabel}</strong>
        </div>
        <textarea
          value={text}
          rows={10}
          spellCheck={false}
          placeholder="Paste the visible YouTube notifications here..."
          onChange={(event) => setText(event.target.value)}
        />
        {result ? (
          <div className="import-result-grid">
            <span><strong>{result.received || 0}</strong> found</span>
            <span><strong>{result.matched || 0}</strong> matched</span>
            <span><strong>{result.unmatched || 0}</strong> unregistered</span>
            <span><strong>{result.ignored || 0}</strong> ignored</span>
          </div>
        ) : null}
        {error ? <p className="form-error">{error}</p> : null}
        <div className="modal-actions">
          <button className="primary-button" onClick={submit} disabled={busy}>
            {busy ? "Importing" : "Import finish signals"}
          </button>
          {result ? (
            <button className="secondary-button" onClick={onClose}>
              Done
            </button>
          ) : null}
        </div>
      </div>
    </DetectorDialog>
  );
}

function Info({ label, value }) {
  return (
    <div className="info-cell">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function requiresRetestConfirmation(run) {
  return Boolean(run.possibleRetest && !run.latestAction);
}

function ChannelAvatar({ channel, logoUrl, size = "small" }) {
  const label = channel || "Unknown channel";
  const [failed, setFailed] = useState("");
  if (logoUrl && failed !== logoUrl) {
    return <img className={`channel-avatar ${size}`} src={logoUrl} alt="" loading="lazy" onError={() => setFailed(logoUrl)} />;
  }
  return <span className={`channel-avatar fallback ${size}`}>{channelInitials(label)}</span>;
}

function groupRuns(runs, { groupOtherChannels = false, today } = {}) {
  const map = new Map();
  for (const run of runs) {
    const channel = displayChannel(run) || "Unknown channel";
    const groupKey = groupOtherChannels && !isPriorityChannel(channel) ? OTHER_CHANNELS_LABEL : channel;
    if (!map.has(groupKey)) {
      map.set(groupKey, {
        channel: groupKey,
        count: 0,
        channelLogoUrl: "",
        originalChannels: new Set(),
        sections: {}
      });
    }
    const group = map.get(groupKey);
    group.count += 1;
    group.originalChannels.add(channel);
    if (!group.channelLogoUrl && groupKey !== OTHER_CHANNELS_LABEL && run.youtubeChannelThumbnailUrl) {
      group.channelLogoUrl = run.youtubeChannelThumbnailUrl;
    }
    const key = queueSection(run, today);
    group.sections[key] ||= [];
    group.sections[key].push(run);
  }
  for (const group of map.values()) {
    for (const runs of Object.values(group.sections)) {
      runs.sort(compareRunsWithinSection);
    }
  }
  return Array.from(map.values())
    .map((group) => ({ ...group, channelCount: group.originalChannels.size }))
    .sort(compareGroups);
}

function buildBoardLanes(runs) {
  const laneNames = [...CHANNEL_PRIORITY, OTHER_CHANNELS_LABEL];
  const map = new Map(laneNames.map((channel) => [channel, {
    channel,
    runs: [],
    logoUrl: ""
  }]));
  for (const run of runs) {
    const channel = displayChannel(run) || "Unknown channel";
    const laneKey = isPriorityChannel(channel) ? channel : OTHER_CHANNELS_LABEL;
    const lane = map.get(laneKey) || map.get(OTHER_CHANNELS_LABEL);
    lane.runs.push(run);
    if (!lane.logoUrl && laneKey !== OTHER_CHANNELS_LABEL && run.youtubeChannelThumbnailUrl) {
      lane.logoUrl = run.youtubeChannelThumbnailUrl;
    }
  }
  return Array.from(map.values())
    .filter((lane) => lane.runs.length)
    .map((lane) => ({
      ...lane,
      runs: lane.runs.sort(compareBoardRuns)
    }));
}

function compareBoardRuns(a, b) {
  const statusRank = boardStatusRank(statusKey(a)) - boardStatusRank(statusKey(b));
  if (statusRank !== 0) return statusRank;
  return compareRunsWithinSection(a, b);
}

function boardStatusRank(status) {
  const order = [
    "action_conflict",
    "confirmed_finished",
    "possible_finish",
    "applied_change_observed",
    "past_due_check",
    "uncovered",
    "watching",
    "missing_data"
  ];
  const index = order.indexOf(status);
  return index >= 0 ? index : order.length;
}

function boardCoverageForLane({ lane, connectorConfig, connectorStatus }) {
  if (lane.channel === OTHER_CHANNELS_LABEL) return { state: "neutral", label: "Mixed coverage" };
  const coverage = buildConnectorCoverage({
    connectorConfig,
    connectorStatus,
    runs: lane.runs,
    selectedChannel: lane.channel
  });
  const item = coverage.channels.find((candidate) => sameChannel(candidate.channel, lane.channel));
  return item || { state: "missing", label: "Extension not connected" };
}

function compareRunsWithinSection(a, b) {
  const typeRank = testTypeRank(a.testType) - testTypeRank(b.testType);
  if (typeRank !== 0) return typeRank;
  return runSortTime(b) - runSortTime(a);
}

function testTypeRank(type) {
  if (type === "thumbnail") return 0;
  if (type === "title") return 1;
  return 2;
}

function runSortTime(run) {
  const value = run.firstConfirmedAt || run.firstObservedAt || run.finishEventOccurredAt || run.finishEventAt || run.finishDate || run.startDate || "";
  const time = new Date(value).valueOf();
  return Number.isFinite(time) ? time : 0;
}

function displayChannel(runOrChannel) {
  if (typeof runOrChannel === "string") return canonicalChannelName(runOrChannel);
  return runOrChannel ? reviewChannel(runOrChannel) : "";
}

function isPriorityChannel(channel) {
  const canonical = displayChannel(channel);
  return CHANNEL_PRIORITY.includes(canonical);
}

function isPrimaryScanChannel(channel) {
  const canonical = displayChannel(channel);
  return ["Jotform", "AI Agents Podcast", "AI Agents", "Apps"].includes(canonical);
}

function compareGroups(a, b) {
  if (a.channel === OTHER_CHANNELS_LABEL && b.channel !== OTHER_CHANNELS_LABEL) return 1;
  if (b.channel === OTHER_CHANNELS_LABEL && a.channel !== OTHER_CHANNELS_LABEL) return -1;
  return compareChannels(a.channel, b.channel);
}

function statusKey(run) {
  return run.queueStatus || run.status || "needs_review";
}

function queueSection(run, today) {
  return manualCheckView(run, today) || statusKey(run);
}

function matchesQueueView(run, filter, today) {
  if (filter === "past_due_check" || filter === "historical_manual") {
    return manualCheckView(run, today) === filter;
  }
  return matchesDetectorScope(run, "all", filter, matchesResultFilter);
}

function matchesResultFilter(run, filter) {
  if (run.queueStatus === "possible_finish") return filter === "possible_finish" || filter === "actionable";
  if (filter === "actionable") {
    return isActionableQueueStatus(run.queueStatus);
  }
  if (filter === "disputed") return run.evidenceDisputed;
  if (filter === "unknown_result") {
    return !run.evidenceDisputed && canonicalResultCard(run).key === "unknown_result" &&
      (run.unregistered || run.queueStatus === "confirmed_finished" || cardResult(run).key === "unknown_result");
  }
  if (filter === "action_conflict") return run.queueStatus === "action_conflict";
  if (filter === "confirmed") return run.queueStatus === "confirmed_finished";
  if (filter === "observed") return run.queueStatus === "applied_change_observed";
  if (filter === "watching") return run.queueStatus === "watching";
  if (filter === "uncovered") return run.queueStatus === "uncovered";
  return cardResult(run).key === filter;
}

function suggestRunsForEvent(event, runs) {
  return [...runs]
    .map((run) => ({
      run,
      score: eventRunSuggestionScore(event, run)
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || runSortTime(b.run) - runSortTime(a.run))
    .map((item) => item.run);
}

function eventRunSuggestionScore(event, run) {
  let score = 0;
  if (event.videoId && run.videoId === event.videoId) score += 100;
  if (event.channel && sameChannel(event.channel, run.channel)) score += 25;
  const eventTitle = normalizeText(event.videoTitle || event.rawText || "");
  const candidates = [run.videoTitle, run.currentYoutubeTitle, ...(Object.values(run.options || {}))]
    .map(normalizeText)
    .filter(Boolean);
  for (const candidate of candidates) {
    if (eventTitle && candidate && (eventTitle.includes(candidate) || candidate.includes(eventTitle))) {
      score += 50;
      break;
    }
    const overlap = tokenOverlap(eventTitle, candidate);
    if (overlap >= 0.6) score += Math.round(overlap * 40);
  }
  if (run.queueStatus === "watching" || run.queueStatus === "uncovered") score += 4;
  return score;
}

function tokenOverlap(a, b) {
  const left = new Set(normalizeText(a).split(" ").filter((token) => token.length >= 3));
  const right = new Set(normalizeText(b).split(" ").filter((token) => token.length >= 3));
  if (!left.size || !right.size) return 0;
  const overlap = [...left].filter((token) => right.has(token)).length;
  return overlap / Math.min(left.size, right.size);
}

function outcomeLabel(run) {
  if (run.evidenceDisputed) return "Studio reported different results for this test. Verify the outcome before deciding.";
  if (run.queueStatus === "action_conflict") return `Saved: ${run.latestAction || "unknown"}. ${resultSource(run) || "Recorded result"}: ${sheetResultText(run)}. Resolve before closing.`;
  if (run.unregistered) return "Studio finish without a unique test match.";
  if (run.uncertainVideo) return "Studio reported a finish, but the video match is uncertain.";
  if (isAppManagedRun(run)) return run.testType === "unknown" ? "Studio did not specify title or thumbnail." : "Confirmed in YouTube Studio.";
  if (run.queueStatus === "confirmed_finished") {
    if (run.finishEventSource === "studio_page_status") return "Studio edit page says this test finished";
    if (isStudioFinishSignalSource(run.finishEventSource)) return "Studio notification confirmed this test finished";
    return "Explicit sheet finish/result signal";
  }
  if (run.queueStatus === "applied_change_observed") return "Visible YouTube metadata changed to a B/C option";
  if (run.queueStatus === "past_due_check") return "No real finish signal yet; open Studio only if you want a manual check";
  if (run.queueStatus === "uncovered") return "No recent verified Studio read for this channel";
  if (run.queueStatus === "watching") return "Active test; no real finish signal yet";
  if (run.status === "result_logged") return "Result already entered in sheet";
  if (run.status === "sheet_marked_done") return "Marked done in sheet";
  if (run.status === "missing_data") return "Missing source data";
  return run.winnerReason || titleCase(run.status);
}

function isAppManagedRun(run) {
  return run?.sourceKind === "app_registry";
}

function isCachedSourceWarning(value) {
  const text = String(value || "").toLowerCase();
  return text.includes("cached rows") || text.includes("could not be read") || text.includes("not publicly readable");
}

function cardResult(run) {
  if (run.evidenceDisputed) return {key: "unknown_result", label: "Verify result", tone: "warn"};
  const canonical = canonicalResultCard(run);
  if (run.unregistered) {
    return {
      key: canonical.key === "unknown_result" ? "unregistered" : canonical.key,
      label: canonical.label,
      value: canonical.key === "unknown_result" ? "No unique sheet match" : canonical.value,
      tone: canonical.tone
    };
  }
  if (run.queueStatus === "action_conflict") {
    return { key: "action_conflict", label: "Conflict", value: `Saved vs ${resultSource(run) || "recorded"}`, tone: "danger" };
  }
  if (run.queueStatus === "confirmed_finished") {
    return canonical.key === "unknown_result"
      ? {
          key: "confirmed",
          label: "Confirmed · result unknown",
          value:
            highestShareDescription(run.highestShareVariant) ||
            signalSourceLabel(run),
          tone: "success"
        }
      : canonical;
  }
  if (run.queueStatus === "applied_change_observed") {
    const applied = run.youtubeAppliedVariant ||
      String(run.finishEventOutcome || "").match(/^applied_([abc])$/i)?.[1]?.toUpperCase() ||
      "";
    return {
      key: "observed",
      label: applied ? `Applied ${applied} observed` : "B/C observed",
      value: "Applied variant, not a YouTube result",
      tone: "info"
    };
  }
  if (run.queueStatus === "past_due_check") {
    return { key: "past_due_check", label: "Manual check", value: "Backup check", tone: "manual" };
  }
  if (run.queueStatus === "uncovered") {
    return { key: "uncovered", label: "Needs signal", value: "Extension needed", tone: "warning" };
  }
  if (run.queueStatus === "watching") {
    return { key: "watching", label: "Watching", value: "No finish signal", tone: "neutral" };
  }
  if (run.status === "missing_data") {
    return { key: "missing_data", label: "Cannot determine", value: "Missing data", tone: "danger" };
  }
  if (canonical.key !== "unknown_result") return canonical;
  if (run.status === "result_logged") {
    return { key: "logged", label: "Logged", value: "Already in sheet", tone: "neutral" };
  }
  if (run.status === "sheet_marked_done") {
    return { key: "logged", label: "Done", value: "Marked in sheet", tone: "neutral" };
  }
  return {
    key: "unknown_result",
    label: "Result unknown",
    value: highestShareDescription(run.highestShareVariant) || "Review in Studio",
    tone: "neutral"
  };
}

function sheetResultText(run) {
  if (run.result === "winner" && run.explicitWinnerVariant) return run.explicitWinnerVariant;
  return resultDisplayLabel(run.result, run);
}

function detectedOutcomeLabel(outcome) {
  const text = String(outcome || "");
  const winner = text.match(/^winner_([abc])$/i);
  if (winner) {
    const option = winner[1].toUpperCase();
    return { key: "winner", label: `Winner ${option}`, tone: "success" };
  }
  if (text === "no_clear" || text === "inconclusive") return { key: "no_clear", label: "Inconclusive", tone: "warning" };
  if (text === "performed_same") return { key: "no_clear", label: "Performed similarly", tone: "warning" };
  if (text === "winner") return { key: "winner", label: "YouTube winner", tone: "success" };
  if (text === "finished_unknown") return { key: "unknown_result", label: "Result unknown", tone: "neutral" };
  const applied = text.match(/^applied_([abc])$/i);
  if (applied) return { key: "observed", label: `Applied ${applied[1].toUpperCase()} observed`, tone: "info" };
  return { key: "", label: "", tone: "" };
}

function canonicalResultCard(run) {
  const source = resultSource(run);
  const basis = source ? `Explicit ${source} result` : run.resultEvidence === "inferred_legacy" ? "Legacy inference" : "Source not recorded";
  if (run.result === "winner") {
    return {
      key: "winner",
      label: evidenceResultLabel(run),
      value: basis,
      tone: source ? "success" : "neutral"
    };
  }
  if (run.result === "performed_same" || run.result === "inconclusive") {
    return {
      key: "no_clear",
      label: resultDisplayLabel(run.result, run),
      value: basis,
      tone: "warning"
    };
  }
  if (run.result === "cancelled") {
    return { key: "cancelled", label: "Cancelled", value: basis, tone: "neutral" };
  }
  if (run.result === "running") {
    return { key: "running", label: "Running", value: basis, tone: "neutral" };
  }
  return {
    key: "unknown_result",
    label: "Result unknown",
    value: highestShareDescription(run.highestShareVariant) || "No explicit YouTube result",
    tone: "neutral"
  };
}

function quickActionOptions(run) {
  if (run.queueStatus === "possible_finish") return [];
  return [...reviewVariants(run), "NO_CLEAR"];
}

function quickActionLabel(action) {
  return action === "NO_CLEAR" ? "No clear" : action;
}

function ConflictResolutionPrompt({ run, busy, onResolve }) {
  if (run.queueStatus !== "action_conflict" || run.evidenceDisputed) return null;
  const sheetAction = explicitOutcomeAction({
    result: run.result,
    resultEvidence: run.resultEvidence,
    explicitWinnerVariant: run.explicitWinnerVariant
  });
  if (!sheetAction) return null;
  const saving = busy === `${run.testRunId}:${sheetAction}`;
  return (
    <div className="conflict-resolution-prompt">
      <span>
        <strong>{resultSource(run)} result: {sheetAction}</strong>
        <em>Replace the saved {run.latestAction || "tool"} decision and close this conflict.</em>
      </span>
      <button
        type="button"
        disabled={Boolean(busy)}
        onClick={() => onResolve(run, sheetAction)}
      >
        {saving ? "Fixing..." : `Use ${resultSource(run)} result ${sheetAction}`}
      </button>
    </div>
  );
}

function isRecommendedQuickAction(result, action) {
  if (result?.key === "no_clear") return action === "NO_CLEAR";
  if (result?.key !== "winner") return false;
  return result.label?.endsWith(` ${action}`);
}

function isStaleRunningScan(scan) {
  return staleScan(scan);
}

function stillWorkingText(scan, progress) {
  const started = scan?.startedAt ? new Date(scan.startedAt).valueOf() : 0;
  const elapsedSeconds = started ? Math.max(0, Math.round((Date.now() - started) / 1000)) : 0;
  if (elapsedSeconds > 30) {
    return `Still working for ${formatElapsed(elapsedSeconds)}. ${progress?.detail || "Updating queue data."}`;
  }
  return progress?.detail || "Working through sheets, thumbnails, YouTube data, and finish signals.";
}

function formatElapsed(seconds) {
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
}

function hasUsefulDebugSignals(events = []) {
  return events.some((event) => {
    const text = String(event.rawText || "").toLowerCase();
    return Boolean(
      event.videoId ||
        text.includes("a/b test") ||
        text.includes("test completed") ||
        text.includes("finished")
    );
  });
}

function signalDateLabel(run) {
  if (run.finishEventAt) return finishSignalTimeLabel(run);
  if (run.queueStatus === "past_due_check") return "Manual check";
  return run.effectiveFinishDate ? "Sheet " + formatDateWithExactAge(run.effectiveFinishDate) : "No signal yet";
}

function cardSignalDateLabel(run) {
  if (run.reportFinishDate) return "Finished " + exactDaysAgo(run.reportFinishDate + "T00:00:00");
  if (run.firstConfirmedAt && run.queueStatus === "confirmed_finished") {
    return "Confirmed " + (Date.now() - Date.parse(run.firstConfirmedAt) < 86400000
      ? relativeAgeShort(run.firstConfirmedAt) : exactDaysAgo(run.firstConfirmedAt));
  }
  const stamp = run.finishEventOccurredAt || run.finishEventAt;
  if (!stamp) {
    if (run.queueStatus === "past_due_check") return "Manual check";
    return run.effectiveFinishDate ? "Sheet · " + exactDaysAgo(run.effectiveFinishDate + "T00:00:00") : "No signal yet";
  }
  const prefix = run.finishEventNotificationAge ? "About " : !run.finishEventOccurredAt ? "Seen " : "";
  const age = Date.now() - Date.parse(stamp);
  return prefix + (age < 86400000 ? relativeAgeShort(stamp) : exactDaysAgo(stamp));
}

function finishSignalTimeLabel(run) {
  if (run.reportFinishDate) return "Studio finish " + formatDateWithExactAge(run.reportFinishDate);
  if (run.finishEventOccurredAt) return (run.finishEventNotificationAge ? "Estimated " : "") + formatDateTimeWithExactAge(run.finishEventOccurredAt);
  return run.finishEventAt ? "Observed " + formatDateTimeWithExactAge(run.finishEventAt) : "No timestamp";
}

function signalSourceLabel(run) {
  if (run.unregistered) return "Studio signal only";
  const eventSource = finishSignalSourceName(run.finishEventSource);
  if (eventSource) return eventSource;
  if (run.queueStatus === "past_due_check") return "Manual backup";
  if (run.queueStatus === "confirmed_finished" && run.effectiveFinishDate) return "Sheet finish date";
  if (run.queueStatus === "watching") return "Watching";
  if (run.queueStatus === "uncovered") return "Uncovered";
  return "No signal";
}

function testDurationLabel(run) {
  const endDate = signalEndDate(run);
  if (!run.startDate || !endDate) return "Unknown";
  const start = new Date(`${run.startDate}T00:00:00`);
  const end = new Date(endDate);
  if (Number.isNaN(start.valueOf()) || Number.isNaN(end.valueOf()) || end < start) return "Unknown";
  const days = Math.round((end - start) / 86400000);
  const estimated = endDate === run.finishEventOccurredAt && run.finishEventNotificationAge;
  return days === 0 ? "Under a day" : (estimated ? "About " : "") + days + (days === 1 ? " day" : " days");
}

function signalEndDate(run) {
  if (run.reportFinishDate) return run.reportFinishDate + "T00:00:00";
  if (run.finishEventValid !== false && run.finishEventSource && run.finishEventSource !== "metadata" && run.finishEventOccurredAt) return run.finishEventOccurredAt;
  return run.finishDate ? run.finishDate + "T00:00:00" : "";
}

function matchStateLabel(run) {
  if (run.queueStatus === "confirmed_finished") return "Confirmed";
  if (run.queueStatus === "applied_change_observed") return "Observed";
  if (run.queueStatus === "past_due_check") return "Manual check";
  if (run.queueStatus === "watching" || run.queueStatus === "uncovered") return "Open";
  if (["result_logged", "sheet_marked_done", "winner_found", "no_clear"].includes(run.status)) return "Sheet logged";
  return titleCase(run.queueStatus || run.status || "row");
}

function formatSuggestion(suggestion) {
  if (!suggestion) return "";
  const row = suggestion.rowNumber ? `row ${suggestion.rowNumber}` : "sheet row";
  return `${suggestion.channel || "Unknown"} · ${titleCase(suggestion.testType || "test")} · ${row}`;
}

function latestExtensionScanReceipt(items = []) {
  const receipts = items
    .map((item) => ({
      connector: item,
      scan: item.payload?.lastStudioScan || null
    }))
    .filter((item) => item.scan?.checkedAt);
  if (!receipts.length) return null;
  return receipts.sort((a, b) => new Date(b.scan.checkedAt).valueOf() - new Date(a.scan.checkedAt).valueOf())[0];
}

function buildConnectorCoverage({ connectorConfig, connectorStatus, runs, selectedChannel, selectedChannels = [] }) {
  const channels = coverageChannelNames({ connectorConfig, runs, selectedChannel, selectedChannels });
  const activeStatuses = connectorStatus.filter((item) => item.active);
  const openUrls = activeStatuses.flatMap((item) => item.payload?.studioTabUrls || []).filter(Boolean);
  const openTabs = activeStatuses.flatMap((item) => item.payload?.studioTabs || []).filter(Boolean);
  const latestVersion = connectorConfig?.latestExtensionVersion || "";
  const hasCurrentVersion = Boolean(
    latestVersion && activeStatuses.some((item) => !isOlderVersion(item.version || "", latestVersion))
  );
  const outdated = hasCurrentVersion
    ? []
    : activeStatuses
        .map((item) => item.version || "")
        .filter((version) => latestVersion && isOlderVersion(version, latestVersion));
  const wrongStudioTabOpen = Boolean(
    openUrls.length &&
      connectorConfig?.watcherTabs?.length &&
      !connectorConfig.watcherTabs.some((tab) =>
        openUrls.some((url) => sameStudioTarget(url, tab.url)) ||
        openTabs.some((openTab) => sameChannel(openTab.channel, tab.label))
      )
  );
  const receipts = coverageReceipts(activeStatuses);
  const statuses = channels.map(channel => {
    const watcher = findWatcherForChannel(channel, connectorConfig?.watcherTabs || []);
    const id = watcher?.channelId || watcher?.url?.match(/channel\/([^/?#]+)/)?.[1];
    const proof = channelProof(receipts, channel, id);
    if (!proof) return {channel, state: "missing", label: "No recent verified read"};
    const lastCheckedAt = proof.checkedAt;
    const label = proof.committed ? "Verified" : proof.error || "Partial check";
    return {channel, state: proof.committed ? "watching" : "heartbeat", lastCheckedAt,
      label: label + " · " + relativeAgeShort(lastCheckedAt)};
  });

  const watching = statuses.filter((item) => item.state === "watching").length;
  const heartbeatOnly = statuses.filter((item) => item.state === "heartbeat").length;
  const missing = statuses.filter((item) => item.state === "missing").length;

  if (!connectorConfig?.configured) {
    return {
      tone: "danger",
      title: "Extension setup needed",
      message: "Scan can still read Sheets and YouTube, but Studio finish notifications will not be captured.",
      channels: statuses
    };
  }
  if (!activeStatuses.length) {
    return {
      tone: "danger",
      title: "Extension is not connected",
      message: "Scan can still run, but real Studio finish notifications will not be captured until the extension checks in.",
      channels: statuses
    };
  }
  if (missing || heartbeatOnly) {
    return {
      tone: "warn",
      title: "Studio coverage incomplete",
      message:
        wrongStudioTabOpen
          ? "Open the watched channels from the extension so real finish notifications are captured for the right channels."
          : "Scan will still update sheet and YouTube data, but channels without an open Studio tab may miss real finish notifications.",
      versionWarning: outdated.length
        ? `Extension update available. Active version ${outdated[0]}, latest ${latestVersion}.`
        : "",
      channels: statuses
    };
  }
  return {
    tone: "ok",
    title: "Selected channels verified",
    message: `${watching} channel${watching === 1 ? " is" : "s are"} verified by recent Studio reads.`,
    versionWarning: outdated.length
      ? `Extension update available. Active version ${outdated[0]}, latest ${latestVersion}.`
      : "",
    channels: statuses
  };
}

function isOlderVersion(current, latest) {
  const a = String(current || "0").split(".").map((item) => Number(item) || 0);
  const b = String(latest || "0").split(".").map((item) => Number(item) || 0);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] || 0) < (b[index] || 0)) return true;
    if ((a[index] || 0) > (b[index] || 0)) return false;
  }
  return false;
}

function isFreshExtensionScan(value) {
  if (!value) return false;
  const time = new Date(value).valueOf();
  if (!Number.isFinite(time)) return false;
  return Date.now() - time < 2 * 60 * 60 * 1000;
}

function relativeAgeShort(value) {
  if (!value) return "";
  const time = new Date(value).valueOf();
  if (!Number.isFinite(time)) return "";
  const minutes = Math.max(0, Math.floor((Date.now() - time) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function coverageChannelNames({ connectorConfig, runs, selectedChannel, selectedChannels = [] }) {
  if (selectedChannel && selectedChannel !== "all") return [selectedChannel];
  if (selectedChannels.length) return Array.from(new Set(selectedChannels.map(displayChannel))).filter(Boolean).sort(compareChannels);
  const names = new Set();
  for (const channel of connectorConfig?.channels || []) {
    if (channel) names.add(displayChannel(channel));
  }
  for (const tab of connectorConfig?.watcherTabs || []) {
    if (tab.label) names.add(displayChannel(tab.label));
  }
  for (const run of runs || []) {
    const channel = displayChannel(run);
    if (isPriorityChannel(channel)) names.add(channel);
  }
  return Array.from(names).filter(Boolean).sort(compareChannels);
}

function findWatcherForChannel(channel, watcherTabs) {
  return watcherTabs.find((tab) => sameChannel(tab.label, channel)) || null;
}

function sameStudioTarget(openUrl, watcherUrl) {
  const open = String(openUrl || "").replace(/\/+$/, "");
  const watcher = String(watcherUrl || "").replace(/\/+$/, "");
  const watcherChannelId = watcher.match(/(UC[A-Za-z0-9_-]{10,})/)?.[1] || "";
  if (watcherChannelId) return open.includes(watcherChannelId);
  return watcher ? open.startsWith(watcher) : false;
}

function sameChannel(a, b) {
  return normalizeText(displayChannel(a)) === normalizeText(displayChannel(b));
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function channelHue(value) {
  const text = String(value || "channel");
  let hash = 0;
  for (let idx = 0; idx < text.length; idx += 1) {
    hash = (hash * 31 + text.charCodeAt(idx)) % 360;
  }
  return hash;
}

function channelAccent(value) {
  const channel = displayChannel(value);
  if (CHANNEL_ACCENTS.has(channel)) return CHANNEL_ACCENTS.get(channel);
  const index = Math.abs(channelHue(channel)) % DEFAULT_CHANNEL_ACCENTS.length;
  return DEFAULT_CHANNEL_ACCENTS[index];
}

function scanChipStyle(channel) {
  if (!channel || channel === "all") {
    return { "--scan-accent": "var(--muted)" };
  }
  return { "--scan-accent": channelAccent(channel) };
}

function channelInitials(value) {
  const words = String(value || "Unknown")
    .split(/\s+/)
    .filter(Boolean);
  return words
    .slice(0, 2)
    .map((word) => word[0])
    .join("")
    .toUpperCase();
}

function formatShare(value) {
  if (Number.isFinite(value) && value >= 0 && value <= 1) return `${(value * 100).toFixed(1)}%`;
  return "Unavailable";
}

function titleCase(value) {
  return String(value || "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function scanButtonLabel(channel, type, fallback = "Scan Now") {
  const channelPart = Array.isArray(channel)
    ? channel.length === 1
      ? channel[0]
      : channel.length > 1
        ? `${channel.length} channels`
        : ""
    : channel !== "all"
      ? channel
      : "";
  const parts = [
    channelPart,
    type !== "all" ? titleCase(type) : ""
  ].filter(Boolean);
  return parts.length ? `Scan ${parts.join(" · ")}` : fallback;
}

function timingLabel(key) {
  const labels = {
    prepare: "Prepare",
    read_title: "Read titles",
    read_thumbnail: "Read thumbnails",
    thumbnail_export: "Thumbnail export",
    thumbnail_import: "Thumbnail import",
    thumbnail_map: "Thumbnail map",
    youtube_metadata: "YouTube data",
    save_runs: "Save results",
    finish_signals: "Finish signals",
    flag_missing: "Missing rows",
    refresh_queue: "Refresh queue"
  };
  return labels[key] || titleCase(key);
}

function formatDuration(value) {
  const ms = Number(value) || 0;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`;
}

function formatDateTime(value) {
  return new Date(value).toLocaleString([], {
    dateStyle: "medium",
    timeStyle: "short"
  });
}

function formatDateTimeWithExactAge(value) {
  return `${formatDateTime(value)} · ${exactDaysAgo(value)}`;
}

function formatDateWithExactAge(value) {
  return `${value} · ${exactDaysAgo(`${value}T00:00:00`)}`;
}

function exactDaysAgo(value) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return "unknown age";
  const days = Math.max(0, Math.floor((Date.now() - date.getTime()) / 86400000));
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

function normalizeNotificationAgeLabel(value) {
  const rawValue = typeof value === "object" && value
    ? value.label || (Number.isFinite(Number(value.days)) ? `${Number(value.days)} days ago` : "")
    : value;
  const text = String(rawValue || "").trim().toLowerCase();
  const match = text.match(/^(\d+)\s+(minute|hour|day|week|month)s?\s+ago$/);
  if (!match) return text || "";
  const amount = Number(match[1]);
  const unit = match[2];
  if (unit === "day") return `${amount} day${amount === 1 ? "" : "s"} ago`;
  if (unit === "week") {
    const days = amount * 7;
    return `${days} days ago`;
  }
  if (unit === "month") {
    const days = amount * 30;
    return `${days} days ago`;
  }
  return `${amount} ${unit}${amount === 1 ? "" : "s"} ago`;
}

function isBridgeOfflineMessage(value) {
  const text = String(value || "").toLowerCase();
  return text.includes("bridge offline") ||
    text.includes("did not respond from this dashboard page") ||
    isExtensionContextInvalidated(text);
}

function isExtensionContextInvalidated(value) {
  const text = String(value || "").toLowerCase();
  return text.includes("extension context invalidated") ||
    text.includes("context invalidated") ||
    text.includes("extension was reloaded") ||
    text.includes("receiving end does not exist");
}

function requestExtension(type, { timeoutMs = 12000, payload = {} } = {}) {
  if (typeof window === "undefined") return Promise.reject(new Error("Browser extension bridge is unavailable."));
  const requestId = `ytab_${Date.now()}_${Math.random().toString(16).slice(2)}`;
  return new Promise((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      window.removeEventListener("message", onMessage);
      reject(new Error("Extension bridge offline."));
    }, timeoutMs);
    function onMessage(event) {
      if (event.source !== window) return;
      const message = event.data || {};
      if (message.source !== "youtube-ab-tests-extension" || message.requestId !== requestId) return;
      window.clearTimeout(timeout);
      window.removeEventListener("message", onMessage);
      resolve(message.response || {});
    }
    window.addEventListener("message", onMessage);
    window.postMessage({ source: "youtube-ab-tests-app", type, requestId, payload }, window.location.origin);
  });
}

function connectorSupportsDurableJobs(bridge, statuses = []) {
  if (versionAtLeast(bridge?.version, "1.0.0")) return true;
  return statuses.some((item) =>
    item.active && (
      item.payload?.capabilities?.durableJobs === true ||
      versionAtLeast(item.version, "1.0.0")
    )
  );
}

function versionAtLeast(value, minimum) {
  const parse = (input) => String(input || "0").split(".").slice(0, 3).map((item) => Number.parseInt(item, 10) || 0);
  const current = parse(value);
  const target = parse(minimum);
  for (let index = 0; index < 3; index += 1) {
    if (current[index] > target[index]) return true;
    if (current[index] < target[index]) return false;
  }
  return true;
}

function extensionCommandLoadingText(type) {
  if (type === "open-notification-page") return "Opening or reusing YouTube home for automatic bell checks...";
  if (type === "report-missed-notification") return "Sending a debug snapshot from the extension...";
  return "Asking the Chrome extension to check open Studio and YouTube tabs in the background...";
}

function extensionScanSummary(response) {
  const tabs = Array.isArray(response.tabs) ? response.tabs : [];
  const totals = tabs.reduce(
    (summary, tab) => {
      summary.tabs += 1;
      summary.candidates += Number(tab.candidates || 0);
      summary.received += Number(tab.received || 0);
      summary.matched += Number(tab.matched || 0);
      summary.unmatched += Number(tab.unmatched || 0);
      summary.ignored += Number(tab.ignored || 0);
      summary.duplicate += Number(tab.duplicate || 0);
      summary.queued += Number(tab.queued || 0);
      summary.failed += tab.ok === false ? 1 : 0;
      return summary;
    },
    { tabs: 0, candidates: 0, received: 0, matched: 0, unmatched: 0, ignored: 0, duplicate: 0, queued: 0, failed: 0 }
  );
  if (!totals.tabs) return "No Studio or YouTube bell tabs were open.";
  const scopeText = extensionScanScopeText(response.scope);
  const prefix = scopeText ? `${scopeText}: ` : "";
  if (totals.received) {
    return `${prefix}Sent ${totals.received} signal${totals.received === 1 ? "" : "s"}: ${totals.matched} matched, ${totals.unmatched} unregistered, ${totals.ignored} ignored.`;
  }
  if (totals.candidates) {
    if (totals.ignored >= totals.candidates) {
      return `Found ${totals.candidates} A/B-looking text block${totals.candidates === 1 ? "" : "s"}, but ${totals.ignored} were running/non-finish text. Open YouTube home and check the bell again.`;
    }
    if (totals.duplicate) {
      return `Found ${totals.candidates} A/B candidate${totals.candidates === 1 ? "" : "s"}; ${totals.duplicate} were already processed, so no duplicate cards were created.`;
    }
    if (totals.queued) {
      return `Found ${totals.candidates} A/B candidate${totals.candidates === 1 ? "" : "s"}; ${totals.queued} queued for retry.`;
    }
    return `Found ${totals.candidates} A/B candidate${totals.candidates === 1 ? "" : "s"}, but none were accepted by the app. Open Extension for troubleshooting.`;
  }
  if (totals.failed) {
    return `Checked ${totals.tabs} tab${totals.tabs === 1 ? "" : "s"}; ${totals.failed} scan failed. Open Extension for troubleshooting.`;
  }
  return `Checked ${totals.tabs} tab${totals.tabs === 1 ? "" : "s"}; no finish notification text was captured.`;
}

function clampPercent(value) {
  return Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
}

function CopyVideoId({id}) {
  const [status, setStatus] = useState("");
  useEffect(() => {
    if (!status) return;
    const timeout = setTimeout(() => setStatus(""), 2000);
    return () => clearTimeout(timeout);
  }, [status]);
  if (!id) return null;
  return <button type="button" className="mini-icon-button" title={status || "Copy video ID"}
    aria-label={status || "Copy video ID"} onClick={async () => {
      try { await navigator.clipboard.writeText(id); setStatus("Copied"); }
      catch { setStatus("Copy failed: " + id); }
    }}>
    {status === "Copied" ? <Check size={14}/> : <Clipboard size={14}/>}
    {status && <span className="copy-feedback" role="status">{status}</span>}
  </button>;
}

function notifyCheck(operation, warnings) {
  if (!document.hidden) return;
  const problem = operation.refresh === "error" || operation.extension === "warn" || warnings;
  const title = operation.stopped ? "Check stopped" : problem ? "Check needs attention" : "Check complete";
  notifyBrowser(title, operation.stopped ? "Open Activity for the last saved steps." :
    problem ? "Open Detector > Activity for affected sources and next steps." : "The shared inbox is up to date.");
}

function notifyBrowser(title, body) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const message = new Notification(title, { body });
    message.onclick = () => { window.focus(); message.close(); };
  } catch {
    // System notification failures must never turn a committed scan into an error.
  }
}
