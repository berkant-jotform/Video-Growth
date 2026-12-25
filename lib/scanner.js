import { getAppConfig } from "@/lib/config.js";
import { listInbox as listQueue } from "@/lib/inbox.js";
import { canonicalChannelName } from "./channels.mjs";
import { isHandledThumbnail, unparsedSourceRows } from "./scan-projection.js";
import { filterMixedInventory } from "./mixed-inventory.mjs";
import { inspectWorkbookSheets, parseWorkbookRecords } from "@/lib/domain.mjs";
import { downloadPublicSpreadsheetBuffer, readSpreadsheetValues } from "@/lib/sheets.js";
import { importPublicThumbnailPreviews, importThumbnailWorkbookBuffer } from "@/lib/uploads.js";
import { recordDailyViews } from "@/lib/daily-views.js";
import { enrichWithYouTubeMetadata } from "@/lib/youtube.js";
import { enrichThumbnailMatches } from "@/lib/thumbnail-match.js";
import { inactiveSourceTabs, sourceTabKey, sourceTabLookupKeys, sourceTabPolicy } from "@/lib/source-tabs.mjs";
import {
  completeScanRun,
  completeCancelledScanRun,
  createScanRun,
  assertScanActive,
  reconcileMissingRuns,
  syncReviewerProjections,
  storedVideoChannels,
  thumbnailDecisions,
  loadThumbnailPreviewMap,
  saveThumbnailPreviews,
  previewKey,
  summarizeQueue,
  updateScanProgress,
  upsertScannedRuns,
  cleanupInlineThumbnailData,
  recordAppliedChangeEvents,
  recordDiagnosticLog,
  consolidateDuplicateAppManagedRuns,
  quarantineWeakAppManagedRuns,
  reconcileAppManagedRunsWithSheets,
  reconcileLegacyYearlessDateRuns,
  reconcileExactMaterialIdentitySplits,
  repairDateIdentityAliases,
  repairLinkedRecordIdentities,
  auditDataIntegrity,
  applySourceTabModes,
  loadKnownSourceTabs,
  syncSourceInventory,
  syncChannelRegistry,
  revalidateMatchedFinishEvents,
  rematchUnmatchedFinishEvents
} from "@/lib/repository.js";
import { isScanCancelledError } from "@/lib/scan-cancellation.mjs";
import { formatDateOnly } from "@/lib/date-only.mjs";
import {
  matchesPostEnrichmentScanFilters,
  watcherChannelIds,
  matchesPreEnrichmentScanFilters,
  normalizeChannelFilters
} from "@/lib/scan-scope.mjs";

export async function runScan({ actorName = "system", scanId: requestedScanId = "", channel = "all", channels = [], testType = "all", refreshThumbnails = false } = {}) {
  const config = await getAppConfig();
  const scanId = await createScanRun({ actorName, requestedScanId });
  const warnings = [];
  const notices = [];
  const today = formatDateOnly(new Date());
  const records = [];
  const scannedKinds = [];
  const reconciliationScopes = [];
  const inventories = [];
  const attemptedSources = [];
  const successfulSources = [];
  const sourceTabModes = [];
  const discoveredSourceTabKeys = new Set();
  const timings = {};
  const startedAt = Date.now();
  const channelFilters = normalizeChannelFilters(channels.length ? channels : channel);
  const filters = {
    channels: channelFilters,
    testType: testType && testType !== "all" ? testType : ""
  };
  let partialScan = Boolean(filters.channels.length || filters.testType);
  let lastCheckpoint = Date.now();
  const checkpoint = async (force = false) => {
    if (!force && Date.now() - lastCheckpoint < 2000) return;
    await assertScanActive(scanId);
    lastCheckpoint = Date.now();
  };
  const counts = {
    scope: { channels: filters.channels, testType: filters.testType || "all", refreshThumbnails },
    channelFiltered: filters.channels.length > 0,
    titleRows: 0,
    thumbnailRows: 0,
    totalRows: 0,
    filteredRows: 0,
    thumbnailPreviews: 0,
    thumbnailEligible: 0,
    thumbnailCompared: 0,
    thumbnailSkipped: 0,
    thumbnailMatched: 0,
    enrichedRows: 0,
    appliedSignals: 0,
    rematchedSignals: 0,
    timings
  };
  counts.sheetTabs = [];
  counts.sourceHealth = [];

  let currentStage = "starting";
  const progress = (stage, label, percent, detail = "") => {
    currentStage = stage;
    return updateScanProgress({ scanId, stage, label, percent, detail, counts });
  };
  const timed = async (key, fn) => {
    const stageStart = Date.now();
    try {
      await assertScanActive(scanId);
      const result = await fn();
      await assertScanActive(scanId);
      return result;
    } catch (error) {
      if (!error.scanStage) error.scanStage = key;
      throw error;
    } finally {
      timings[key] = Date.now() - stageStart;
      timings.total = Date.now() - startedAt;
    }
  };

  try {
    const previousQueue = await timed("previous_queue", () => listQueue());
    await recordDiagnosticLog({
      category: "scan",
      severity: "info",
      message: "Scan started",
      actorName,
      context: { scanId, filters, refreshThumbnails }
    });
    await progress(
      "starting",
      "Preparing scan",
      4,
      partialScan ? "Preparing filtered scan. Other channels will not be marked missing." : "Preparing full refresh."
    );
    await timed("prepare", () => cleanupInlineThumbnailData());
    for (const source of [
      { sourceKind: "title", spreadsheetId: config.titleSpreadsheetId },
      { sourceKind: "thumbnail", spreadsheetId: config.thumbnailSpreadsheetId }
    ]) {
      if (filters.testType && source.sourceKind !== filters.testType) continue;
      if (!source.spreadsheetId) continue;
      attemptedSources.push(source.sourceKind);
      await progress(
        "read_sheets",
        `Reading ${source.sourceKind} sheet`,
        source.sourceKind === "title" ? 12 : 24,
        `Fetching ${source.sourceKind} test rows from Google Sheets.`
      );
      let sheets;
      let knownTabs;
      try {
        knownTabs = await timed(`known_${source.sourceKind}`, () => loadKnownSourceTabs(source.sourceKind));
        sheets = await timed(`read_${source.sourceKind}`, () =>
          readSpreadsheetValues({
            spreadsheetId: source.spreadsheetId,
            sourceKind: source.sourceKind,
            knownTabs,
            checkpoint,
            config,
            // Thumbnail workbooks can contain hundreds of megabytes of embedded
            // images. Queue data only needs cell values; previews are refreshed
            // separately when explicitly requested.
            preferPublicCsv: source.sourceKind === "thumbnail",
            skipTabs: (tab) => sourceTabPolicy({
              sourceKind: source.sourceKind, spreadsheetId: tab.spreadsheetId,
              externalTabId: tab.externalTabId, sheetName: tab.title
            }, config.sourceTabPolicies, config.excludedSheetTabs).mode !== "active"
          })
        );
      } catch (error) {
        if (isScanCancelledError(error)) throw error;
        inventories.push({
          sourceKind: source.sourceKind, scanId, tabs: [],
          workbookReports: [{ spreadsheetId: source.spreadsheetId, status: "failed", error: error.message }]
        });
        warnings.push(`${source.sourceKind} sheet was not refreshed: ${error.message}`);
        counts.sourceHealth.push({
          sourceKind: source.sourceKind,
          status: "failed",
          message: error.message
        });
        await recordDiagnosticLog({
          category: "sheet_read",
          severity: "error",
          message: `${source.sourceKind} sheet could not be read`,
          actorName,
          context: { sourceKind: source.sourceKind, spreadsheetId: source.spreadsheetId, error: error.message }
        });
        continue;
      }
      const failed = sheets.workbookReports?.some((book) =>
        book.spreadsheetId === source.spreadsheetId && book.status === "failed");
      if (!failed) successfulSources.push(source.sourceKind);
      counts.sourceHealth.push({
        sourceKind: source.sourceKind,
        status: failed ? "failed" : sheets.readIncomplete ? "partial" : "fresh",
        failedTabs: sheets.tabReadFailures?.length || 0,
        tabCount: sheets.length,
        missingLinkedWorkbooks: (sheets.missingLinkedWorkbooks || []).length
      });
      warnings.push(...(sheets.readWarnings || []));
      for (const link of sheets.optionalLinks || []) {
        notices.push(`Optional planning link in "${link.linkedFrom}" unavailable. No known tests use it; retrying next scan.`);
      }
      const allSheetInspection = inspectWorkbookSheets({ sourceKind: source.sourceKind, sheets });
      const inactiveSheetKeys = new Set();
      for (const sheet of allSheetInspection) {
        const policy = sourceTabPolicy(
          {
            sourceKind: source.sourceKind,
            spreadsheetId: sheet.spreadsheetId || source.spreadsheetId,
            externalTabId: sheet.externalTabId || "",
            sheetName: sheet.title
          },
          config.sourceTabPolicies,
          config.excludedSheetTabs
        );
        if (policy.mode !== "active" && sheet.skippedByPolicy && sheet.readStatus === "skipped") {
          sourceTabModes.push({
            sourceKind: source.sourceKind,
            spreadsheetId: sheet.spreadsheetId || source.spreadsheetId,
            externalTabId: sheet.externalTabId || "",
            sheetName: sheet.title,
            mode: policy.mode
          });
        }
        if (policy.mode !== "active" || !sheet.identityVerified || sheet.readStatus !== "fresh") {
          inactiveSheetKeys.add(sourceTabKey(source.sourceKind, sheet.title, sheet.spreadsheetId || source.spreadsheetId, sheet.externalTabId));
        }
      }
      const includedSheets = inactiveSheetKeys.size
        ? sheets.filter((sheet) => !inactiveSheetKeys.has(sourceTabKey(source.sourceKind, sheet.title, sheet.spreadsheetId || source.spreadsheetId, sheet.externalTabId)))
        : sheets;
      const manualKeys = new Set();
      const unparsedByTab = new Map();
      const parsed = includedSheets.flatMap(sheet => {
        if (sheet.manualComparison) {
          manualKeys.add(sourceTabKey(source.sourceKind, sheet.title, sheet.spreadsheetId, sheet.externalTabId));
          notices.push(`"${sheet.title}" is a manual comparison. Kept separate from YouTube A/B tests.`);
          return [];
        }
        const rows = parseWorkbookRecords({
          spreadsheetId: source.spreadsheetId, sourceKind: source.sourceKind, sheets: [sheet], today
        });
        for (const row of rows) {
          const displayStart = sheet.displayStarts?.[row.rowNumber];
          if (displayStart) row.sourcePayload.displayStart = displayStart;
        }
        const filtered = filterMixedInventory(rows, sheet);
        const key = sourceTabKey(source.sourceKind, sheet.title, sheet.spreadsheetId || source.spreadsheetId, sheet.externalTabId);
        const skipped = unparsedSourceRows(sheet.values, filtered);
        if (skipped && skipped.length <= 500) unparsedByTab.set(key, skipped);
        return filtered;
      });
      const parsedRowsByTab = parsed.reduce((map, record) => {
        const key = sourceTabKey(source.sourceKind, record.sheetName, record.spreadsheetId, record.externalTabId);
        map.set(key, (map.get(key) || 0) + 1);
        return map;
      }, new Map());
      const monitoringRowsByTab = parsed.reduce((map, record) => {
        if (isTerminalSheetStatus(record.status)) return map;
        const key = sourceTabKey(source.sourceKind, record.sheetName, record.spreadsheetId, record.externalTabId);
        map.set(key, (map.get(key) || 0) + 1);
        return map;
      }, new Map());
      for (const sheet of allSheetInspection) {
        const sheetKey = sourceTabKey(source.sourceKind, sheet.title, sheet.spreadsheetId || source.spreadsheetId, sheet.externalTabId);
        for (const candidateKey of sourceTabLookupKeys(
          source.sourceKind,
          sheet.title,
          sheet.spreadsheetId || source.spreadsheetId,
          sheet.externalTabId
        )) discoveredSourceTabKeys.add(candidateKey);
        const policy = sourceTabPolicy(
          {
            sourceKind: source.sourceKind,
            spreadsheetId: sheet.spreadsheetId || source.spreadsheetId,
            externalTabId: sheet.externalTabId || "",
            sheetName: sheet.title
          },
          config.sourceTabPolicies,
          config.excludedSheetTabs
        );
        let testRows = parsedRowsByTab.get(sheetKey) || 0;
        if (policy.mode !== "active" && sheet.recognized) {
          const sourceSheet = sheets.find((item) => sourceTabKey(source.sourceKind, item.title, item.spreadsheetId || source.spreadsheetId, item.externalTabId) === sheetKey);
          if (sourceSheet) {
            testRows = parseWorkbookRecords({
              spreadsheetId: source.spreadsheetId,
              sourceKind: source.sourceKind,
              sheets: [sourceSheet],
              today
            }).length;
          }
        }
        counts.sheetTabs.push({
          sourceKind: source.sourceKind,
          spreadsheetId: sheet.spreadsheetId || source.spreadsheetId,
          externalTabId: sheet.externalTabId || "",
          title: sheet.title,
          providerTitle: sheet.providerTitle,
          identityVerified: sheet.identityVerified,
          readStatus: sheet.readStatus,
          readError: sheet.readError,
          headerIssue: sheet.headerIssue,
          recognized: Boolean(sheet.recognized),
          likelyTestData: Boolean(sheet.likelyTestData),
          hasContent: Boolean(sheet.hasContent || sheet.skippedByPolicy),
          linkedFrom: sheet.linkedFrom || "",
          unavailableLinks: [...(sheets.missingLinkedWorkbooks || []), ...(sheets.optionalLinks || [])]
            .filter(link => link.linkedFrom === sheet.title && /^[\w-]{20,}$/.test(link.spreadsheetId))
            .map(link => link.spreadsheetId),
          skippedByPolicy: Boolean(sheet.skippedByPolicy),
          manualComparison: manualKeys.has(sheetKey),
          mode: manualKeys.has(sheetKey) ? "archive" : policy.mode,
          excluded: manualKeys.has(sheetKey) || policy.mode !== "active",
          exclusionSource: policy.source,
          exclusionReason: policy.reason,
          testRows,
          unparsedRows: unparsedByTab.get(sheetKey),
          monitoringRows: monitoringRowsByTab.get(sheetKey) || 0,
          readyToArchive: policy.mode === "active" && testRows > 0 && (monitoringRowsByTab.get(sheetKey) || 0) === 0
        });
      }
      const sourceTabs = counts.sheetTabs.filter((tab) => tab.sourceKind === source.sourceKind);
      for (const tab of sourceTabs) {
        if (tab.mode !== "active" || tab.readStatus !== "fresh" || tab.testRows) continue;
        const wasActive = knownTabs.some((old) => old.previously_active &&
          old.spreadsheet_id === tab.spreadsheetId && (old.external_tab_id
            ? old.external_tab_id === tab.externalTabId : old.current_title === tab.providerTitle));
        if (!wasActive && (!tab.likelyTestData || tab.recognized)) continue;
        tab.readError = tab.headerIssue?.message || (wasActive
          ? "Previously active tab returned no recognizable test rows."
          : "Possible test tab has no recognizable A/B headers.");
        tab.readStatus = "partial";
        sheets.readIncomplete = true;
        counts.sourceHealth.at(-1).status = "partial";
        const report = sheets.workbookReports?.find((book) => book.spreadsheetId === tab.spreadsheetId);
        if (report) {
          report.status = "partial";
          report.error ||= tab.readError;
        }
        if (wasActive) warnings.push(`Tab "${tab.title}": ${tab.readError} Cached rows preserved.`);
      }
      if (!sheets.readIncomplete) scannedKinds.push(source.sourceKind);
      inventories.push({
        sourceKind: source.sourceKind,
        scanId,
        workbookReports: sheets.workbookReports || [{ spreadsheetId: source.spreadsheetId, status: sheets.readIncomplete ? "partial" : "fresh", tabs: [] }],
        tabs: sourceTabs
      });
      const sheetInspection = inspectWorkbookSheets({ sourceKind: source.sourceKind, sheets: includedSheets.filter(sheet => !sheet.manualComparison) });
      const skippedTabs = sheetInspection.filter((sheet) => sheet.hasContent && !sheet.recognized && sheet.likelyTestData);
      const auxiliaryTabs = sheetInspection.filter((sheet) => sheet.hasContent && !sheet.recognized && !sheet.likelyTestData);
      if (skippedTabs.length) {
        warnings.push(
          `${source.sourceKind} sheet has ${skippedTabs.length} tab${skippedTabs.length === 1 ? "" : "s"} that look like test data but do not have recognizable A/B headers: ${skippedTabs.slice(0, 4).map((item) => `"${item.title}"`).join(", ")}${skippedTabs.length > 4 ? ", ..." : ""}.`
        );
        await recordDiagnosticLog({
          category: "sheet_parse",
          severity: "warning",
          message: "Non-empty sheet tabs skipped",
          actorName,
          context: {
            sourceKind: source.sourceKind,
            spreadsheetId: source.spreadsheetId,
            skippedTabs: skippedTabs.slice(0, 12),
            ignoredAuxiliaryTabs: auxiliaryTabs.slice(0, 12)
          }
        });
      }
      const scoped = parsed.filter((record) => matchesPreEnrichmentScanFilters(record, filters));
      records.push(...scoped);
      if (source.sourceKind === "title") counts.titleRows = parsed.length;
      if (source.sourceKind === "thumbnail") counts.thumbnailRows = parsed.length;
      counts.totalRows = records.length;
      counts.filteredRows += Math.max(0, parsed.length - scoped.length);
    }

    if (!attemptedSources.length) {
      const error = new Error("No spreadsheet is configured for the selected scan. Add the sheet in Settings, then try again.");
      error.status = 503;
      throw error;
    }
    if (!successfulSources.length) {
      for (const inventory of counts.channelFiltered ? [] : inventories) {
        await timed(`inventory_${inventory.sourceKind}`, () => syncSourceInventory(inventory));
      }
      const error = new Error("No selected spreadsheet source could be refreshed. The previous queue was preserved; review the source warnings and try again.");
      error.status = 503;
      throw error;
    }

    counts.sourceReadIncomplete = counts.sourceHealth.some((source) => source.status !== "fresh");
    partialScan ||= counts.sourceReadIncomplete;
    const completelyReadKinds = new Set(scannedKinds);
    const stalePolicies = config.sourceTabPolicies.filter(
      (item) => completelyReadKinds.has(item.sourceKind) && !discoveredSourceTabKeys.has(sourceTabKey(item.sourceKind, item.sheetName, item.spreadsheetId, item.externalTabId))
    );
    counts.staleTabPolicies = stalePolicies.length;
    if (stalePolicies.length) {
      warnings.push(
        `${stalePolicies.length} saved tab polic${stalePolicies.length === 1 ? "y no longer matches" : "ies no longer match"} a current tab: ${stalePolicies.slice(0, 4).map((item) => `"${item.sheetName}"`).join(", ")}${stalePolicies.length > 4 ? ", ..." : ""}. The tab may have been renamed; new tabs remain Active until reviewed in Settings.`
      );
    }

    // Resolve owners before any channel-specific writes or image imports.
    // The grid is re-parsed from the tab, not from YouTube metadata.
    for (const row of records) {
      if (row.testType === "thumbnail") row.sheetChannel = row.channel;
    }
    await progress("youtube_metadata", "Identifying videos and channels", 34,
      `Checking current YouTube metadata for ${records.length} candidate rows.`);
    const enriched = await timed("youtube_metadata", () => enrichWithYouTubeMetadata(records, config, today));
    warnings.push(...enriched.warnings);
    for (const row of enriched.records.filter(item => item.sourcePayload?.urlResolution).slice(0, 5)) {
      notices.push(`"${row.sheetName}" row ${row.rowNumber}: conflicting links resolved by exact YouTube title (${row.videoId}, ${row.channel}).`);
    }
    const scope = { ...filters, channelIds: watcherChannelIds(config.connectorWatcherTabs) };
    const unresolved = [...new Set(enriched.records.filter(row => row.videoId && !row.youtubeChannelId)
      .map(row => row.videoId))];
    const cachedOwners = unresolved.length ? await timed("cached_owners", () => storedVideoChannels(unresolved)) : new Map();
    let ambiguousOwners = 0;
    const scopedRecords = enriched.records.filter(record => {
      if (record.videoId && !record.youtubeChannelId) {
        const owner = cachedOwners.get(record.videoId);
        if (owner?.owners > 1) {
          ambiguousOwners++;
          return false;
        }
        if (owner) {
          record.youtubeChannelId = owner.id;
          record.youtubeChannelTitle = owner.title;
          record.channel = canonicalChannelName(owner.title);
        }
      }
      return matchesPostEnrichmentScanFilters(record, scope);
    });
    if (ambiguousOwners) {
      warnings.push(`${ambiguousOwners} rows skipped because stored channel IDs disagree and YouTube could not verify the owner.`);
      partialScan = true;
      counts.sourceReadIncomplete = true;
    }
    counts.filteredRows += enriched.records.length - scopedRecords.length;
    counts.enrichedRows = scopedRecords.length;
    counts.channelRegistry = await timed("channel_registry", () => syncChannelRegistry(scopedRecords));
    const refreshWorkbook = refreshThumbnails && !counts.channelFiltered && (!filters.testType || filters.testType === "thumbnail")
      ? config.thumbnailSpreadsheetId : "";
    let refreshedUploadId = "";
    counts.thumbnailRefreshWorkbook = refreshWorkbook || "";
    const thumbnails = scopedRecords.filter(record => record.testType === "thumbnail");
    const decisions = thumbnails.length ? await timed("thumbnail_decisions", thumbnailDecisions) : [];
    const activeThumbnails = thumbnails.filter(record => !isTerminalSheetStatus(record.status) &&
      !isHandledThumbnail(record, decisions));
    let previewMap = new Map();
    const verifiedUrls = new Map();
    const automaticSnapshots = new Map();
    let freshAssets = [];
    const excludedTabs = inactiveSourceTabs(config.sourceTabPolicies, config.excludedSheetTabs, "thumbnail");
    const loadPreviews = async () => {
      try {
        return await timed("thumbnail_map", () => loadThumbnailPreviewMap({ refreshWorkbook, uploadId: refreshedUploadId, verifiedUrls, automaticSnapshots }));
      } catch (error) {
        if (error.code !== "42P01" || !error.message.includes("thumbnail_preview_assets")) throw error;
        warnings.push("Verified thumbnail preview storage is not installed. Comparison skipped; row-only previews were not used.");
        return new Map();
      }
    };
    if (thumbnails.length && !refreshWorkbook) previewMap = await loadPreviews();
    const needsImages = record => !requiredOptions(record).every(key => previewMap.has(previewKey(record, key)));
    const eligible = activeThumbnails.filter(record => record.videoId && record.startDate);
    // An image edit alone need not change the sheet's material hash. Check
    // current bytes for open tests and reuse only content-identical blobs.
    const lastVerified = record => automaticSnapshots.get(previewKey(record, "")) ?? 0;
    const targets = refreshWorkbook
      ? [...eligible, ...thumbnails.filter(record => !activeThumbnails.includes(record) && record.videoId && record.startDate)]
      : [...eligible.filter(needsImages), ...eligible.filter(record => !needsImages(record))
        .sort((a,b) => lastVerified(a) - lastVerified(b))].slice(0, 20);
    if (!refreshWorkbook && targets.length < eligible.length) {
      notices.push(`${eligible.length - targets.length} open thumbnail sets deferred by the image read limit.`);
    }
    if (targets.length) {
      await progress("thumbnail_previews", "Checking thumbnail variants", 46,
        `Reading embedded images for ${targets.length} tests from verified tabs.`);
      try {
        const imported = await timed("thumbnail_grid", () => importPublicThumbnailPreviews({
          records: targets, blobToken: config.blobReadWriteToken, uploadId: `scan-${scanId}`,
          checkpoint, today, excludedTabs, verifiedUrls, timeoutMs: refreshWorkbook ? 90000 : 18000
        }));
        freshAssets = imported.assets;
        counts.thumbnailFallbackFiles = imported.fallbackFiles || 0;
        if (imported.fallbackFiles) notices.push(
          `Stored ${imported.fallbackFiles} verified images in the private preview cache because Blob was unavailable.`);
        counts.thumbnailPreviews = freshAssets.length;
        warnings.push(...imported.warnings);
        if (freshAssets.length) notices.push(`Read ${freshAssets.length} verified thumbnail variants directly from sheet cells.`);
      } catch (error) {
        if (isScanCancelledError(error)) throw error;
        warnings.push("Could not retrieve the sheet images. Check the thumbnail tab and Blob storage in Settings.");
      }
    }
    if (refreshWorkbook && !freshAssets.length && completelyReadKinds.has("thumbnail")) {
      try {
        await progress(
          "thumbnail_previews",
          "Updating thumbnail previews",
          52,
          "Exporting the thumbnail sheet and extracting preview images."
        );
        const buffer = await timed("thumbnail_export", () =>
          downloadPublicSpreadsheetBuffer({
            spreadsheetId: config.thumbnailSpreadsheetId
          })
        );
        const imported = await timed("thumbnail_import", () =>
          importThumbnailWorkbookBuffer({
            buffer,
            filename: "online-thumbnail-sheet.xlsx",
            spreadsheetId: config.thumbnailSpreadsheetId,
            sourceKind: "thumbnail",
            blobToken: config.blobReadWriteToken,
            uploadId: `scan-${scanId}`,
            checkpoint,
            excludedTabs,
            saveUploadRecord: false
          })
        );
        counts.thumbnailPreviews = imported.importedCount;
        refreshedUploadId = imported.uploadId;
        previewMap = await loadPreviews();
        warnings.push(...(imported.warnings || []));
        if (imported.importedCount > 0) {
          notices.push(`Updated ${imported.importedCount} thumbnail previews from the online sheet.`);
        }
      } catch (error) {
        if (isScanCancelledError(error)) throw error;
        warnings.push(
          error.status === 413
            ? "Online thumbnail rebuild cannot split a large Google workbook by tab. Upload one or more active-tab XLSX snapshots from Uploads; the normal test-row scan still completed."
            : `Thumbnail image rebuild skipped: ${error.message} Test rows were still scanned.`
        );
      }
    }

    await progress(
      "thumbnail_previews",
      "Mapping thumbnail previews",
      60,
      "Matching stored preview images to thumbnail A/B/C rows."
    );
    const activeSet = new Set(activeThumbnails);
    for (const record of thumbnails) {
      // Automatic snapshots may predate an image-only edit. Reuse their blobs
      // by digest, not the old row-to-image mapping, for open tests.
      if (activeSet.has(record) && automaticSnapshots.has(previewKey(record, ""))) continue;
      for (const option of ["A", "B", "C"]) {
        const url = previewMap.get(
          previewKey(record, option)
        );
        if (url) record.thumbnailPreviews[option] = url;
      }
    }
    // A freshly verified pair replaces the entire snapshot, including a removed C.
    for (const {record} of freshAssets) record.thumbnailPreviews = {};
    for (const {record,option,url} of freshAssets) record.thumbnailPreviews[option] = url;

    const unidentified = activeThumbnails.filter(record => !record.videoId || !record.startDate);
    for (const row of unidentified.slice(0, 4)) {
      warnings.push(`Thumbnail tab "${row.sheetName.trim()}", row ${row.rowNumber}: missing ${!row.videoId ? "video ID" : "start date"}. Variant images skipped.`);
    }
    counts.thumbnailSets = activeThumbnails.filter(hasThumbnailSet).length;
    counts.thumbnailMissingSets = activeThumbnails.length - counts.thumbnailSets;
    if (counts.thumbnailMissingSets) notices.push(
      `Missing variant sets: ${counts.thumbnailMissingSets}. The current YouTube image alone cannot verify a test option.`);
    const thumbnailMatches = await timed("thumbnail_compare", () =>
      compareScanThumbnails(activeThumbnails, config, enrichThumbnailMatches, checkpoint));
    counts.thumbnailEligible = thumbnailMatches.eligible;
    counts.thumbnailCompared = thumbnailMatches.compared;
    counts.thumbnailSkipped = thumbnailMatches.skipped;
    counts.thumbnailMatched = thumbnailMatches.matched;
    counts.thumbnailMatches = thumbnailMatches.matched;
    warnings.push(...thumbnailMatches.warnings);
    await progress(
      "save_runs",
      "Saving scan results",
      78,
      "Updating the shared queue cache without writing to Google Sheets."
    );
    await timed("save_runs", () =>
      upsertScannedRuns({
        records: scopedRecords,
        scanId,
        onProgress: ({ saved, total }) => {
          counts.savedRows = saved;
          currentStage = "save_runs";
          return updateScanProgress({
            scanId,
            stage: "save_runs",
            label: "Saving scan results",
            percent: 78 + Math.min(8, Math.floor((saved / Math.max(1, total)) * 8)),
            detail: `Saved ${saved} of ${total} rows into the shared queue cache.`,
            counts,
            // A write batch is a safe unit. Finish all batches so cancellation
            // cannot leave a half-written source refresh, then stop at timed().
            deferCancellation: true
          });
        }
      })
    );
    if (freshAssets.length) {
      // Logical IDs are assigned during upsert, including for brand new tests.
      const saved = new Set(scopedRecords);
      const assets = freshAssets.filter(({record}) => saved.has(record) && record.testId)
        .map(({record,...asset}) => ({...asset, testId:record.testId}));
      try {
        await timed("thumbnail_cache", () => saveThumbnailPreviews(assets));
        counts.cachedVariants = assets.length;
      } catch (error) {
        if (isScanCancelledError(error)) throw error;
        warnings.push("Thumbnail previews could not be cached. The next scan will retry the missing images.");
      }
    }
    // A channel filter saves only a subset of rows; it cannot replace a workbook snapshot.
    for (const inventory of counts.channelFiltered ? [] : inventories) {
      reconciliationScopes.push(...await timed(`inventory_${inventory.sourceKind}`, () => syncSourceInventory(inventory)));
    }
    counts.tabModeChanges = counts.channelFiltered ? 0 : await timed("tab_modes", () =>
      applySourceTabModes(sourceTabModes.filter((tab) => completelyReadKinds.has(tab.sourceKind))));
    const freshRunIds = partialScan ? new Set(scopedRecords
      .map(record => record.testRunId).filter(Boolean)) : undefined;
    const reconciledManagedRuns = await timed("reconcile_app_registry", () =>
      reconcileAppManagedRunsWithSheets({ freshRunIds, scanId }));
    counts.reconciledManagedRuns = reconciledManagedRuns.length;
    if (reconciledManagedRuns.length) {
      notices.push(`Linked ${reconciledManagedRuns.length} Studio-only tests to fresh sheet rows.`);
    }
    if (!partialScan) {
      const reconciledExactMaterials = await timed("reconcile_exact_material", () =>
        reconcileExactMaterialIdentitySplits()
      );
      counts.reconciledExactMaterialTests = reconciledExactMaterials.mappings.length;
      counts.ambiguousExactMaterialTests = reconciledExactMaterials.ambiguous.length;
      if (counts.reconciledExactMaterialTests) {
        notices.push(
          `Reconciled ${counts.reconciledExactMaterialTests} split logical test identit${counts.reconciledExactMaterialTests === 1 ? "y" : "ies"}.`
        );
      }
      if (counts.ambiguousExactMaterialTests) {
        warnings.push(
          `${counts.ambiguousExactMaterialTests} exact-match identity group${counts.ambiguousExactMaterialTests === 1 ? " has" : "s have"} conflicting evidence and was left unchanged.`
        );
      }
      const reconciledLegacyDates = await timed("reconcile_legacy_dates", () =>
        reconcileLegacyYearlessDateRuns()
      );
      counts.reconciledLegacyDateRuns = reconciledLegacyDates.mappings.length;
      counts.ambiguousLegacyDateRuns = reconciledLegacyDates.ambiguous.length;
      counts.unresolvedLegacyDateRuns = reconciledLegacyDates.unresolvedActive;
      counts.dateExamples = reconciledLegacyDates.dateExamples;
      if (counts.reconciledLegacyDateRuns) {
        notices.push(
          `Reconciled ${counts.reconciledLegacyDateRuns} legacy yearless-date duplicate${counts.reconciledLegacyDateRuns === 1 ? "" : "s"}.`
        );
      }
      if (counts.unresolvedLegacyDateRuns) {
        warnings.push(
          `${counts.unresolvedLegacyDateRuns} active legacy yearless-date row${counts.unresolvedLegacyDateRuns === 1 ? " has" : "s have"} no deterministic dated twin and was left unchanged.`
        );
      }
      const repairedDateAliases = await timed("repair_date_aliases", () => repairDateIdentityAliases());
      counts.repairedDateAliases = repairedDateAliases.missing + repairedDateAliases.stale;
      counts.ambiguousDateAliases = repairedDateAliases.ambiguous;
      if (counts.repairedDateAliases) {
        notices.push(
          `Repaired ${counts.repairedDateAliases} timezone-shifted or missing date identit${counts.repairedDateAliases === 1 ? "y" : "ies"}.`
        );
      }
      if (counts.ambiguousDateAliases) {
        warnings.push(
          `${counts.ambiguousDateAliases} date alias${counts.ambiguousDateAliases === 1 ? " is" : "es are"} shared by multiple tests and was disabled instead of guessed.`
        );
      }
      const repairedLinkedIdentities = await timed("repair_linked_identities", () =>
        repairLinkedRecordIdentities()
      );
      counts.repairedEventIdentities = repairedLinkedIdentities.events;
      counts.repairedActionIdentities = repairedLinkedIdentities.actions;
      if (repairedLinkedIdentities.events || repairedLinkedIdentities.actions) {
        notices.push(
          `Repaired ${repairedLinkedIdentities.events} finish-event and ${repairedLinkedIdentities.actions} reviewer-action identity link${repairedLinkedIdentities.events + repairedLinkedIdentities.actions === 1 ? "" : "s"}.`
        );
      }
    } else {
      notices.push("Only fresh rows in scope were eligible for matching. Global cleanup was deferred.");
    }
    const integrity = await timed("integrity_check", () => auditDataIntegrity());
    counts.integrity = integrity;
    const integrityProblems = Object.entries(integrity).filter(([, value]) => Number(value) > 0);
    if (integrityProblems.length) {
      warnings.push(
        `Data integrity check found ${integrityProblems.map(([key, value]) => `${value} ${humanizeIntegrityKey(key)}`).join(", ")}. No uncertain records were changed.`
      );
    }
    await progress(
      "finish_signals",
      "Checking finish signals",
      88,
      "Comparing metadata and connector events against active tests."
    );
    await recordDailyViews(scopedRecords).catch(() => warnings.push("Daily views were not saved in this scan."));
    const appliedEvents = await timed("finish_signals", () => recordAppliedChangeEvents(scopedRecords));
    counts.appliedSignals = appliedEvents.length;
    if (appliedEvents.length) {
      notices.push(`Observed ${appliedEvents.length} possible applied B/C metadata changes.`);
    }
    if (!partialScan) {
      const revalidatedEvents = await timed("revalidate_signals", () =>
        revalidateMatchedFinishEvents({ youtubeApiKey: config.youtubeApiKey })
      );
      counts.revalidatedSignals = revalidatedEvents.length;
      if (revalidatedEvents.length) {
        notices.push(`Revalidated ${revalidatedEvents.length} uncertain or noisy Studio signals.`);
      }
    }
    const rematchedEvents = await timed("rematch_signals", () =>
      rematchUnmatchedFinishEvents({ youtubeApiKey: config.youtubeApiKey, freshRunIds, scanId }));
    counts.rematchedSignals = rematchedEvents.length;
    if (rematchedEvents.length) {
      notices.push(`Auto-matched ${rematchedEvents.length} previously unmatched Studio finish signals.`);
    }
    // Replays rely only on positive Studio evidence, never on the absence of
    // a sheet row. A private workbook should not reopen handled notifications.
    const consolidatedManagedRuns = await timed("consolidate_app_registry", () =>
      consolidateDuplicateAppManagedRuns(scope)
    );
    counts.consolidatedManagedRuns = consolidatedManagedRuns.reduce(
      (total, plan) => total + plan.duplicateIds.length,
      0
    );
    if (counts.consolidatedManagedRuns) {
      notices.push(
        `Linked ${counts.consolidatedManagedRuns} repeated Studio notification${counts.consolidatedManagedRuns === 1 ? "" : "s"} to existing tests.`
      );
    }
    if (!partialScan) {
      const quarantinedManagedRuns = await timed("quarantine_incomplete_signals", () =>
        quarantineWeakAppManagedRuns()
      );
      counts.quarantinedSignals = quarantinedManagedRuns.ignoredEvents;
      counts.retiredWeakManagedRuns = quarantinedManagedRuns.retiredRuns;
      if (quarantinedManagedRuns.ignoredEvents || quarantinedManagedRuns.retiredRuns) {
        notices.push(
          `Quarantined ${quarantinedManagedRuns.ignoredEvents} incomplete Studio signal${quarantinedManagedRuns.ignoredEvents === 1 ? "" : "s"} and retired ${quarantinedManagedRuns.retiredRuns} unsupported card${quarantinedManagedRuns.retiredRuns === 1 ? "" : "s"}.`
        );
      }
    }
    await progress(
      "finish_signals",
      "Finalizing queue",
      94,
      "Previewing missing rows, refreshing counts, and preparing the dashboard."
    );
    if (!partialScan) {
      counts.retirementPreview = await timed("reconcile_missing", () =>
        reconcileMissingRuns({ scanId, scopes: reconciliationScopes }));
      const proposed = counts.retirementPreview.runIds.length;
      counts.missingByTab = counts.retirementPreview.tabCounts?.slice(0,10);
      if (proposed) warnings.push(`${proposed} missing source rows require review. Dry run only; no rows retired.`);
    }
    if (!filters.channels.length && !filters.testType) {
      counts.reviewerProjections = await timed("reviewer_projections", syncReviewerProjections);
      const { repaired } = counts.reviewerProjections;
      if (repaired) notices.push(`Updated ${repaired} test summaries to the latest reviewer decision. History preserved.`);
    }
    const queue = await timed("refresh_queue", () => listQueue(undefined, { scanId }));
    counts.reviewedReplays = queue.reviewedReplays || 0;
    if (counts.reviewedReplays) {
      notices.push(`Reviewed Studio repeats excluded from the queue: ${counts.reviewedReplays}. Original decisions are in History.`);
    }
    counts.mergedDuplicateRows = queue.reduce((sum, run) => sum + Number(run.duplicateCount || 0), 0);
    if (counts.mergedDuplicateRows) {
      notices.push(`Collapsed ${counts.mergedDuplicateRows} repeated source row${counts.mergedDuplicateRows === 1 ? "" : "s"} into one card per logical test for display.`);
    }
    const summary = summarizeQueue(queue, previousQueue);
    counts.notices = notices;
    await completeScanRun({ scanId, status: "ok", summary, warnings, counts, timings });
    await recordDiagnosticLog({
      category: "scan",
      severity: warnings.length ? "warning" : "info",
      message: "Scan completed",
      actorName,
      context: {
        scanId,
        summary,
        warnings,
        notices,
        counts,
        timings,
        partialScan
      }
    }).catch(() => notices.push("Scan committed, but its diagnostic log could not be saved."));
    return { ok: true, scanId, summary, warnings, notices, scanned: scopedRecords.length, timings, partialScan };
  } catch (caughtError) {
    let error = caughtError;
    if (!isScanCancelledError(error)) {
      try {
        await assertScanActive(scanId);
      } catch (cancellationError) {
        if (isScanCancelledError(cancellationError)) error = cancellationError;
      }
    }
    if (isScanCancelledError(error)) {
      timings.total = Date.now() - startedAt;
      await completeCancelledScanRun({
        scanId,
        warnings,
        counts: { ...counts, notices },
        timings,
        actorName
      });
      await recordDiagnosticLog({
        category: "scan",
        severity: "info",
        message: "Scan stopped by reviewer",
        actorName,
        context: {
          scanId,
          stage: error.scanStage || currentStage,
          filters,
          counts,
          timings,
          partialScan
        }
      });
      return {
        ok: false,
        cancelled: true,
        scanId,
        message: "Scan stopped safely. The existing queue remains available.",
        warnings,
        notices,
        timings,
        partialScan
      };
    }
    await completeScanRun({
      scanId,
      status: "failed",
      summary: { error: error.message },
      warnings,
      counts: { ...counts, notices },
      timings
    });
    await recordDiagnosticLog({
      category: "scan",
      severity: "error",
      message: "Scan failed",
      actorName,
      context: {
        scanId,
        error: error.message,
        errorCode: error.code || "",
        identityConflict: error.identityConflict || null,
        stage: error.scanStage || currentStage,
        stack: error.stack,
        warnings,
        counts,
        timings,
        partialScan
      }
    });
    throw error;
  }
}

function isTerminalSheetStatus(status) {
  return ["sheet_marked_done", "result_logged", "winner_found", "no_clear"].includes(String(status || ""));
}

function requiredOptions(record) {
  return record.options?.C || record.watchTimeShare?.C != null ? ["A", "B", "C"] : ["A", "B"];
}

function hasThumbnailSet(record) {
  return requiredOptions(record).every(key => record.thumbnailPreviews?.[key]);
}

export async function compareScanThumbnails(records, config, compare = enrichThumbnailMatches, checkpoint) {
  const open = records.filter((record) => record.testType === "thumbnail" &&
    !isTerminalSheetStatus(record.status));
  const ready = open.filter((record) => record.currentYoutubeThumbnailUrl && hasThumbnailSet(record));
  const warnings = [];
  let matched = 0;
  let compared = 0;
  // The matcher returns at most eight errors. Bound batches so failed
  // comparisons cannot be counted as successful non-matches.
  for (let index = 0; index < ready.length; index += 8) {
    await checkpoint?.();
    const batch = ready.slice(index, index + 8);
    const result = await compare(batch, config);
    matched += result.matched;
    compared += batch.length - result.warnings.length;
    warnings.push(...result.warnings);
  }
  return { eligible: ready.length, compared, skipped: open.length - compared, matched, warnings: warnings.slice(0, 8) };
}

function humanizeIntegrityKey(value) {
  return String(value || "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase();
}
