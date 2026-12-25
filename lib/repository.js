import crypto from "node:crypto";
import { shadowedSheetRuns, handledThumbnailCandidates, retireShiftedAliases } from "./scan-projection.js";
import { historicalReplayIds } from "./historical-replay-projection.js";
import { reconcileReviewerProjections } from "./reviewer-projection.js";
import { channelProof, coverageReceipts } from "@/lib/channel-receipts.mjs";
import { reviewActionLabel, sameReviewDecision } from "@/lib/review-outcomes.mjs";
import { ensureSchema, fromJson, getSql, toJson } from "@/lib/db.js";
import {
  detectAppliedChange,
  consolidateUnmatchedFinishEvents,
  finishEventHash,
  alignFinishEventToMatchedRun,
  eventTitleMatchesRun,
  eventTitleExactlyMatchesRun,
  isLikelyFinishNotification,
  isStudioFinishEvidence,
  eventOccurrenceWindow,
  isPromotableStudioFinishEvent,
  matchFinishEventToRun,
  notificationTitleMatchesVideoMetadata,
  normalizeMatchText,
  parseStudioNotification,
  verifiedStatusRange,
  resolveEventOccurredAt
} from "@/lib/finish-events.mjs";
import { canonicalChannelName } from "@/lib/channels.mjs";
import { persistConnectorEventGroups } from "@/lib/connector-event-batch.mjs";
import { deriveQueueStatus, resolveBaseQueueStatus } from "@/lib/queue-status.mjs";
import { dedupeQueueRuns } from "@/lib/queue-dedupe.mjs";
import { mergeResolvedFinishSignalChannels } from "@/lib/resolved-signal-summary.mjs";
import {
  fetchYouTubeVideoMetadata,
  findYouTubeVideoCandidates,
  isTrustedYouTubeSearchCandidate
} from "@/lib/youtube.js";
import { previewDisplayUrl } from "@/lib/blob.js";
import { previewHash } from "./preview-cache.js";
import { appManagedRunIdentity } from "@/lib/app-registry.mjs";
import { planStudioReplays, priorBellObservation } from "@/lib/app-registry-consolidation.mjs";
import { matchesScanFilters } from "@/lib/scan-scope.mjs";
import { resultColumns } from "./domain.mjs";
import { liveCheck, sharesByOption } from "./option-titles.mjs";
import { filterHistoryItems } from "./history-filters.mjs";
import { istanbulDay, manualCheckView } from "./manual-checks.mjs";
import {
  dedupeIdentityAliasesForPersistence,
  identityAliases,
  naturalRunKey,
  resolvePersistedTestId,
  testContentHash
} from "@/lib/test-identity.mjs";
import { projectCanonicalResult, RESULT_SEMANTICS_VERSION } from "@/lib/result-semantics.mjs";
import { ScanCancelledError } from "@/lib/scan-cancellation.mjs";
import { planLegacyYearlessDateReconciliation } from "@/lib/legacy-date-reconciliation.mjs";
import { formatDateOnly } from "@/lib/date-only.mjs";
import { sourceInventoryTabKey, verifiedSourceScopes } from "@/lib/source-tabs.mjs";
import { planExactMaterialReconciliation } from "@/lib/exact-material-reconciliation.mjs";

export async function createScanRun({ actorName, requestedScanId = "" }) {
  await ensureSchema();
  const sql = getSql();
  await sql`
    UPDATE scan_runs
    SET status = 'cancelled',
        completed_at = COALESCE(completed_at, NOW()),
        summary = jsonb_build_object('cancelled', true, 'message', 'Requested stop recovered before a restart.'),
        progress = COALESCE(progress, '{}'::jsonb) || jsonb_build_object(
          'stage', 'cancelled',
          'label', 'Scan stopped',
          'detail', 'The previous stop request was finalized before starting this scan.',
          'updatedAt', NOW()
        )
    WHERE status = 'running'
      AND COALESCE(progress->>'stage', '') = 'cancel_requested'
      AND CASE
        WHEN COALESCE(progress->>'updatedAt', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
          THEN (progress->>'updatedAt')::timestamptz
        ELSE started_at
      END < NOW() - INTERVAL '30 seconds'
  `;
  await sql`
    UPDATE scan_runs
    SET status = 'failed',
        completed_at = COALESCE(completed_at, NOW()),
        summary = jsonb_build_object('error', 'Scan stopped reporting progress and was replaced.'),
        progress = COALESCE(progress, '{}'::jsonb) || jsonb_build_object(
          'stage', 'failed',
          'label', 'Scan interrupted',
          'detail', 'A new scan replaced this stale run.',
          'percent', CASE
            WHEN COALESCE(progress->>'percent', '') ~ '^[0-9]+$' THEN (progress->>'percent')::int
            ELSE 0
          END,
          'updatedAt', NOW()
        )
    WHERE status = 'running'
      AND started_at < NOW() - INTERVAL '12 minutes'
      AND CASE
        WHEN COALESCE(progress->>'updatedAt', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
          THEN (progress->>'updatedAt')::timestamptz
        ELSE started_at
      END < NOW() - INTERVAL '5 minutes'
  `;
  const scanId = /^[A-Za-z0-9_-]{8,80}$/.test(String(requestedScanId || ""))
    ? String(requestedScanId)
    : crypto.randomUUID();
  try {
    await sql`
      INSERT INTO scan_runs (scan_id, started_at, status, actor_name, progress)
      VALUES (${scanId}, NOW(), 'running', ${actorName || "system"}, ${toJson({
        stage: "starting",
        label: "Starting scan",
        detail: "Preparing sheet and YouTube checks.",
        percent: 2,
        steps: scanProgressSteps("starting"),
        updatedAt: new Date().toISOString()
      })}::jsonb)
    `;
  } catch (error) {
    if (String(error?.code || "") === "23505" || /scan_runs_single_running_idx/i.test(error?.message || "")) {
      const active = await lastScanRun();
      const conflict = new Error(`A scan started by ${active?.actorName || "another reviewer"} is already running.`);
      conflict.status = 409;
      conflict.activeScan = active;
      throw conflict;
    }
    throw error;
  }
  return scanId;
}

export async function completeScanRun({ scanId, status, summary, warnings, counts = {}, timings = {} }) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    UPDATE scan_runs
    SET completed_at = NOW(),
        status = ${status},
        summary = ${toJson(summary)}::jsonb,
        progress = ${toJson({
          stage: status === "ok" ? "complete" : "failed",
          label: status === "ok" ? "Scan complete" : "Scan failed",
          detail: status === "ok" ? "Queue and counts are updated." : summary?.error || "Scan failed.",
          percent: 100,
          counts: {
            ...counts,
            timings
          },
          steps: scanProgressSteps(status === "ok" ? "complete" : "failed"),
          updatedAt: new Date().toISOString()
        })}::jsonb,
        warnings = ${toJson(warnings || [])}::jsonb
    WHERE scan_id = ${scanId} AND status = 'running'
      AND COALESCE(progress->>'stage', '') <> 'cancel_requested'
    RETURNING scan_id
  `;
  if (!rows[0]) await assertScanActive(scanId);
}

export async function requestScanCancellation({ scanId, actorName = "Reviewer" }) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    UPDATE scan_runs
    SET progress = COALESCE(progress, '{}'::jsonb) || jsonb_build_object(
          'stage', 'cancel_requested',
          'label', 'Stopping safely',
          'detail', 'Finishing the current safe step, then stopping without publishing an incomplete scan.',
          'cancelRequestedBy', ${actorName || "Reviewer"}::text,
          'cancelRequestedAt', NOW(),
          'updatedAt', NOW()
        )
    WHERE scan_id = ${scanId}
      AND status = 'running'
    RETURNING scan_id, started_at, completed_at, status, summary, progress, warnings, actor_name
  `;
  if (rows[0]) return { requested: true, scan: scanRow(rows[0]) };
  const existing = await sql`
    SELECT scan_id, started_at, completed_at, status, summary, progress, warnings, actor_name
    FROM scan_runs
    WHERE scan_id = ${scanId}
    LIMIT 1
  `;
  if (!existing[0]) {
    const error = new Error("The active scan no longer exists. Refresh and try again.");
    error.status = 404;
    throw error;
  }
  return { requested: false, alreadyFinished: existing[0].status !== "running", scan: scanRow(existing[0]) };
}

export async function assertScanActive(scanId) {
  await ensureSchema();
  const sql = getSql();
  const state = await loadScanState(sql, scanId);
  if (!state || state.status !== "running" || state.stage === "cancel_requested") {
    throw new ScanCancelledError();
  }
  return true;
}

export async function completeCancelledScanRun({ scanId, warnings = [], counts = {}, timings = {}, actorName = "Reviewer" }) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    UPDATE scan_runs
    SET completed_at = NOW(),
        status = 'cancelled',
        summary = jsonb_build_object(
          'cancelled', true,
          'message', 'Scan stopped by reviewer. The existing queue remains available.'
        ),
        progress = COALESCE(progress, '{}'::jsonb) || jsonb_build_object(
          'stage', 'cancelled',
          'label', 'Scan stopped',
          'detail', 'Stopped safely. The existing queue remains available and a new scan can start now.',
          'counts', ${toJson({ ...counts, timings })}::jsonb,
          'cancelledBy', ${actorName || "Reviewer"}::text,
          'updatedAt', NOW()
        ),
        warnings = ${toJson(warnings || [])}::jsonb
    WHERE scan_id = ${scanId}
      AND status = 'running'
    RETURNING scan_id, started_at, completed_at, status, summary, progress, warnings, actor_name
  `;
  return rows[0] ? scanRow(rows[0]) : null;
}

export async function updateScanProgress({ scanId, stage, label, detail = "", percent = 0, counts = {}, deferCancellation = false }) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    UPDATE scan_runs
    SET progress = ${toJson({
      stage,
      label,
      detail,
      percent: Math.max(0, Math.min(99, Number(percent) || 0)),
      counts,
      steps: scanProgressSteps(stage),
      updatedAt: new Date().toISOString()
    })}::jsonb
    WHERE scan_id = ${scanId}
      AND status = 'running'
      AND COALESCE(progress->>'stage', '') <> 'cancel_requested'
    RETURNING scan_id
  `;
  if (!rows[0]) {
    const state = await loadScanState(sql, scanId);
    if (deferCancellation && state?.status === "running" && state.stage === "cancel_requested") return false;
    await assertScanActive(scanId);
  }
  return true;
}

async function loadScanState(sql, scanId) {
  const rows = await sql`
    SELECT status, COALESCE(progress->>'stage', '') AS stage
    FROM scan_runs
    WHERE scan_id = ${scanId}
    LIMIT 1
  `;
  return rows[0] || null;
}

export async function lastScanRun() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT scan_id, started_at, completed_at, status, summary, progress, warnings, actor_name
    FROM scan_runs
    ORDER BY started_at DESC
    LIMIT 1
  `;
  return rows[0] ? scanRow(rows[0]) : null;
}

// Read-only. Opening the log must not reclaim jobs, alter retries or trigger scans.
export async function scanActivity() {
  await ensureSchema();
  const sql = getSql();
  const [scans, jobs, background] = await sql.transaction([
    sql`SELECT scan_id, started_at, completed_at, status, summary, warnings, actor_name,
          progress #- '{counts,sheetTabs}' #- '{counts,sourceHealth}' #- '{counts,retirementPreview}' AS progress
        FROM scan_runs ORDER BY started_at DESC LIMIT 24`,
    sql`SELECT job_id AS "jobId", requested_at AS "requestedAt", completed_at AS "completedAt",
        requested_by AS "requestedBy", test_type AS "testType", channels, status, progress, result, error,
        attempt_count AS "attemptCount", updated_at AS "updatedAt", lease_expires_at AS "leaseExpiresAt"
        FROM connector_scan_jobs ORDER BY requested_at DESC LIMIT 24`,
    sql`SELECT scan_key AS "jobId", created_at AS "requestedAt", created_at AS "completedAt",
        receipts, true AS passive, 'completed' AS status FROM connector_scan_receipts
        WHERE jsonb_array_length(receipts)>0 AND coalesce(receipts->0->>'jobId','')=''
        ORDER BY created_at DESC LIMIT 24`
  ], { readOnly:true });
  return [...scans.map(scanRow), ...jobs, ...background];
}

export async function lastSuccessfulScanRun() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT scan_id, started_at, completed_at, status, summary, progress, warnings, actor_name
    FROM scan_runs
    WHERE status = 'ok' AND completed_at IS NOT NULL
    ORDER BY completed_at DESC
    LIMIT 1
  `;
  return rows[0] ? scanRow(rows[0]) : null;
}

export async function recordDiagnosticLog({ category, severity = "info", message = "", actorName = "", context = {} }) {
  try {
    await ensureSchema();
    const sql = getSql();
    const logId = `diag_${crypto.randomUUID()}`;
    await sql`
      INSERT INTO diagnostic_logs (
        log_id,
        category,
        severity,
        message,
        actor_name,
        context
      )
      VALUES (
        ${logId},
        ${String(category || "app").slice(0, 80)},
        ${String(severity || "info").slice(0, 24)},
        ${String(message || "").slice(0, 500)},
        ${String(actorName || "").slice(0, 120)},
        ${toJson(redactDiagnosticContext(context))}::jsonb
      )
    `;
    return logId;
  } catch {
    return "";
  }
}

export async function listDiagnosticLogs({ limit = 100, category = "" } = {}) {
  await ensureSchema();
  const sql = getSql();
  const safeLimit = Math.max(1, Math.min(300, Number(limit) || 100));
  const rows = category
    ? await sql`
        SELECT log_id, category, severity, message, actor_name, context, created_at
        FROM diagnostic_logs
        WHERE category = ${category}
        ORDER BY created_at DESC
        LIMIT ${safeLimit}
      `
    : await sql`
        SELECT log_id, category, severity, message, actor_name, context, created_at
        FROM diagnostic_logs
        ORDER BY created_at DESC
        LIMIT ${safeLimit}
      `;
  return rows.map((row) => ({
    logId: row.log_id,
    category: row.category,
    severity: row.severity,
    message: row.message,
    actorName: row.actor_name,
    context: fromJson(row.context, {}),
    createdAt: row.created_at
  }));
}

function redactDiagnosticContext(value) {
  if (Array.isArray(value)) return value.slice(0, 50).map(redactDiagnosticContext);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => {
      if (/token|password|secret|key|authorization|credential/i.test(key)) {
        return [key, item ? "[redacted]" : ""];
      }
      return [key, redactDiagnosticContext(item)];
    })
  );
}

export async function upsertScannedRuns({ records, scanId, onProgress }) {
  await ensureSchema();
  const sql = getSql();
  await reuseExistingRunIds(sql, records);
  await assignPersistentTestIds(sql, records);
  const existingById = await loadExistingRunState(
    sql,
    records.map((record) => record.testRunId)
  );
  const touchedVideoIds = new Set(records.map((record) => record.videoId).filter(Boolean));
  const writeBatchSize = 150;
  let writeBatch = [];

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    const current = existingById.get(record.testRunId);
    if (current?.video_id) touchedVideoIds.add(current.video_id);
    const hasAction = Boolean(current?.has_action);
    const changedAfterDone =
      hasAction &&
      current?.source_payload_hash &&
      current.source_payload_hash !== record.sourcePayloadHash;
    const driftedAt = changedAfterDone ? new Date().toISOString() : null;
    const driftReason = changedAfterDone ? "source_changed_after_done" : "";
    const previousHash = changedAfterDone ? current.source_payload_hash : "";

    writeBatch.push(scannedRunDbRow({ record, scanId, driftedAt, driftReason, previousHash }));
    if (writeBatch.length >= writeBatchSize || index + 1 === records.length) {
      await bulkUpsertScannedRuns(sql, writeBatch);
      await persistIdentityLinks(sql, writeBatch);
      writeBatch = [];
      if (onProgress) await onProgress({ saved: index + 1, total: records.length });
    }
  }

  if (records.length) await retireShiftedAliases(sql, scanId);
  await refreshLogicalResultsFromEvidence({sql, testIds: records.map(record => record.testId)});
  const videoIds = Array.from(touchedVideoIds);
  if (videoIds.length) {
    await sql.query(
      `
        UPDATE test_runs current
        SET possible_retest = CASE
          WHEN current.source_kind NOT IN ('title', 'thumbnail') THEN FALSE
          WHEN current.start_date IS NULL AND current.option_fingerprint = '' THEN FALSE
          ELSE EXISTS (
            SELECT 1
            FROM test_runs other
            WHERE other.video_id = current.video_id
              AND other.test_type = current.test_type
              AND other.video_id <> ''
              AND other.test_run_id <> current.test_run_id
              AND other.source_kind IN ('title', 'thumbnail')
              AND other.status <> 'source_removed'
              AND (other.start_date IS NOT NULL OR other.option_fingerprint <> '')
              AND (
                (
                  current.start_date IS NOT NULL
                  AND other.start_date IS NOT NULL
                  AND other.start_date <> current.start_date
                )
                OR (
                  current.option_fingerprint <> ''
                  AND other.option_fingerprint <> ''
                  AND other.option_fingerprint <> current.option_fingerprint
                )
              )
          )
        END
        WHERE current.video_id = ANY($1::text[]) AND current.last_seen_scan_id = $2
      `,
      [videoIds, scanId]
    );
  }
}

function scannedRunDbRow({ record, scanId, driftedAt, driftReason, previousHash }) {
  return {
    test_run_id: record.testRunId,
    test_id: record.testId || "",
    identity_match: record.identityMatch || "",
    content_hash: record.contentHash || testContentHash(record),
    video_id: record.videoId || "",
    source_kind: record.sourceKind,
    source_tab_mode: "active",
    spreadsheet_id: record.spreadsheetId,
    external_tab_id: record.externalTabId || "",
    sheet_name: record.sheetName,
    row_number: Number(record.rowNumber || 0),
    test_type: record.testType,
    channel: record.channel || record.sheetName || "",
    video_title: record.videoTitle || "",
    video_url: record.videoUrl || "",
    studio_url: record.studioUrl || "",
    start_date: record.startDate || "",
    finish_date: record.finishDate || "",
    effective_finish_date: record.effectiveFinishDate || "",
    overdue_days: Number(record.overdueDays || 0),
    status: record.status,
    detected_outcome: record.detectedOutcome,
    suggested_winner: record.suggestedWinner || "",
    winner_reason: record.winnerReason || "",
    result: record.result || "unknown",
    result_evidence: record.resultEvidence || "unknown",
    result_semantics_version: record.resultSemanticsVersion || "",
    explicit_winner_variant: record.explicitWinnerVariant || "",
    highest_share_variant: record.highestShareVariant || "",
    operational_decision: record.operationalDecision || "",
    youtube_applied_variant: record.youtubeAppliedVariant || "",
    inconclusive_reason: record.inconclusiveReason || "",
    inconclusive_reason_evidence: record.inconclusiveReasonEvidence || "",
    options: record.options || {},
    watch_time_share: record.watchTimeShare || {},
    troubles: record.troubles || [],
    thumbnail_previews: record.thumbnailPreviews || {},
    current_youtube_title: record.currentYoutubeTitle || "",
    current_youtube_thumbnail_url: record.currentYoutubeThumbnailUrl || "",
    youtube_channel_id: record.youtubeChannelId || "",
    youtube_channel_title: record.youtubeChannelTitle || "",
    youtube_channel_thumbnail_url: record.youtubeChannelThumbnailUrl || "",
    option_fingerprint: record.optionFingerprint || "",
    row_fingerprint: record.rowFingerprint || "",
    source_payload_hash: record.sourcePayloadHash || "",
    source_payload: record.sourcePayload || {},
    last_seen_scan_id: scanId,
    drifted_at: driftedAt || "",
    drift_reason: driftReason,
    previous_source_payload_hash: previousHash
  };
}

async function bulkUpsertScannedRuns(sql, rows) {
  if (!rows.length) return;
  await sql.query(
    `
      WITH incoming AS (
        SELECT *
        FROM jsonb_to_recordset($1::jsonb) AS row_data(
          test_run_id text,
          test_id text,
          content_hash text,
          video_id text,
          source_kind text,
          source_tab_mode text,
          spreadsheet_id text,
          external_tab_id text,
          sheet_name text,
          row_number integer,
          test_type text,
          channel text,
          video_title text,
          video_url text,
          studio_url text,
          start_date text,
          finish_date text,
          effective_finish_date text,
          overdue_days integer,
          status text,
          detected_outcome text,
          suggested_winner text,
          winner_reason text,
          result text,
          result_evidence text,
          result_semantics_version text,
          explicit_winner_variant text,
          highest_share_variant text,
          operational_decision text,
          youtube_applied_variant text,
          inconclusive_reason text,
          inconclusive_reason_evidence text,
          options jsonb,
          watch_time_share jsonb,
          troubles jsonb,
          thumbnail_previews jsonb,
          current_youtube_title text,
          current_youtube_thumbnail_url text,
          youtube_channel_id text,
          youtube_channel_title text,
          youtube_channel_thumbnail_url text,
          option_fingerprint text,
          row_fingerprint text,
          source_payload_hash text,
          source_payload jsonb,
          last_seen_scan_id text,
          drifted_at text,
          drift_reason text,
          previous_source_payload_hash text
        )
      )
      INSERT INTO test_runs (
        test_run_id, test_id, content_hash, video_id, source_kind, source_tab_mode, spreadsheet_id, external_tab_id, sheet_name, row_number,
        test_type, channel, video_title, video_url, studio_url, start_date, finish_date,
        effective_finish_date, overdue_days, status, detected_outcome, suggested_winner,
        winner_reason, result, result_evidence, result_semantics_version,
        explicit_winner_variant, highest_share_variant, operational_decision,
        youtube_applied_variant, inconclusive_reason, inconclusive_reason_evidence,
        options, watch_time_share, troubles, thumbnail_previews,
        current_youtube_title, current_youtube_thumbnail_url, youtube_channel_id,
        youtube_channel_title, youtube_channel_thumbnail_url, option_fingerprint,
        row_fingerprint, source_payload_hash, source_payload, updated_at, last_seen_scan_id,
        drifted_at, drift_reason, previous_source_payload_hash
      )
      SELECT
        test_run_id, NULLIF(test_id, ''), content_hash, video_id, source_kind, source_tab_mode, spreadsheet_id, external_tab_id, sheet_name, row_number,
        test_type, channel, video_title, video_url, studio_url, NULLIF(start_date, '')::date,
        NULLIF(finish_date, '')::date, NULLIF(effective_finish_date, '')::date,
        overdue_days, status, detected_outcome, suggested_winner, winner_reason,
        result, result_evidence, result_semantics_version, explicit_winner_variant,
        highest_share_variant, operational_decision, youtube_applied_variant,
        inconclusive_reason, inconclusive_reason_evidence,
        COALESCE(options, '{}'::jsonb), COALESCE(watch_time_share, '{}'::jsonb),
        COALESCE(troubles, '[]'::jsonb), COALESCE(thumbnail_previews, '{}'::jsonb),
        current_youtube_title, current_youtube_thumbnail_url, youtube_channel_id,
        youtube_channel_title, youtube_channel_thumbnail_url, option_fingerprint,
        row_fingerprint, source_payload_hash, COALESCE(source_payload, '{}'::jsonb),
        NOW(), last_seen_scan_id, NULLIF(drifted_at, '')::timestamptz, drift_reason,
        previous_source_payload_hash
      FROM incoming
      ON CONFLICT (test_run_id)
      DO UPDATE SET
        test_id = COALESCE(test_runs.test_id, EXCLUDED.test_id),
        content_hash = EXCLUDED.content_hash,
        video_id = EXCLUDED.video_id,
        source_kind = EXCLUDED.source_kind,
        source_tab_mode = 'active',
        spreadsheet_id = EXCLUDED.spreadsheet_id,
        external_tab_id = EXCLUDED.external_tab_id,
        sheet_name = EXCLUDED.sheet_name,
        row_number = EXCLUDED.row_number,
        test_type = EXCLUDED.test_type,
        channel = EXCLUDED.channel,
        video_title = EXCLUDED.video_title,
        video_url = EXCLUDED.video_url,
        studio_url = EXCLUDED.studio_url,
        start_date = EXCLUDED.start_date,
        finish_date = EXCLUDED.finish_date,
        effective_finish_date = EXCLUDED.effective_finish_date,
        overdue_days = EXCLUDED.overdue_days,
        status = EXCLUDED.status,
        detected_outcome = EXCLUDED.detected_outcome,
        suggested_winner = EXCLUDED.suggested_winner,
        winner_reason = EXCLUDED.winner_reason,
        result = EXCLUDED.result,
        result_evidence = EXCLUDED.result_evidence,
        result_semantics_version = EXCLUDED.result_semantics_version,
        explicit_winner_variant = EXCLUDED.explicit_winner_variant,
        highest_share_variant = EXCLUDED.highest_share_variant,
        operational_decision = CASE
          WHEN test_runs.operational_decision <> '' THEN test_runs.operational_decision
          ELSE EXCLUDED.operational_decision
        END,
        youtube_applied_variant = CASE
          WHEN EXCLUDED.youtube_applied_variant <> '' THEN EXCLUDED.youtube_applied_variant
          ELSE test_runs.youtube_applied_variant
        END,
        inconclusive_reason = EXCLUDED.inconclusive_reason,
        inconclusive_reason_evidence = EXCLUDED.inconclusive_reason_evidence,
        options = EXCLUDED.options,
        watch_time_share = EXCLUDED.watch_time_share,
        troubles = EXCLUDED.troubles,
        thumbnail_previews = EXCLUDED.thumbnail_previews,
        current_youtube_title = CASE WHEN EXCLUDED.video_id = test_runs.video_id
          AND EXCLUDED.troubles @> '[{"code":"youtube_check_failed"}]' THEN test_runs.current_youtube_title
          ELSE EXCLUDED.current_youtube_title END,
        current_youtube_thumbnail_url = CASE WHEN EXCLUDED.video_id = test_runs.video_id
          AND EXCLUDED.troubles @> '[{"code":"youtube_check_failed"}]' THEN test_runs.current_youtube_thumbnail_url
          ELSE EXCLUDED.current_youtube_thumbnail_url END,
        youtube_channel_id = EXCLUDED.youtube_channel_id,
        youtube_channel_title = EXCLUDED.youtube_channel_title,
        youtube_channel_thumbnail_url = EXCLUDED.youtube_channel_thumbnail_url,
        option_fingerprint = EXCLUDED.option_fingerprint,
        row_fingerprint = EXCLUDED.row_fingerprint,
        source_payload_hash = EXCLUDED.source_payload_hash,
        source_payload = EXCLUDED.source_payload,
        updated_at = NOW(),
        last_seen_scan_id = EXCLUDED.last_seen_scan_id,
        drifted_at = COALESCE(test_runs.drifted_at, EXCLUDED.drifted_at),
        drift_reason = CASE
          WHEN test_runs.drifted_at IS NULL AND EXCLUDED.drift_reason <> '' THEN EXCLUDED.drift_reason
          ELSE test_runs.drift_reason
        END,
        previous_source_payload_hash = CASE
          WHEN test_runs.drifted_at IS NULL AND EXCLUDED.previous_source_payload_hash <> '' THEN EXCLUDED.previous_source_payload_hash
          ELSE test_runs.previous_source_payload_hash
        END
    `,
    [JSON.stringify(rows)]
  );
}

async function assignPersistentTestIds(sql, records) {
  if (!records.length) return;
  for (const record of records) {
    record.contentHash = record.contentHash || testContentHash(record);
  }

  const allAliases = Array.from(new Set(records.flatMap(identityAliases)));
  const aliasToTestId = new Map();
  const aliasTargets = new Map();
  const aliasBatchSize = 500;
  for (let index = 0; index < allAliases.length; index += aliasBatchSize) {
    const batch = allAliases.slice(index, index + aliasBatchSize);
    const rows = await sql.query(
      `
        SELECT
          tia.alias_value,
          tia.test_id,
          lt.video_id,
          lt.test_type,
          lt.content_hash
        FROM test_identity_aliases tia
        JOIN logical_tests lt ON lt.test_id = tia.test_id
        WHERE tia.active = TRUE
          AND tia.alias_value = ANY($1::text[])
      `,
      [batch]
    );
    for (const row of rows) {
      aliasToTestId.set(row.alias_value, row.test_id);
      aliasTargets.set(row.alias_value, {
        testId: row.test_id,
        videoId: row.video_id,
        testType: row.test_type,
        contentHash: row.content_hash
      });
    }
  }

  const videoIds = Array.from(new Set(records.map((record) => record.videoId).filter(Boolean)));
  const existingTests = videoIds.length
    ? await sql.query(
        `
          SELECT test_id, video_id, test_type, content_hash, created_at
          FROM logical_tests
          WHERE video_id = ANY($1::text[])
        `,
        [videoIds]
      )
    : [];
  const normalizedTests = existingTests.map((row) => ({
    testId: row.test_id,
    videoId: row.video_id,
    testType: row.test_type,
    contentHash: row.content_hash,
    startDate: ""
  }));

  for (const record of records) {
    if (!record.testId) {
      const resolved = resolvePersistedTestId({
        record,
        aliasToTestId,
        aliasTargets,
        existingTests: normalizedTests
      });
      if (resolved.ambiguous || !resolved.testId) {
        const error = new Error(
          `Stable identity is ambiguous for ${record.videoId || record.videoTitle || record.testRunId}.`
        );
        error.code = "ambiguous_test_identity";
        error.identityConflict = {
          videoId: record.videoId || "",
          testType: record.testType || "",
          spreadsheetId: record.spreadsheetId || "",
          sheetName: record.sheetName || "",
          rowNumber: Number(record.rowNumber || 0),
          aliases: resolved.aliases || [],
          conflictingTestIds: resolved.conflictingTestIds || []
        };
        throw error;
      }
      record.testId = resolved.testId;
      record.identityMatch = resolved.match;
    } else {
      record.identityMatch = "existing_source_link";
    }
    for (const alias of identityAliases(record)) {
      aliasToTestId.set(alias, record.testId);
      aliasTargets.set(alias, {
        testId: record.testId,
        videoId: record.videoId || "",
        testType: record.testType || "",
        contentHash: record.contentHash || ""
      });
    }
    normalizedTests.push({
      testId: record.testId,
      videoId: record.videoId || "",
      testType: record.testType || "",
      contentHash: record.contentHash,
      startDate: record.startDate || ""
    });
  }

  const logicalRows = bestLogicalRows(records);
  await sql.query(
    `
      INSERT INTO logical_tests (
        test_id, primary_test_run_id, video_id, test_type, source_kind,
        lifecycle_status, data_quality_flag, result, result_evidence,
        result_semantics_version, explicit_winner_variant, highest_share_variant,
        operational_decision, youtube_applied_variant, inconclusive_reason,
        inconclusive_reason_evidence, content_hash, updated_at
      )
      SELECT
        item.test_id,
        item.test_run_id,
        item.video_id,
        item.test_type,
        item.source_kind,
        item.lifecycle_status,
        item.data_quality_flag,
        item.result,
        item.result_evidence,
        item.result_semantics_version,
        item.explicit_winner_variant,
        item.highest_share_variant,
        item.operational_decision,
        item.youtube_applied_variant,
        item.inconclusive_reason,
        item.inconclusive_reason_evidence,
        item.content_hash,
        NOW()
      FROM jsonb_to_recordset($1::jsonb) AS item(
        test_id text,
        test_run_id text,
        video_id text,
        test_type text,
        source_kind text,
        lifecycle_status text,
        data_quality_flag text,
        result text,
        result_evidence text,
        result_semantics_version text,
        explicit_winner_variant text,
        highest_share_variant text,
        operational_decision text,
        youtube_applied_variant text,
        inconclusive_reason text,
        inconclusive_reason_evidence text,
        content_hash text
      )
      ON CONFLICT (test_id)
      DO UPDATE SET
        primary_test_run_id = CASE
          WHEN EXCLUDED.source_kind IN ('title', 'thumbnail') OR logical_tests.primary_test_run_id = '' THEN EXCLUDED.primary_test_run_id
          ELSE logical_tests.primary_test_run_id
        END,
        video_id = CASE WHEN EXCLUDED.video_id <> '' THEN EXCLUDED.video_id ELSE logical_tests.video_id END,
        test_type = CASE WHEN EXCLUDED.test_type <> '' THEN EXCLUDED.test_type ELSE logical_tests.test_type END,
        source_kind = CASE WHEN EXCLUDED.source_kind <> '' THEN EXCLUDED.source_kind ELSE logical_tests.source_kind END,
        lifecycle_status = CASE
          WHEN logical_tests.lifecycle_status = 'unknown' THEN EXCLUDED.lifecycle_status
          ELSE logical_tests.lifecycle_status
        END,
        data_quality_flag = EXCLUDED.data_quality_flag,
        result = CASE
          WHEN logical_tests.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN logical_tests.result
          ELSE EXCLUDED.result
        END,
        result_evidence = CASE
          WHEN logical_tests.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN logical_tests.result_evidence
          ELSE EXCLUDED.result_evidence
        END,
        result_semantics_version = EXCLUDED.result_semantics_version,
        explicit_winner_variant = CASE
          WHEN logical_tests.explicit_winner_variant <> '' THEN logical_tests.explicit_winner_variant
          ELSE EXCLUDED.explicit_winner_variant
        END,
        highest_share_variant = EXCLUDED.highest_share_variant,
        operational_decision = CASE
          WHEN logical_tests.operational_decision <> '' THEN logical_tests.operational_decision
          ELSE EXCLUDED.operational_decision
        END,
        youtube_applied_variant = CASE
          WHEN EXCLUDED.youtube_applied_variant <> '' THEN EXCLUDED.youtube_applied_variant
          ELSE logical_tests.youtube_applied_variant
        END,
        inconclusive_reason = CASE
          WHEN logical_tests.result_evidence IN ('studio_explicit', 'sheet_explicit')
            THEN logical_tests.inconclusive_reason
          ELSE EXCLUDED.inconclusive_reason
        END,
        inconclusive_reason_evidence = CASE
          WHEN logical_tests.result_evidence IN ('studio_explicit', 'sheet_explicit')
            THEN logical_tests.inconclusive_reason_evidence
          ELSE EXCLUDED.inconclusive_reason_evidence
        END,
        content_hash = EXCLUDED.content_hash,
        updated_at = NOW()
    `,
    [JSON.stringify(logicalRows)]
  );
}

function bestLogicalRows(records) {
  const byTestId = new Map();
  for (const record of records) {
    const candidate = {
      test_id: record.testId,
      test_run_id: record.testRunId,
      video_id: record.videoId || "",
      test_type: record.testType || "",
      source_kind: record.sourceKind || "",
      lifecycle_status:
        record.finishDate || record.status === "result_logged" || record.status === "sheet_marked_done"
          ? "finished"
          : "unknown",
      data_quality_flag:
        !record.startDate &&
        !record.finishDate &&
        record.status !== "result_logged" &&
        record.status !== "sheet_marked_done"
          ? "missing_start_and_finish_evidence"
          : "",
      result: record.result || "unknown",
      result_evidence: record.resultEvidence || "unknown",
      result_semantics_version: record.resultSemanticsVersion || "",
      explicit_winner_variant: record.explicitWinnerVariant || "",
      highest_share_variant: record.highestShareVariant || "",
      operational_decision: record.operationalDecision || "",
      youtube_applied_variant: record.youtubeAppliedVariant || "",
      inconclusive_reason: record.inconclusiveReason || "",
      inconclusive_reason_evidence: record.inconclusiveReasonEvidence || "",
      content_hash: record.contentHash || testContentHash(record)
    };
    const current = byTestId.get(record.testId);
    if (!current || logicalResultPriority(candidate) > logicalResultPriority(current)) {
      byTestId.set(record.testId, candidate);
    }
  }
  return Array.from(byTestId.values());
}

function logicalResultPriority(record) {
  return (
    ({ studio_explicit: 40, sheet_explicit: 30, inferred_legacy: 10, unknown: 0 }[
      record.result_evidence
    ] || 0) +
    (record.result !== "unknown" ? 5 : 0) +
    (record.video_id ? 2 : 0)
  );
}

async function persistIdentityLinks(sql, rows) {
  if (!rows.length) return;
  const links = rows
    .filter((row) => row.test_id)
    .map((row) => ({
      test_run_id: row.test_run_id,
      test_id: row.test_id,
      linkage_method: row.identity_match || "scan_assignment",
      linkage_confidence: "deterministic"
    }));
  if (!links.length) return;
  await sql.query(
    `
      INSERT INTO test_source_links (
        test_run_id, test_id, linkage_method, linkage_confidence, updated_at
      )
      SELECT
        item.test_run_id,
        item.test_id,
        item.linkage_method,
        item.linkage_confidence,
        NOW()
      FROM jsonb_to_recordset($1::jsonb) AS item(
        test_run_id text,
        test_id text,
        linkage_method text,
        linkage_confidence text
      )
      ON CONFLICT (test_run_id)
      DO UPDATE SET
        test_id = EXCLUDED.test_id,
        linkage_method = EXCLUDED.linkage_method,
        linkage_confidence = EXCLUDED.linkage_confidence,
        updated_at = NOW()
    `,
    [JSON.stringify(links)]
  );

  const aliases = [];
  for (const row of rows) {
    for (const aliasValue of identityAliases({
      ...row,
      testId: row.test_id,
      testRunId: row.test_run_id,
      sourceKind: row.source_kind,
      spreadsheetId: row.spreadsheet_id,
      externalTabId: row.external_tab_id,
      sheetName: row.sheet_name,
      rowNumber: row.row_number,
      videoId: row.video_id,
      testType: row.test_type,
      startDate: row.start_date,
      options: row.options,
      contentHash: row.content_hash
    })) {
      aliases.push({
        alias_id: `alias_${crypto.createHash("sha1").update(aliasValue).digest("hex")}`,
        test_id: row.test_id,
        alias_type: aliasValue.split(":", 1)[0],
        alias_value: aliasValue
      });
    }
  }
  const uniqueAliases = dedupeIdentityAliasesForPersistence(aliases);
  if (uniqueAliases.length) {
    // Sheet locations are mutable because collaborators insert and delete rows.
    // Content and dated-video aliases remain immutable and never change owners.
    await sql.query(
      `
        INSERT INTO test_identity_aliases (
          alias_id, test_id, alias_type, alias_value, last_seen_at, active
        )
        SELECT
          item.alias_id,
          item.test_id,
          item.alias_type,
          item.alias_value,
          NOW(),
          TRUE
        FROM jsonb_to_recordset($1::jsonb) AS item(
          alias_id text,
          test_id text,
          alias_type text,
          alias_value text
        )
        ON CONFLICT (alias_value)
        DO UPDATE SET
          test_id = CASE
            WHEN EXCLUDED.alias_type = 'sheet' THEN EXCLUDED.test_id
            ELSE test_identity_aliases.test_id
          END,
          last_seen_at = NOW(),
          active = TRUE
        WHERE test_identity_aliases.test_id = EXCLUDED.test_id
           OR EXCLUDED.alias_type = 'sheet'
      `,
      [JSON.stringify(uniqueAliases)]
    );
  }

  const history = rows
    .filter((row) => row.test_id)
    .map((row) => ({
      history_id: `idh_${crypto
        .createHash("sha1")
        .update(`scan|${row.test_id}|${row.test_run_id}|${row.content_hash || ""}`)
        .digest("hex")}`,
      test_id: row.test_id,
      test_run_id: row.test_run_id,
      event_type:
        row.identity_match === "new"
          ? "identity_assigned"
          : "source_linked",
      old_value: {},
      new_value: {
        testId: row.test_id,
        contentHash: row.content_hash || ""
      },
      reason: `Scanner identity match: ${row.identity_match || "scan_assignment"}`
    }));
  if (history.length) {
    await sql.query(
      `
        INSERT INTO test_id_history (
          history_id, test_id, test_run_id, event_type, old_value, new_value,
          reason, migration_id
        )
        SELECT
          item.history_id,
          item.test_id,
          item.test_run_id,
          item.event_type,
          item.old_value,
          item.new_value,
          item.reason,
          ''
        FROM jsonb_to_recordset($1::jsonb) AS item(
          history_id text,
          test_id text,
          test_run_id text,
          event_type text,
          old_value jsonb,
          new_value jsonb,
          reason text
        )
        ON CONFLICT (history_id) DO NOTHING
      `,
      [JSON.stringify(history)]
    );
  }
}

async function reuseExistingRunIds(sql, records) {
  const spreadsheetIds = Array.from(new Set(records.map((record) => record.spreadsheetId).filter(Boolean)));
  if (!spreadsheetIds.length) return;
  const rows = await sql.query(
    `
      SELECT
        tr.test_run_id,
        tr.test_id,
        tr.content_hash,
        tr.source_kind,
        tr.test_type,
        tr.external_tab_id,
        tr.spreadsheet_id,
        tr.sheet_name,
        tr.row_number,
        tr.video_id,
        tr.start_date,
        tr.option_fingerprint,
        tr.updated_at,
        EXISTS (
          SELECT 1 FROM test_actions ta
          WHERE ta.test_run_id = tr.test_run_id AND ta.undone_at IS NULL
        ) AS has_action
      FROM test_runs tr
      WHERE tr.spreadsheet_id = ANY($1::text[])
      ORDER BY has_action DESC, tr.updated_at DESC
    `,
    [spreadsheetIds]
  );
  const byNaturalKey = new Map();
  const conflictingKeys = new Set();
  const byName = new Map();
  for (const row of rows) {
    const previous = {
      sourceKind: row.source_kind,
      testType: row.test_type,
      externalTabId: row.external_tab_id,
      spreadsheetId: row.spreadsheet_id,
      sheetName: row.sheet_name,
      rowNumber: row.row_number,
      videoId: row.video_id,
      startDate: formatDateOnly(row.start_date),
      optionFingerprint: row.option_fingerprint,
      testRunId: row.test_run_id,
      testId: row.test_id || ""
    };
    const key = naturalRunKey(previous);
    const nameKey = naturalRunKey(previous, true);
    if (!byNaturalKey.has(key)) byNaturalKey.set(key, previous);
    if (byNaturalKey.get(key).testId !== previous.testId) {
      conflictingKeys.add(key);
    }
    byName.set(nameKey, byName.has(nameKey) ? null : previous);
  }
  const claimed = new Set();
  for (const record of records) {
    const named = byName.get(naturalRunKey(record, true));
    const key = naturalRunKey(record);
    if (conflictingKeys.has(key)) throw new Error("Conflicting source run owners; manual review required.");
    const existing = byNaturalKey.get(key) ||
      (named && (!named.externalTabId || !record.externalTabId) ? named : null);
    if (existing) {
      record.testRunId = existing.testRunId;
      record.testId = existing.testId;
    }
    if (claimed.has(record.testRunId)) throw new Error("Multiple source rows claim the same run.");
    claimed.add(record.testRunId);
  }
}

async function loadExistingRunState(sql, testRunIds) {
  const uniqueIds = Array.from(new Set(testRunIds.filter(Boolean)));
  const map = new Map();
  const batchSize = 500;
  for (let index = 0; index < uniqueIds.length; index += batchSize) {
    const batch = uniqueIds.slice(index, index + batchSize);
    const rows = await sql.query(
      `
        SELECT tr.test_run_id,
               tr.video_id,
               tr.source_payload_hash,
               tr.drifted_at,
               EXISTS (
                 SELECT 1 FROM test_actions ta
                 WHERE ta.test_run_id = tr.test_run_id AND ta.undone_at IS NULL
               ) AS has_action
        FROM test_runs tr
        WHERE tr.test_run_id = ANY($1::text[])
      `,
      [batch]
    );
    for (const row of rows) {
      map.set(row.test_run_id, row);
    }
  }
  return map;
}

export async function recordAppliedChangeEvents(records = []) {
  await ensureSchema();
  const events = new Map();
  for (const record of records) {
    const event = detectAppliedChange(record);
    if (event) events.set(finishEventHash(event), event);
  }
  if (!events.size) return [];
  const sql = getSql();
  // Never advance the age of an unchanged observation.
  const inserted = await sql`
    WITH inputs AS (
      SELECT item.key AS hash, item.value AS e, tr.test_id
      FROM jsonb_each(${toJson(Object.fromEntries(events))}::jsonb) item
      JOIN test_runs tr ON tr.test_run_id = item.value->>'testRunId'
      WHERE tr.status <> 'source_removed' AND tr.video_id = item.value->>'videoId'
    ), recorded AS (
      INSERT INTO finish_events (
        event_id, event_hash, test_run_id, test_id, video_id, channel, source, raw_text,
        notification_url, matched_confidence, detected_outcome, result_semantics_version,
        youtube_applied_variant, processing_status, actor_name, payload, observed_at
      )
      SELECT 'fe_' || left(hash,24), hash, e->>'testRunId', test_id, e->>'videoId',
        COALESCE(e->>'channel',''), 'metadata', e->>'rawText', e->>'url', 'metadata_exact',
        e->>'detectedOutcome', e->>'resultSemanticsVersion', e->>'youtubeAppliedVariant',
        'matched', 'system', e, (e->>'observedAt')::timestamptz
      FROM inputs ON CONFLICT (event_hash) DO NOTHING
      RETURNING event_hash, test_id, youtube_applied_variant
    ), applied AS (
      UPDATE logical_tests lt SET youtube_applied_variant = a.variant, updated_at = NOW()
      FROM (SELECT test_id, MIN(youtube_applied_variant) AS variant FROM recorded
            GROUP BY test_id HAVING COUNT(DISTINCT youtube_applied_variant) = 1) a
      WHERE lt.test_id = a.test_id AND lt.youtube_applied_variant IS DISTINCT FROM a.variant
    )
    SELECT event_hash FROM recorded
  `;
  return inserted.map(row => events.get(row.event_hash));
}

export async function reconcileMissingRuns({ scanId, scopes = [], approvedRunIds = [] } = {}) {
  const verified = scopes.filter((scope) => scope.verified === true && !scope.removed &&
    scope.scanId === scanId && scope.sourceTabKey && scope.testRows > 0);
  const apply = approvedRunIds.length > 0;
  if (apply && (approvedRunIds.length > 10 || new Set(approvedRunIds).size !== approvedRunIds.length ||
      approvedRunIds.some((id) => typeof id !== "string" || !id.trim()))) {
    throw new Error("Review at most ten distinct retirement candidates at a time.");
  }
  if (!scanId || !verified.length) return { dryRun: true, runIds: [] };
  const keys = verified.filter((scope) => !apply || scope.hasBaseline).map((scope) => scope.sourceTabKey);
  if (apply && !keys.length) throw new Error("No verified retirement baseline.");
  const sql = getSql();
  const candidates = `
    SELECT tr.test_run_id, tr.source_kind, tr.sheet_name
    FROM test_runs tr
    JOIN source_tabs tab ON tab.source_kind = tr.source_kind
      AND tab.spreadsheet_id = tr.spreadsheet_id
      AND tab.external_tab_id = tr.external_tab_id
      AND TRIM(tab.current_title) = TRIM(tr.sheet_name)
    JOIN source_workbooks book ON book.source_kind = tab.source_kind
      AND book.spreadsheet_id = tab.spreadsheet_id
    WHERE tab.source_tab_key = ANY($1::text[])
      AND tab.source_kind IN ('title', 'thumbnail')
      AND tab.last_seen_scan_id = $2 AND book.last_seen_scan_id = $2
      AND tab.read_status = 'fresh' AND book.read_status = 'fresh'
      AND tab.recognized AND tab.mode = 'active' AND tab.missing_since IS NULL
      AND tr.source_tab_mode = 'active' AND tr.status <> 'source_removed'
      AND tr.last_seen_scan_id IS DISTINCT FROM $2
      AND NOT EXISTS (
        SELECT 1 FROM test_actions ta WHERE ta.test_run_id = tr.test_run_id AND ta.undone_at IS NULL
      )
  `;
  const rows = apply
    ? await sql.query(`
        WITH reviewed AS (
          ${candidates} AND tr.test_run_id = ANY($3::text[])
          AND EXISTS (
            SELECT 1 FROM scan_runs scan
            WHERE scan.scan_id = $2 AND scan.status = 'ok'
              AND (scan.progress->'counts'->'retirementPreview'->'runIds') ? tr.test_run_id
              AND NOT EXISTS (SELECT 1 FROM scan_runs newer WHERE newer.started_at > scan.started_at)
          )
          FOR UPDATE OF tr, tab, book
        )
        UPDATE test_runs target
        SET status = 'source_removed', updated_at = NOW(),
            drift_reason = COALESCE(NULLIF(target.drift_reason, ''), 'source_removed')
        FROM reviewed
        WHERE target.test_run_id = reviewed.test_run_id
          AND target.last_seen_scan_id IS DISTINCT FROM $2
          AND (SELECT COUNT(*) FROM reviewed) = cardinality($3::text[])
        RETURNING target.test_run_id
      `, [keys, scanId, approvedRunIds])
    : await sql.query(candidates, [keys, scanId]);
  if (apply && rows.length !== approvedRunIds.length) throw new Error("Retirement review is stale or the baseline is not verified.");
  const tabs = new Map();
  for (const row of rows) {
    if (apply || !row.sheet_name) continue;
    const key = row.source_kind + ": " + row.sheet_name;
    tabs.set(key, (tabs.get(key) || 0) + 1);
  }
  const tabCounts = [...tabs].sort((a,b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return { dryRun: !apply, runIds: rows.map((row) => row.test_run_id).sort(),
    ...(tabCounts.length ? { tabCounts } : {}) };
}

export async function loadKnownSourceTabs(sourceKind) {
  const sql = getSql();
  return sql.query(`
    SELECT tab.spreadsheet_id, tab.external_tab_id, tab.current_title, cached.cached_rows,
      CASE WHEN scan.status='ok' AND tab.read_status='fresh' AND tab.mode='active'
        THEN (SELECT (item->>'testRows')::integer FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(scan.progress->'counts'->'sheetTabs')='array'
            THEN scan.progress->'counts'->'sheetTabs' ELSE '[]'::jsonb END) item
          WHERE item->>'sourceKind'=tab.source_kind AND item->>'spreadsheetId'=tab.spreadsheet_id
            AND item->>'externalTabId'=tab.external_tab_id AND trim(item->>'title')=trim(tab.current_title)
            AND item->>'testRows' ~ '^[0-9]{1,8}$' LIMIT 1) END AS test_rows,
      (SELECT tr.source_payload->'headers' FROM test_runs tr
        WHERE tr.source_kind=tab.source_kind AND tr.spreadsheet_id=tab.spreadsheet_id
          AND tr.external_tab_id=tab.external_tab_id AND tr.sheet_name=trim(tab.current_title)
          AND tr.last_seen_scan_id=tab.last_seen_scan_id AND tr.source_payload ? 'headers'
        ORDER BY tr.row_number LIMIT 1) AS headers,
      (tab.last_seen_scan_id = book.last_seen_scan_id AND tab.mode = 'active'
        AND tab.recognized AND tab.read_status = 'fresh' AND scan.status = 'ok') AS previously_active
    FROM source_tabs tab
    JOIN source_workbooks book ON book.source_kind = tab.source_kind AND book.spreadsheet_id = tab.spreadsheet_id
    LEFT JOIN (
      SELECT spreadsheet_id, COUNT(*)::int AS cached_rows FROM test_runs
      WHERE source_kind = $1 AND status <> 'source_removed' GROUP BY spreadsheet_id
    ) cached ON cached.spreadsheet_id = tab.spreadsheet_id
    LEFT JOIN scan_runs scan ON scan.scan_id = tab.last_seen_scan_id
    WHERE tab.source_kind = $1 AND tab.last_read_at IS NOT NULL
  `, [sourceKind]);
}

export async function syncSourceInventory({ sourceKind, scanId, workbookReports = [], tabs = [] }) {
  await ensureSchema();
  const sql = getSql();
  const normalizedKind = String(sourceKind || "").trim().toLowerCase();
  const reports = workbookReports
    .map((report) => ({
      source_kind: normalizedKind,
      spreadsheet_id: String(report.spreadsheetId || "").trim(),
      parent_spreadsheet_id: String(report.parentSpreadsheetId || "").trim(),
      linked_from: String(report.linkedFrom || "").trim(),
      read_status: String(report.status || "unknown").trim(),
      last_error: String(report.error || "").slice(0, 1000)
    }))
    .filter((report) => report.spreadsheet_id);
  const tabKeys = tabs.map((tab) => sourceInventoryTabKey(normalizedKind, tab));
  const currentTabs = tabs
    .filter((tab, index) => tabKeys.indexOf(tabKeys[index]) === tabKeys.lastIndexOf(tabKeys[index]))
    .map((tab) => ({
      source_tab_key: sourceInventoryTabKey(normalizedKind, tab),
      source_kind: normalizedKind,
      spreadsheet_id: String(tab.spreadsheetId || "").trim(),
      external_tab_id: String(tab.externalTabId ?? "").trim(),
      current_title: String(tab.providerTitle ?? tab.title ?? ""),
      identity_verified: tab.identityVerified === true,
      test_rows: Number(tab.testRows || 0),
      mode: String(tab.mode || "active").trim(),
      read_status: tab.readStatus === "fresh" && (!tab.identityVerified || tab.readError)
        ? "failed" : String(tab.readStatus || "unknown").trim(),
      recognized: Boolean(tab.recognized),
      likely_test_data: Boolean(tab.likelyTestData),
      last_error: String(tab.readError || "").slice(0, 1000)
    }))
    .filter((tab) => tab.spreadsheet_id && tab.current_title);

  const readableWorkbookIds = reports
    .filter((report) => report.read_status === "fresh")
    .map((report) => report.spreadsheet_id);
  const previous = readableWorkbookIds.length
    ? await sql.query(
        `SELECT * FROM source_tabs tab
         WHERE source_kind = $1 AND spreadsheet_id = ANY($2::text[])
           AND EXISTS (
             SELECT 1 FROM source_workbooks book
             JOIN scan_runs scan ON scan.scan_id = book.last_seen_scan_id
             WHERE book.source_kind = tab.source_kind AND book.spreadsheet_id = tab.spreadsheet_id
               AND book.last_seen_scan_id = tab.last_seen_scan_id AND book.read_status = 'fresh'
               AND scan.status = 'ok'
           )`,
        [normalizedKind, readableWorkbookIds]
      )
    : [];

  if (reports.length) {
    await sql.query(
      `
        INSERT INTO source_workbooks (
          source_key, source_kind, spreadsheet_id, parent_spreadsheet_id, linked_from, read_status,
          last_seen_scan_id, last_read_at, last_error, updated_at
        )
        SELECT
          source_kind || '|' || spreadsheet_id, source_kind, spreadsheet_id, parent_spreadsheet_id, linked_from, read_status,
          $2, CASE WHEN read_status IN ('fresh', 'partial') THEN NOW() ELSE NULL END, last_error, NOW()
        FROM jsonb_to_recordset($1::jsonb) AS row_data(
          source_kind text, spreadsheet_id text, parent_spreadsheet_id text, linked_from text, read_status text, last_error text
        )
        ON CONFLICT (source_key) DO UPDATE SET
          parent_spreadsheet_id = EXCLUDED.parent_spreadsheet_id,
          linked_from = EXCLUDED.linked_from,
          read_status = EXCLUDED.read_status,
          last_seen_scan_id = EXCLUDED.last_seen_scan_id,
          last_read_at = COALESCE(EXCLUDED.last_read_at, source_workbooks.last_read_at),
          last_error = EXCLUDED.last_error,
          updated_at = NOW()
      `,
      [JSON.stringify(reports), scanId]
    );
  }
  if (currentTabs.length) {
    await sql.query(
      `
        INSERT INTO source_tabs (
          source_tab_key, source_kind, spreadsheet_id, external_tab_id, current_title,
          mode, read_status, recognized, likely_test_data, last_seen_scan_id,
          last_read_at, missing_since, last_error, updated_at
        )
        SELECT
          source_tab_key, source_kind, spreadsheet_id, external_tab_id, current_title,
          mode, read_status, recognized, likely_test_data, $2,
          CASE WHEN read_status = 'fresh' THEN NOW() ELSE NULL END, NULL, last_error, NOW()
        FROM jsonb_to_recordset($1::jsonb) AS row_data(
          source_tab_key text, source_kind text, spreadsheet_id text, external_tab_id text,
          current_title text, mode text, read_status text, recognized boolean,
          likely_test_data boolean, last_error text
        )
        ON CONFLICT (source_tab_key) DO UPDATE SET
          current_title = EXCLUDED.current_title,
          mode = EXCLUDED.mode,
          read_status = EXCLUDED.read_status,
          recognized = EXCLUDED.recognized,
          likely_test_data = EXCLUDED.likely_test_data,
          last_seen_scan_id = EXCLUDED.last_seen_scan_id,
          last_read_at = COALESCE(EXCLUDED.last_read_at, source_tabs.last_read_at),
          missing_since = NULL,
          last_error = EXCLUDED.last_error,
          updated_at = NOW()
      `,
      [JSON.stringify(currentTabs), scanId]
    );
  }

  // Absence, rename, or a change of reader is not proof that a tab was deleted.
  return verifiedSourceScopes({ reports, currentTabs, previous, scanId });
}

export async function applySourceTabModes(entries = []) {
  await ensureSchema();
  const normalized = entries
    .map((item) => ({
      sourceKind: String(item?.sourceKind || "").trim().toLowerCase(),
      spreadsheetId: String(item?.spreadsheetId || "").trim(),
      externalTabId: item?.spreadsheetId ? String(item.externalTabId ?? "").trim() : "",
      sheetName: String(item?.sheetName || "").trim(),
      mode: String(item?.mode || "active").trim().toLowerCase()
    }))
    .filter((item) => ["title", "thumbnail"].includes(item.sourceKind) && item.sheetName && ["active", "archive", "ignore"].includes(item.mode));
  if (!normalized.length) return 0;
  const sql = getSql();
  const rows = await sql.query(
    `
      WITH policies AS (
        SELECT *
        FROM jsonb_to_recordset($1::jsonb) AS policy(
          source_kind text,
          spreadsheet_id text,
          external_tab_id text,
          sheet_name text,
          mode text
        )
      )
      UPDATE test_runs run
      SET source_tab_mode = policies.mode,
          updated_at = CASE WHEN run.source_tab_mode IS DISTINCT FROM policies.mode THEN NOW() ELSE run.updated_at END
      FROM policies
      WHERE run.source_kind = policies.source_kind
        AND (policies.spreadsheet_id = '' OR run.spreadsheet_id = policies.spreadsheet_id)
        AND (
          (policies.external_tab_id <> '' AND run.external_tab_id = policies.external_tab_id)
          OR (policies.external_tab_id = '' AND run.external_tab_id = ''
              AND LOWER(TRIM(run.sheet_name)) = LOWER(TRIM(policies.sheet_name)))
        )
        AND run.source_tab_mode IS DISTINCT FROM policies.mode
      RETURNING run.test_run_id
    `,
    [JSON.stringify(normalized.map((item) => ({
      source_kind: item.sourceKind,
      spreadsheet_id: item.spreadsheetId,
      external_tab_id: item.externalTabId,
      sheet_name: item.sheetName,
      mode: item.mode
    })))]
  );
  return rows.length;
}

export async function listThumbnailPreviewTargets() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    WITH latest AS (
      SELECT scan.scan_id, scan.status
      FROM scan_runs scan
      WHERE EXISTS (
        SELECT 1 FROM source_workbooks source
        WHERE source.source_kind = 'thumbnail' AND source.last_seen_scan_id = scan.scan_id
      )
      ORDER BY scan.started_at DESC LIMIT 1
    )
    SELECT DISTINCT tr.source_kind, tr.spreadsheet_id, tr.external_tab_id,
      tr.sheet_name, tr.test_id, tr.content_hash, tr.video_id, tr.start_date
    FROM test_runs tr
    JOIN source_tabs tab ON tab.source_kind = tr.source_kind
      AND tab.spreadsheet_id = tr.spreadsheet_id AND tab.external_tab_id = tr.external_tab_id
      AND TRIM(tab.current_title) = tr.sheet_name
    JOIN source_workbooks book ON book.source_kind = tab.source_kind
      AND book.spreadsheet_id = tab.spreadsheet_id AND book.last_seen_scan_id = tab.last_seen_scan_id
    JOIN latest ON latest.scan_id = book.last_seen_scan_id AND latest.status = 'ok'
    JOIN scan_runs seen ON seen.scan_id = tr.last_seen_scan_id AND seen.status = 'ok'
    JOIN scan_runs baseline ON baseline.scan_id = tab.last_seen_scan_id
    WHERE tr.source_kind = 'thumbnail' AND tr.test_type = 'thumbnail'
      AND (seen.scan_id = baseline.scan_id OR (seen.started_at > baseline.started_at
        AND seen.progress->'counts'->>'channelFiltered' = 'true'))
      AND tr.source_tab_mode = 'active' AND tr.status <> 'source_removed'
      AND book.read_status IN ('fresh','partial') AND tab.read_status = 'fresh' AND tab.mode = 'active' AND tab.recognized
      AND tab.missing_since IS NULL AND tab.last_error = ''
      AND tr.video_id <> '' AND tr.start_date IS NOT NULL AND tr.test_id IS NOT NULL
      AND tr.content_hash <> ''
  `;
  return rows.map((row) => ({
    sourceKind: row.source_kind, spreadsheetId: row.spreadsheet_id, externalTabId: row.external_tab_id,
    sheetName: row.sheet_name, testId: row.test_id, contentHash: row.content_hash,
    videoId: row.video_id, startDate: formatDateOnly(row.start_date)
  }));
}

// Incoming scans have material hashes before the logical IDs are assigned.
// Use a preview only if exactly one persisted owner backs that same material.
export function previewKey(record, option) {
  const gid = String(record.externalTabId ?? "").trim();
  const tab = gid ? ["gid", gid] : ["name", record.sheetName?.trim()];
  return JSON.stringify([record.sourceKind, record.spreadsheetId, tab, record.contentHash, option]);
}

export async function loadThumbnailPreviewMap(options = {}) {
  const targets = await listThumbnailPreviewTargets();
  if (!targets.length) return new Map();
  const sql = getSql();
  const rows = await sql`
    SELECT source_kind, spreadsheet_id, external_tab_id, sheet_name, test_id, content_hash,
      option_key, url, image_sha256, upload_id, updated_at
    FROM thumbnail_preview_assets asset
    WHERE source_kind = 'thumbnail'
      AND NOT EXISTS (
        SELECT 1 FROM scan_runs refresh
        WHERE refresh.status = 'ok' AND refresh.started_at > asset.updated_at
          AND refresh.progress->'counts'->>'thumbnailRefreshWorkbook' = asset.spreadsheet_id
      )
      AND (upload_id NOT LIKE 'scan-%' OR upload_id = ${options.uploadId || ""}
        OR EXISTS (
          SELECT 1 FROM scan_runs origin
          WHERE origin.status = 'ok' AND 'scan-' || origin.scan_id = asset.upload_id
        ))
    ORDER BY updated_at DESC, upload_id DESC
  `;
  return verifiedThumbnailMap(targets, rows, options);
}

export function verifiedThumbnailMap(targets, rows, { refreshWorkbook = "", uploadId = "", verifiedUrls, automaticSnapshots } = {}) {
  const owners = new Map();
  for (const target of targets) {
    const key = previewKey(target, "");
    if (!owners.has(key)) owners.set(key, new Set());
    owners.get(key).add(target.testId);
  }
  const map = new Map();
  const snapshots = new Map();
  for (const row of rows) {
    const record = {
      sourceKind: row.source_kind, spreadsheetId: row.spreadsheet_id,
      externalTabId: row.external_tab_id, sheetName: row.sheet_name, contentHash: row.content_hash
    };
    const key = previewKey(record, "");
    const ids = owners.get(key);
    if (ids?.size !== 1) continue;
    // Never combine variants from different snapshots after a C option disappears.
    if (!snapshots.has(key)) snapshots.set(key, row.upload_id);
    if (!ids.has(row.test_id) || !row.upload_id || snapshots.get(key) !== row.upload_id) continue;
    if (refreshWorkbook === record.spreadsheetId && row.upload_id !== uploadId) continue;
    if (!/^[0-9a-f]{64}$/.test(row.image_sha256) ||
        (!/^https:\/\//i.test(row.url) && previewHash(row.url) !== row.image_sha256)) continue;
    map.set(previewKey(record, row.option_key), row.url);
    if (row.upload_id.startsWith("scan-") && row.upload_id !== uploadId) {
      automaticSnapshots?.set(key, Date.parse(row.updated_at) || 0);
    }
    verifiedUrls?.set(row.image_sha256, row.url);
  }
  return map;
}

export async function syncReviewerProjections() {
  await ensureSchema();
  return reconcileReviewerProjections(getSql());
}

export async function storedVideoChannels(videoIds) {
  if (!videoIds.length) return new Map();
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT video_id, COUNT(DISTINCT youtube_channel_id)::int AS owners,
      (array_agg(youtube_channel_id ORDER BY updated_at DESC, test_run_id))[1] AS id,
      (array_agg(youtube_channel_title ORDER BY updated_at DESC, test_run_id))[1] AS title
    FROM test_runs
    WHERE video_id IN (SELECT jsonb_array_elements_text(${toJson(videoIds)}::jsonb))
      AND source_kind IN ('title', 'thumbnail') AND youtube_channel_id <> '' AND youtube_channel_title <> ''
    GROUP BY video_id
  `;
  return new Map(rows.map(row => [row.video_id, row]));
}

export async function thumbnailDecisions() {
  await ensureSchema();
  return handledThumbnailCandidates(getSql());
}

export async function listQueue(connectorStatus, { scanId = "" } = {}) {
  await ensureSchema();
  const sql = getSql();
  const coverage = await activeConnectorCoverage(connectorStatus);
  const rows = await sql`
    WITH latest_action AS MATERIALIZED (
      SELECT DISTINCT ON (target.test_run_id) target.test_run_id, a.action_id, a.action, a.actor_name, a.created_at
      FROM test_actions a
      JOIN test_runs source ON source.test_run_id = a.test_run_id
      JOIN test_runs target ON COALESCE(target.test_id, target.test_run_id) =
        COALESCE(a.test_id, source.test_id, a.test_run_id)
      WHERE a.undone_at IS NULL
      ORDER BY target.test_run_id, a.created_at DESC, a.action_id DESC
    ),
    direct_latest_event AS (
        SELECT DISTINCT ON (test_run_id)
          test_run_id AS source_test_run_id,
          test_id,
          event_id,
          video_id,
          source,
          payload->>'verifiedStatusElement' AS verified_element,
          payload->>'reportDetail' AS report_detail,
          payload->'reportShares' AS report_shares,
          payload->>'explicitTestType' AS explicit_type,
          payload->'youtubeResolution'->>'source' AS video_origin,
          payload->'youtubeResolution'->>'title' AS search_title,
          payload->'youtubeResolution'->>'channelId' AS search_channel_id,
          raw_text,
          notification_url,
          channel_id,
          notification_age,
          matched_confidence,
          detected_outcome,
          processing_status,
          result,
          result_evidence,
          occurred_at,
          observed_at
      FROM inbox_events
      WHERE test_run_id <> ''
        AND processing_status = 'matched'
        AND (
          source = 'metadata'
          OR (
            detected_outcome <> 'unknown'
            AND raw_text NOT ILIKE '%a/b test running%'
            AND raw_text NOT ILIKE '%ab test running%'
            AND raw_text NOT ILIKE '%test running%'
            AND raw_text NOT ILIKE '%running… get suggestions%'
          )
        )
      ORDER BY test_run_id,
        CASE WHEN source = 'studio_page_status' AND payload->>'reportDetail' = 'true' THEN 0 ELSE 1 END,
        CASE
          WHEN source <> 'metadata'
            AND result_evidence = 'studio_explicit'
            AND result IN ('winner', 'performed_same', 'inconclusive')
            THEN 0
          WHEN source <> 'metadata'
            AND detected_outcome NOT IN ('', 'unknown', 'finished_unknown')
            THEN 1
          WHEN source <> 'metadata' THEN 2
          ELSE 3
        END,
        CASE
          WHEN raw_text ~* '(we updated your video to use the winner|results? with very similar performance|not enough (views|impressions)( to (determine|declare) a winner)?|(the )?test completed with no winner)[.!]?$'
            THEN 0
          WHEN raw_text ~* 'we updated your video|results? with very similar performance|not enough (views|impressions)|completed with no winner'
            THEN 1
          ELSE 2
        END,
        CASE WHEN notification_age <> '' THEN 0 ELSE 1 END,
        observed_at DESC
    ),
    closed_tests AS MATERIALIZED (
      SELECT test_id, COUNT(*) AS copies FROM test_runs
      WHERE test_id IS NOT NULL AND status IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear')
      GROUP BY test_id
    ),
    latest_event AS MATERIALIZED (
      SELECT DISTINCT ON (target.test_run_id)
        target.test_run_id,
        direct.event_id,
        direct.video_id,
        direct.source,
        direct.raw_text,
        direct.report_shares,
        direct.verified_element,
        direct.explicit_type,
        direct.video_origin, direct.search_title, direct.search_channel_id,
        direct.notification_url,
        direct.channel_id,
        direct.notification_age,
        direct.matched_confidence,
        direct.detected_outcome,
        direct.processing_status,
        direct.occurred_at,
        direct.observed_at
      FROM test_runs target
      JOIN direct_latest_event direct
        ON COALESCE(direct.test_id, direct.source_test_run_id) = COALESCE(target.test_id, target.test_run_id)
      ORDER BY target.test_run_id,
        CASE WHEN direct.source = 'studio_page_status' AND direct.report_detail = 'true' THEN 0 ELSE 1 END,
        CASE
          WHEN direct.source <> 'metadata'
            AND direct.result_evidence = 'studio_explicit'
            AND direct.result IN ('winner', 'performed_same', 'inconclusive')
            THEN 0
          WHEN direct.source <> 'metadata'
            AND direct.detected_outcome NOT IN ('', 'unknown', 'finished_unknown')
            THEN 1
          WHEN direct.source <> 'metadata' THEN 2
          ELSE 3
        END,
        (direct.source_test_run_id = target.test_run_id) DESC,
        direct.observed_at DESC
    )
    SELECT
      tr.test_run_id,
      tr.test_id,
      tr.video_id,
      tr.source_kind,
      tr.source_tab_mode,
      tr.spreadsheet_id,
      tr.external_tab_id,
      tr.sheet_name,
      tr.row_number,
      tr.test_type,
      tr.channel,
      tr.video_title,
      tr.video_url,
      tr.studio_url,
      tr.start_date,
      tr.finish_date,
      tr.effective_finish_date,
      tr.overdue_days,
      tr.status,
      tr.detected_outcome,
      tr.suggested_winner,
      tr.winner_reason,
      COALESCE(lt.result, tr.result, 'unknown') AS result,
      COALESCE(lt.result_evidence, tr.result_evidence, 'unknown') AS result_evidence,
      COALESCE(lt.result_semantics_version, tr.result_semantics_version, '') AS result_semantics_version,
      COALESCE(lt.explicit_winner_variant, tr.explicit_winner_variant, '') AS explicit_winner_variant,
      COALESCE(lt.highest_share_variant, tr.highest_share_variant, '') AS highest_share_variant,
      COALESCE(lt.operational_decision, tr.operational_decision, '') AS operational_decision,
      COALESCE(lt.youtube_applied_variant, tr.youtube_applied_variant, '') AS youtube_applied_variant,
      COALESCE(lt.inconclusive_reason, tr.inconclusive_reason, '') AS inconclusive_reason,
      COALESCE(lt.inconclusive_reason_evidence, tr.inconclusive_reason_evidence, '') AS inconclusive_reason_evidence,
      tr.options,
      tr.source_payload->>'configuredVariantCount' AS registered_count,
        tr.watch_time_share,
        tr.troubles,
        tr.thumbnail_previews,
        tr.current_youtube_title,
        tr.current_youtube_thumbnail_url,
        tr.youtube_channel_id,
        tr.youtube_channel_title,
      tr.youtube_channel_thumbnail_url,
      tr.option_fingerprint,
      tr.row_fingerprint,
      tr.first_seen_at,
      tr.updated_at,
      tr.last_seen_scan_id,
      tr.possible_retest,
      lt.data_quality_flag,
      EXTRACT(EPOCH FROM statement_timestamp()) * 1000 AS snapshot_ms,
      tr.drifted_at,
      tr.drift_reason,
      tr.previous_source_payload_hash,
      la.action_id AS latest_action_id,
      la.action AS latest_action,
      la.actor_name AS latest_actor,
      la.created_at AS latest_action_at,
        le.event_id AS finish_event_id,
        le.video_id AS finish_event_video_id,
        le.source AS finish_event_source,
        le.report_shares,
        le.verified_element AS verified_element,
        le.explicit_type AS explicit_type,
        le.video_origin, le.search_title, le.search_channel_id,
        le.raw_text AS finish_event_text,
        le.notification_url AS finish_event_url,
        le.channel_id AS finish_event_channel_id,
        le.notification_age AS finish_event_notification_age,
        le.matched_confidence AS matched_confidence,
      le.detected_outcome AS finish_event_outcome,
      le.processing_status AS finish_event_processing_status,
      le.occurred_at AS finish_event_occurred_at,
      le.observed_at AS finish_event_at
    FROM test_runs tr
    LEFT JOIN logical_tests lt ON lt.test_id = tr.test_id
    LEFT JOIN latest_action la ON la.test_run_id = tr.test_run_id
    LEFT JOIN latest_event le ON le.test_run_id = tr.test_run_id
    LEFT JOIN closed_tests closed ON closed.test_id = tr.test_id
    LEFT JOIN review_resolutions rr
      ON rr.target_type = 'test_run'
      AND rr.target_id = tr.test_run_id
      AND rr.action = 'ignore'
      AND rr.undone_at IS NULL
    WHERE tr.status <> 'source_removed'
      AND tr.source_tab_mode = 'active'
      AND NOT (
        tr.start_date IS NOT NULL AND tr.start_date > CURRENT_DATE
        AND tr.finish_date IS NULL
        AND tr.status IN ('running', 'scheduled')
        AND le.event_id IS NULL
        AND la.action IS NULL
      )
      AND NOT (
        tr.start_date IS NOT NULL AND tr.start_date < DATE '2005-01-01'
        AND tr.status IN ('running', 'scheduled', 'missing_data')
      )
      AND (closed.copies IS NULL OR
        tr.status IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear'))
      AND (
      rr.resolution_id IS NULL
      AND NOT EXISTS (
        SELECT 1
        FROM test_runs ignored_source
        JOIN review_resolutions ignored_resolution
          ON ignored_resolution.target_type = 'test_run'
          AND ignored_resolution.target_id = ignored_source.test_run_id
          AND ignored_resolution.action = 'ignore'
          AND ignored_resolution.undone_at IS NULL
        WHERE ignored_source.test_id = tr.test_id
      )
      AND (
        (
          la.action IS NULL
          AND tr.status NOT IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear')
        )
        OR (
          la.action IS NOT NULL
          AND tr.drifted_at IS NOT NULL
          AND tr.status NOT IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear')
        )
        OR (
          la.action IN ('A', 'B', 'C', 'NO_CLEAR')
          AND tr.status IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear')
        )
      )
    )
      AND (
        tr.source_kind <> 'app_registry'
        OR le.event_id IS NOT NULL
      )
    ORDER BY LOWER(tr.channel), tr.finish_date DESC NULLS LAST, tr.updated_at DESC, tr.row_number
  `;
  const shadowed = await shadowedSheetRuns(sql, scanId);
  const candidates = rows
    .filter(row => !shadowed.has(row.test_run_id))
    .map(runRow)
    .filter(activeQueueRun);
  const replays = await historicalReplayIds(sql, candidates.filter(run => run.uncertainVideo));
  const queue = dedupeQueueRuns(candidates.filter(run => !replays.has(run.testRunId)))
    .map(run => applyConnectorCoverage(run, coverage));
  Object.defineProperty(queue, "reviewedReplays", { value: replays.size });
  if (rows.length) Object.defineProperty(queue, "revision", { value: Number(rows[0].snapshot_ms) });
  return queue;
}

export async function listRecentResolvedFinishSignals({ days = 30 } = {}) {
  await ensureSchema();
  const sql = getSql();
  const windowDays = Math.max(1, Math.min(90, Number(days) || 30));
  const rows = await sql`
    WITH recent_finish AS (
      SELECT DISTINCT ON (fe.test_id)
        fe.test_id,
        COALESCE(NULLIF(TRIM(tr.channel), ''), NULLIF(TRIM(fe.channel), ''), 'Unknown source') AS channel,
        COALESCE(fe.occurred_at, fe.observed_at) AS finished_at
      FROM finish_events fe
      JOIN test_runs tr ON tr.test_run_id = fe.test_run_id
      WHERE fe.test_id IS NOT NULL
        AND fe.processing_status = 'matched'
        AND fe.source <> 'metadata'
        AND fe.result_evidence = 'studio_explicit'
        AND fe.result IN ('winner', 'performed_same', 'inconclusive')
        AND COALESCE(fe.occurred_at, fe.observed_at) >= NOW() - (${windowDays} * INTERVAL '1 day')
      ORDER BY fe.test_id, COALESCE(fe.occurred_at, fe.observed_at) DESC
    )
    SELECT
      recent_finish.channel,
      COUNT(*)::int AS resolved_count,
      MAX(recent_finish.finished_at) AS latest_finished_at
    FROM recent_finish
    WHERE EXISTS (
      SELECT 1
      FROM test_runs completed
      WHERE completed.test_id = recent_finish.test_id
        AND completed.status IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear')
    )
    OR EXISTS (
      SELECT 1
      FROM test_actions action
      JOIN test_runs action_run ON action_run.test_run_id = action.test_run_id
      WHERE action.undone_at IS NULL
        AND (action.test_id = recent_finish.test_id OR action_run.test_id = recent_finish.test_id)
    )
    GROUP BY recent_finish.channel
    ORDER BY LOWER(recent_finish.channel)
  `;
  return mergeResolvedFinishSignalChannels(rows, windowDays);
}

export async function cleanupInlineThumbnailData() {
  await ensureSchema();
  const sql = getSql();
  await sql`DELETE FROM thumbnail_previews WHERE url LIKE 'data:%'`;
  await sql`
    UPDATE test_runs
    SET thumbnail_previews = '{}'::jsonb
    WHERE thumbnail_previews::text LIKE '%data:%'
  `;
}

export async function listHistory({ search = "" } = {}) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    WITH history AS (
      SELECT a.*, COALESCE(a.test_id, source.test_id, a.test_run_id) AS decision_key,
        COALESCE(source.test_id, source.test_run_id) AS source_key
      FROM test_actions a JOIN test_runs source ON source.test_run_id = a.test_run_id
    ), moved AS (
      SELECT decision_key, source_key FROM history
      WHERE undone_at IS NULL AND decision_key <> source_key
    ), current_choice AS (
      SELECT DISTINCT ON (decision_key) decision_key, action_id, action, actor_name, created_at
      FROM history WHERE undone_at IS NULL
      ORDER BY decision_key, created_at DESC, action_id DESC
    )
    SELECT
      tr.test_run_id,
      ta.decision_key AS test_id,
      NOT EXISTS (SELECT 1 FROM moved m WHERE ta.decision_key IN (m.decision_key, m.source_key)) AS stable_target,
      tr.source_tab_mode,
      tr.video_id,
      tr.source_kind,
      tr.spreadsheet_id,
      tr.sheet_name,
      tr.row_number,
      tr.test_type,
      tr.channel,
      tr.video_title,
      tr.video_url,
      signal.video_origin, signal.search_title, signal.search_channel_id, signal.finish_event_channel_id,
      signal.finish_event_source, signal.finish_event_text, signal.finish_event_video_id,
      signal.finish_event_url, signal.finish_event_at, signal.finish_event_outcome,
      signal.verified_element, signal.explicit_type, signal.finish_event_notification_age, signal.report_shares,
      tr.start_date,
      tr.finish_date,
      tr.effective_finish_date,
      tr.overdue_days,
      tr.status,
      tr.detected_outcome,
      tr.suggested_winner,
      tr.winner_reason,
      COALESCE(lt.result, tr.result, 'unknown') AS result,
      COALESCE(lt.result_evidence, tr.result_evidence, 'unknown') AS result_evidence,
      COALESCE(lt.result_semantics_version, tr.result_semantics_version, '') AS result_semantics_version,
      COALESCE(lt.explicit_winner_variant, tr.explicit_winner_variant, '') AS explicit_winner_variant,
      COALESCE(lt.highest_share_variant, tr.highest_share_variant, '') AS highest_share_variant,
      COALESCE(lt.operational_decision, tr.operational_decision, '') AS operational_decision,
      COALESCE(lt.youtube_applied_variant, tr.youtube_applied_variant, '') AS youtube_applied_variant,
      COALESCE(lt.inconclusive_reason, tr.inconclusive_reason, '') AS inconclusive_reason,
      COALESCE(lt.inconclusive_reason_evidence, tr.inconclusive_reason_evidence, '') AS inconclusive_reason_evidence,
      tr.options,
      tr.source_payload->>'configuredVariantCount' AS registered_count,
        tr.watch_time_share,
        tr.troubles,
        tr.thumbnail_previews,
        tr.current_youtube_title,
        tr.current_youtube_thumbnail_url,
        tr.youtube_channel_id,
        tr.youtube_channel_title,
      tr.youtube_channel_thumbnail_url,
      tr.option_fingerprint,
      tr.row_fingerprint,
      tr.first_seen_at,
      tr.updated_at,
      tr.last_seen_scan_id,
      tr.possible_retest,
      tr.drifted_at,
      tr.drift_reason,
      tr.previous_source_payload_hash,
      lt.data_quality_flag,
      seen.started_at AS checked_at,
      EXISTS (SELECT 1 FROM test_runs later WHERE later.video_id = tr.video_id AND tr.video_id <> ''
        AND later.test_type = tr.test_type AND later.test_id IS DISTINCT FROM tr.test_id
        AND later.start_date > tr.start_date AND later.status <> 'source_removed') AS retested,
      current_choice.action_id AS latest_action_id,
      current_choice.action AS latest_action,
      current_choice.actor_name AS latest_actor,
      current_choice.created_at AS latest_action_at,
      ta.action_id,
      ta.action,
      ta.actor_name,
      ta.note,
      ta.retest_confirmed,
      ta.created_at AS action_created_at,
      ta.metadata->'supersededActionIds' AS replaced_ids,
      ta.metadata->>'previousId' AS previous_id,
      ta.undone_at,
      ta.undone_by
    FROM history ta
    JOIN test_runs tr ON tr.test_run_id = ta.test_run_id
    LEFT JOIN scan_runs seen ON seen.scan_id = tr.last_seen_scan_id
    LEFT JOIN logical_tests lt ON lt.test_id = ta.decision_key
    LEFT JOIN current_choice ON current_choice.decision_key = ta.decision_key
    LEFT JOIN LATERAL (
      SELECT payload->'youtubeResolution'->>'source' AS video_origin,
        payload->'youtubeResolution'->>'title' AS search_title,
        payload->'youtubeResolution'->>'channelId' AS search_channel_id,
        channel_id AS finish_event_channel_id, source AS finish_event_source,
        raw_text AS finish_event_text, video_id AS finish_event_video_id, notification_url AS finish_event_url,
        observed_at AS finish_event_at, detected_outcome AS finish_event_outcome,
        payload->>'verifiedStatusElement' AS verified_element, payload->>'explicitTestType' AS explicit_type,
        payload->'reportShares' AS report_shares, notification_age AS finish_event_notification_age
      FROM finish_events WHERE (test_id = ta.decision_key OR (test_id IS NULL AND test_run_id = tr.test_run_id))
        AND processing_status = 'matched' AND source <> 'metadata'
      ORDER BY CASE WHEN source = 'studio_page_status' AND payload->>'reportDetail' = 'true' THEN 0 ELSE 1 END,
        (result_evidence = 'studio_explicit') DESC, observed_at DESC, event_id DESC LIMIT 1
    ) signal ON true
    ORDER BY ta.created_at DESC, ta.action_id DESC
  `;
  const resolutions = await sql`
    SELECT r.*, fe.channel, fe.processing_status,
      CASE WHEN fe.payload->>'evidenceVideoId' IS NOT NULL
        AND fe.payload->>'evidenceVideoId' <> fe.video_id THEN '' ELSE fe.video_id END AS video_id,
      COALESCE(NULLIF(fe.payload->>'explicitTestType', ''), fe.payload->>'testType') AS test_type,
      fe.payload->>'videoTitle' AS video_title, fe.raw_text
    FROM review_resolutions r LEFT JOIN finish_events fe ON fe.event_id = r.target_id
    WHERE r.target_type = 'finish_event'
    ORDER BY r.created_at DESC, r.resolution_id DESC
  `;
  // Corrections historically used undone_at too. Preserve the audit fields
  // and use explicit replacement links to distinguish them from an Undo.
  function replacements(records) {
    const ids = new Set();
    for (const record of records) {
      if (record.previousId) ids.add(record.previousId);
      if (Array.isArray(record.supersededActionIds)) {
        for (const id of record.supersededActionIds) ids.add(id);
      }
    }
    return ids;
  }
  function status(id, current, undoneAt, replaced) {
    if (!undoneAt && id === current) return "current";
    return !undoneAt || replaced.has(id) ? "superseded" : "undone";
  }
  const replaced = replacements(rows.map(row => ({
    previousId: row.previous_id, supersededActionIds: row.replaced_ids
  })));
  const items = rows.map((row) => ({
    ...runRow({ ...row, action: row.latest_action, operational_decision: row.latest_action || "" }),
    checkedAt: row.checked_at || "",
    retested: Boolean(row.retested),
    testType: row.test_type || "unknown",
    currentActionId: row.latest_action_id || "",
    canCorrect: row.stable_target && row.source_tab_mode === "active" &&
      row.status !== "source_removed" && row.action_id === row.latest_action_id,
    action: {
      actionId: row.action_id,
      status: status(row.action_id, row.latest_action_id, row.undone_at, replaced),
      action: row.action,
      actorName: row.actor_name,
      note: row.note || "",
      retestConfirmed: Boolean(row.retest_confirmed),
      createdAt: row.action_created_at,
      undoneAt: row.undone_at || "",
      undoneBy: row.undone_by || ""
    }
  }));
  const current = new Map();
  const versions = resolutionVersions(resolutions);
  const replacedResolutions = replacements(versions.map(row => row.metadata || {}));
  for (const row of resolutions) {
    if (!row.undone_at && !current.has(row.target_id)) current.set(row.target_id, row.resolution_id);
  }
  for (const row of resolutions) {
    if (["ignore", "match"].includes(row.action)) continue;
    const currentActionId = current.get(row.target_id) || "";
    for (const version of resolutionVersions([row])) {
      items.push({
        testRunId: `finish_event:${row.target_id}`, unregistered: true,
        currentActionId, canCorrect: row.processing_status === "unmatched" && currentActionId === version.resolution_id,
        videoId: row.video_id || "", channel: row.channel || "",
        videoTitle: row.video_title || row.raw_text || "Studio signal",
        testType: parseStudioNotification({ rawText: row.raw_text || "", testType: row.test_type }).testType || "unknown",
        action: {
          actionId: version.resolution_id, resolutionId: version.resolution_id,
          status: status(version.resolution_id, currentActionId, version.undone_at, replacedResolutions),
          action: version.action, actorName: version.actor_name, note: version.note || "",
          createdAt: version.created_at, undoneAt: version.undone_at || "", undoneBy: version.undone_by || ""
        }
      });
    }
  }
  const edits = await sql`SELECT * FROM finish_case_actions ORDER BY created_at DESC`;
  for (const edit of edits) {
    items.push({
      ...edit.previous, ...edit.correction, caseId:edit.case_id, resolutionId:edit.resolution_id,
      canCorrect:false, unregistered:!edit.correction.testRunId,
      action:{ actionId:edit.resolution_id,resolutionId:edit.resolution_id,
        status:edit.undone_at ? "undone" : "current", action:edit.action.toUpperCase(),
        actorName:edit.actor_name, createdAt:edit.created_at, note:edit.correction.note || edit.previous.reason || "",
        undoneAt:edit.undone_at || "", undoneBy:edit.undone_by || "" }
    });
  }
  // Never reuse stored channel URLs or infer a video from a title or link.
  for (const item of items) {
    item.live = liveCheck(item);
    item.studioUrl = /^[A-Za-z0-9_-]{11}$/.test(item.videoId || "")
      ? `https://studio.youtube.com/video/${item.videoId}/edit` : "";
  }
  return filterHistoryItems(items, { search })
    .sort((a, b) => new Date(b.action.createdAt) - new Date(a.action.createdAt));
}

export async function getTestRun(testRunId) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT tr.*, lt.data_quality_flag,
      COALESCE(lt.result, tr.result) AS result,
      COALESCE(lt.result_evidence, tr.result_evidence) AS result_evidence,
      COALESCE(lt.explicit_winner_variant, tr.explicit_winner_variant) AS explicit_winner_variant,
      (
        SELECT json_agg(row_to_json(ta) ORDER BY ta.created_at DESC, ta.action_id DESC)
        FROM test_actions ta
        JOIN test_runs source ON source.test_run_id = ta.test_run_id
        WHERE COALESCE(ta.test_id, source.test_id, ta.test_run_id) = COALESCE(tr.test_id, tr.test_run_id)
          AND ta.undone_at IS NULL
      ) AS actions,
      (
        SELECT json_agg(row_to_json(fe) ORDER BY fe.observed_at DESC)
        FROM finish_events fe
        WHERE fe.test_run_id = tr.test_run_id
      ) AS finish_events
    FROM test_runs tr
    LEFT JOIN logical_tests lt ON lt.test_id = tr.test_id
    WHERE tr.test_run_id = ${testRunId}
    LIMIT 1
  `;
  if (!rows[0]) return null;
  const actions = fromJson(rows[0].actions, []);
  const latest = actions[0];
  return {
    ...runRow({ ...rows[0], latest_action: latest?.action, latest_actor: latest?.actor_name,
      latest_action_at: latest?.created_at, latest_action_id: latest?.action_id }),
    latestActionId: latest?.action_id || "",
    actions,
    finishEvents: fromJson(rows[0].finish_events, []),
    emptyResultColumns: emptyResultColumns(fromJson(rows[0].source_payload, {}), rows[0].test_type)
  };
}

// Where a result still has to be typed. Cells filled in the latest scan are left out.
function emptyResultColumns({ headers, row = [], configuredVariantCount }, testType) {
  if (!Array.isArray(headers)) return {};
  const { finishIdx, shareIndices } = resultColumns(headers, testType, configuredVariantCount);
  return Object.fromEntries(Object.entries({ finish: finishIdx, ...shareIndices })
    .filter(([, index]) => index !== null && !String(row[index] ?? "").trim()));
}

export async function listRunsForVideo(videoId) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT tr.*
    FROM test_runs tr
    WHERE tr.video_id = ${videoId}
    ORDER BY tr.effective_finish_date DESC NULLS LAST, tr.updated_at DESC
  `;
  return rows.map(runRow);
}

function decisionError(message = "This decision changed. Refresh and review the latest choice.", status = 409) {
  return Object.assign(new Error(message), { status });
}

function decisionHash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

// Neon HTTP batches cannot branch between statements. Prepare the edit from a
// snapshot, lock the parent, then compare that same snapshot in a fresh statement.
// Every write reads from "checked": a lost race changes zero rows.
const actionSnapshot = `
  SELECT tr.test_id, tr.test_run_id, tr.possible_retest, tr.status, tr.source_tab_mode, lt.data_quality_flag,
    EXISTS (
      SELECT 1 FROM test_actions a JOIN test_runs source ON source.test_run_id = a.test_run_id
      WHERE a.undone_at IS NULL AND a.test_id <> COALESCE(source.test_id, source.test_run_id)
        AND COALESCE(tr.test_id, tr.test_run_id) IN (a.test_id, COALESCE(source.test_id, source.test_run_id))
    ) AS moving_decision,
    EXISTS (SELECT 1 FROM review_resolutions rr WHERE rr.target_type = 'test_run'
      AND rr.target_id = tr.test_run_id AND rr.action = 'ignore' AND rr.undone_at IS NULL) AS ignored,
    COALESCE(lt.result, tr.result) AS result,
    COALESCE(lt.result_evidence, tr.result_evidence) AS result_evidence,
    COALESCE(lt.explicit_winner_variant, tr.explicit_winner_variant) AS explicit_winner_variant,
    COALESCE((
      SELECT jsonb_agg(to_jsonb(a) ORDER BY a.created_at DESC, a.action_id DESC)
      FROM test_actions a
      JOIN test_runs source ON source.test_run_id = a.test_run_id
      WHERE COALESCE(a.test_id, source.test_id, a.test_run_id) = COALESCE(tr.test_id, tr.test_run_id)
    ), '[]'::jsonb) AS decisions
  FROM test_runs tr
  LEFT JOIN logical_tests lt ON lt.test_id = tr.test_id
  WHERE tr.test_run_id = $1 AND (tr.test_id IS NULL OR lt.test_id IS NOT NULL)
`;

const resolutionSnapshot = `
  SELECT target.*, COALESCE((
    SELECT jsonb_agg(to_jsonb(r) ORDER BY r.created_at DESC, r.resolution_id DESC)
    FROM review_resolutions r WHERE r.target_type = $2 AND r.target_id = $1
  ), '[]'::jsonb) AS decisions
  FROM (
    SELECT fe.processing_status AS status, fe.test_run_id, fe.test_id, fe.video_id,
      fe.channel_id, fe.source, fe.result, fe.result_evidence, fe.explicit_winner_variant,
      fe.raw_text, COALESCE(NULLIF(fe.payload->>'explicitTestType', ''), fe.payload->>'testType') AS test_type,
      FALSE AS has_decision
    FROM inbox_events fe WHERE $2 = 'finish_event' AND fe.event_id = $1
    UNION ALL
    SELECT tr.status, tr.test_run_id, tr.test_id, tr.video_id, tr.youtube_channel_id,
      tr.source_kind, tr.result, tr.result_evidence, tr.explicit_winner_variant, '', tr.test_type,
      EXISTS (SELECT 1 FROM test_actions a JOIN test_runs source ON source.test_run_id = a.test_run_id
        WHERE COALESCE(a.test_id, source.test_id, a.test_run_id) = COALESCE(tr.test_id, tr.test_run_id)
          AND a.undone_at IS NULL)
    FROM test_runs tr WHERE $2 = 'test_run' AND tr.test_run_id = $1
  ) target
`;

async function decisionSnapshot(sql, targetId, targetType) {
  const query = targetType ? resolutionSnapshot : actionSnapshot;
  const params = targetType ? [targetId, targetType] : [targetId];
  const [row] = await sql.query(`
    SELECT current_state.*, md5(to_jsonb(current_state)::text) AS revision,
      clock_timestamp()::text AS changed_at
    FROM (${query}) current_state`, params);
  if (!row) throw decisionError("Review target no longer exists. Refresh and try again.", 404);
  if (row.status === "source_removed") throw decisionError("Source removed. Refresh the queue.");
  if (!targetType && row.source_tab_mode !== "active") throw decisionError("Source inactive. Refresh the queue.");
  // A later ownership repair would otherwise stack the old and new decisions.
  if (row.moving_decision) throw decisionError("Decision ownership changed. Refresh after the scan finishes.");
  return row;
}

function decisionConflict(state, action) {
  if (state.data_quality_flag === "conflicting_finish_evidence") return true;
  return deriveQueueStatus({
    baseQueueStatus: state.status,
    hasAction: true,
    latestAction: action,
    result: state.result,
    resultEvidence: state.result_evidence,
    explicitWinnerVariant: state.explicit_winner_variant
  }) === "action_conflict";
}

function planDecision(state, input, resolution = false) {
  const idKey = resolution ? "resolution_id" : "action_id";
  const active = state.decisions.filter((row) => !row.undone_at);
  const current = active[0];
  if ((!current && state.ignored) || state.has_decision) throw decisionError();
  if (resolution && input.replacePrevious && ["ignore", "match"].includes(current?.action)) throw decisionError();
  const currentId = current?.[idKey] || "";
  const actor = input.actorName || "Reviewer";
  const operation = input.operationId ? decisionHash(JSON.stringify([actor, input.operationId])) : "";
  const fingerprint = decisionHash(JSON.stringify([
    input.action, input.note || "", input.expectedActionId || "", input.testRunId || "",
    input.retestConfirmed === true
  ]));
  const replay = operation && state.decisions.find((row) => row.metadata?.operation === operation);
  if (replay && (replay !== current || replay.metadata.fingerprint !== fingerprint)) throw decisionError();
  const same = current && sameReviewDecision(current.action, current.note, input.action, input.note);
  if (input.replacePrevious && !replay && (!currentId || input.expectedActionId !== currentId)) {
    throw decisionError();
  }
  if (input.expectedActionId && !replay && input.expectedActionId !== currentId) throw decisionError();
  if (same && (input.action !== "match" || current.metadata?.testRunId === input.testRunId)) {
    return { duplicate: true, currentActionId: currentId };
  }
  if (current && !input.replacePrevious) throw decisionError();
  if (!resolution && state.possible_retest && !current && !input.retestConfirmed) {
    throw decisionError("Confirm this is a separate retest run before saving.", 400);
  }
  const undoToken = crypto.randomUUID();
  const id = crypto.randomUUID();
  return {
    id, actor, undoToken, currentActionId: id, corrected: Boolean(current), duplicate: false,
    metadata: {
      operation, fingerprint, undoHash: decisionHash(undoToken),
      previousId: currentId, supersededActionIds: currentId ? [currentId] : [],
      otherActiveIds: active.slice(1).map((row) => row[idKey])
    }
  };
}

function verifyUndo(state, id, actorName, undoToken, key) {
  const [current, ...others] = state.decisions.filter((row) => !row.undone_at);
  if (!undoToken || current?.[key] !== id || current.actor_name !== actorName ||
      current.metadata?.undoHash !== decisionHash(undoToken) ||
      JSON.stringify(others.map(row => row[key])) !== JSON.stringify(current.metadata.otherActiveIds || [])) {
    throw decisionError("This operation cannot be undone. Refresh and check History.");
  }
  return current.metadata.previousId || "";
}

function actionLocks(txn, state) {
  const key = state.test_id ?? state.test_run_id;
  return [
    txn`SELECT test_id FROM logical_tests WHERE test_id = ${key} FOR UPDATE`,
    txn`SELECT test_run_id FROM test_runs
      WHERE COALESCE(test_id, test_run_id) = ${key}
      ORDER BY test_run_id FOR UPDATE`,
    txn`SELECT a.action_id FROM test_actions a JOIN test_runs source ON source.test_run_id = a.test_run_id
      WHERE COALESCE(a.test_id, source.test_id, a.test_run_id) = ${key}
      ORDER BY a.action_id FOR UPDATE OF a`
  ];
}

async function writeAction(sql, state, edit) {
  // Only the explicitly selected current action may be retired. In particular,
  // never turn older imported/merged decisions into synthetic Undo events.
  const retiring = state.decisions.find(row => !row.undone_at)?.action_id;
  const [, , , [saved]] = await sql.transaction((txn) => [
    ...actionLocks(txn, state),
    txn.query(`
      WITH checked AS (
        SELECT s.* FROM (${actionSnapshot}) s WHERE md5(to_jsonb(s)::text) = $2
          AND ($5::text IS NULL OR NOT EXISTS (
            SELECT 1 FROM jsonb_array_elements(s.decisions) d
            WHERE d->>'undone_at' IS NULL AND d->>'action_id' <> $10
              AND (d->>'created_at')::timestamptz >= statement_timestamp()
          ))
      ), retired AS (
        UPDATE test_actions a SET undone_at = statement_timestamp(), undone_by = $3
        FROM checked s
        WHERE a.action_id = $10 AND a.undone_at IS NULL
      ), restored AS (
        UPDATE test_actions a SET undone_at = NULL, undone_by = '',
          metadata = a.metadata - 'undoHash'
        FROM checked s WHERE a.action_id = $4 AND a.undone_at IS NOT NULL
          AND a.action_id IN (SELECT item->>'action_id' FROM jsonb_array_elements(s.decisions) item)
        RETURNING a.action
      ), appended AS (
        INSERT INTO test_actions (action_id, test_run_id, test_id, action, actor_name,
          note, retest_confirmed, metadata, created_at)
        SELECT $5, test_run_id, test_id, $6, $3, $7, $8::boolean, $9::jsonb, statement_timestamp()
        FROM checked WHERE $5::text IS NOT NULL
        RETURNING *
      ), next_choice AS (
        SELECT s.*, COALESCE((SELECT action FROM appended), (SELECT action FROM restored), '') AS choice
        FROM checked s
      ), logical_update AS (
        UPDATE logical_tests lt SET operational_decision = n.choice, updated_at = NOW()
        FROM next_choice n WHERE lt.test_id = COALESCE(n.test_id, n.test_run_id)
      ), run_update AS (
        UPDATE test_runs tr SET operational_decision = n.choice
        FROM next_choice n WHERE COALESCE(tr.test_id, tr.test_run_id) = COALESCE(n.test_id, n.test_run_id)
        RETURNING tr.*
      )
      SELECT r.*, (SELECT to_jsonb(a) FROM appended a) AS saved_action,
        (SELECT json_agg(row_to_json(fe) ORDER BY fe.observed_at DESC)
          FROM finish_events fe WHERE fe.test_run_id = r.test_run_id) AS finish_events
      FROM run_update r WHERE r.test_run_id = $1
    `, [state.test_run_id, state.revision, edit.actor, edit.restoreId || null, edit.id || null,
      edit.action || "", edit.note || "", edit.retestConfirmed === true, toJson(edit.metadata || {}), retiring ?? null])
  ]);
  if (!saved) throw decisionError();
  return saved;
}

export async function completeTestRun(input) {
  await ensureSchema();
  const sql = getSql();
  const state = await decisionSnapshot(sql, input.testRunId);
  const plan = planDecision(state, input);
  const conflict = decisionConflict(state, input.action);
  if (plan.duplicate) {
    const test = await getTestRun(input.testRunId);
    if (test?.latestActionId !== plan.currentActionId) throw decisionError();
    return {
      ...plan, actionId: "", corrected: false, conflict: conflict || test.queueStatus === "action_conflict",
      test: conflict ? { ...test, queueStatus: "action_conflict" } : test
    };
  }
  const saved = await writeAction(sql, state, {
    ...input, ...plan,
    metadata: { ...plan.metadata, source: plan.corrected ? "conflict_resolution" : "detector_modal" }
  });
  const action = saved.saved_action;
  const test = runRow({
    ...saved, data_quality_flag: state.data_quality_flag, result: state.result, result_evidence: state.result_evidence,
    latest_action_id: plan.id,
    explicit_winner_variant: state.explicit_winner_variant,
    latest_action: action.action, latest_actor: action.actor_name, latest_action_at: action.created_at
  });
  return {
    test: { ...test, queueStatus: conflict ? "action_conflict" : test.queueStatus,
      actions: [action], finishEvents: saved.finish_events || [] },
    actionId: plan.id, currentActionId: plan.id,
    undoToken: plan.undoToken, corrected: plan.corrected, duplicate: false,
    conflict: conflict || test.queueStatus === "action_conflict"
  };
}

export async function undoTestAction({ actionId, actorName = "Reviewer", undoToken }) {
  await ensureSchema();
  const sql = getSql();
  const [target] = await sql`SELECT test_run_id FROM test_actions WHERE action_id = ${actionId}`;
  if (!target) throw decisionError();
  const state = await decisionSnapshot(sql, target.test_run_id);
  const restoreId = verifyUndo(state, actionId, actorName, undoToken, "action_id");
  if (restoreId && !state.decisions.some((row) => row.action_id === restoreId && row.undone_at)) {
    throw decisionError();
  }
  await writeAction(sql, state, { actor: actorName, restoreId });
  return { actionId, testRunId: target.test_run_id, currentActionId: restoreId };
}

// The legacy unique key is (target_type, target_id, action). Keep one physical
// slot per action, retaining every displaced version in that slot's JSON history.
function resolutionVersions(rows) {
  return rows.flatMap((row) => {
    const { priorVersions = [], ...metadata } = row.metadata || {};
    return [{ ...row, metadata }, ...(Array.isArray(priorVersions) ? priorVersions : [])];
  });
}

function resolutionSlots(rows) {
  const slots = new Map();
  for (const row of rows) {
    const slot = slots.get(row.action);
    if (!slot) {
      slots.set(row.action, { ...row, metadata: { ...row.metadata, priorVersions: [] } });
    } else if (!row.undone_at) {
      throw decisionError();
    } else {
      slot.metadata.priorVersions.push(row);
    }
  }
  return [...slots.values()];
}

async function writeResolution(sql, state, input, versions) {
  const { targetType, targetId, testRunId } = input;
  const matching = input.action === "match";
  const type = matching ? parseStudioNotification({ rawText: state.raw_text, testType: state.test_type }).testType : "";
  const results = await sql.transaction((txn) => [
    ...(matching ? [
      txn`SELECT lt.test_id FROM logical_tests lt JOIN test_runs tr ON tr.test_id = lt.test_id
        WHERE tr.test_run_id = ${testRunId} FOR UPDATE OF lt`,
      txn`SELECT test_run_id FROM test_runs WHERE test_run_id = ${testRunId} FOR UPDATE`
    ] : []),
    targetType === "finish_event"
      ? txn`SELECT event_id FROM finish_events WHERE event_id = ${targetId} FOR UPDATE`
      : txn`SELECT test_run_id FROM test_runs WHERE test_run_id = ${targetId} FOR UPDATE`,
    txn.query(`
      WITH checked AS (
        SELECT s.* FROM (${resolutionSnapshot}) s WHERE md5(to_jsonb(s)::text) = $3
      ), matched AS (
        UPDATE finish_events fe SET test_run_id = tr.test_run_id, test_id = tr.test_id,
          processing_status = 'matched', matched_confidence = 'manual',
          actor_name = $6, updated_at = NOW()
        FROM checked s, test_runs tr JOIN logical_tests lt ON lt.test_id = tr.test_id
        WHERE $5::text IS NOT NULL AND tr.test_run_id = $5 AND tr.status <> 'source_removed'
          AND fe.event_id = $1 AND s.status = 'unmatched' AND s.test_id IS NULL
          AND COALESCE(s.test_run_id, '') = '' AND s.source <> 'metadata'
          AND (s.video_id = '' OR tr.video_id = s.video_id)
          AND ($7::text = '' OR tr.test_type IN ('', 'unknown', $7))
          AND (s.channel_id = '' OR tr.youtube_channel_id = '' OR tr.youtube_channel_id = s.channel_id)
        RETURNING fe.*
      ), evidence AS (
        SELECT m.*, EXISTS (
          SELECT 1 FROM finish_events other
          WHERE other.test_id = m.test_id AND other.processing_status = 'matched'
            AND other.source <> 'metadata' AND other.result_evidence = 'studio_explicit'
            AND other.result IN ('winner', 'performed_same', 'inconclusive')
            AND (other.result <> m.result OR (other.explicit_winner_variant <> ''
              AND m.explicit_winner_variant <> '' AND other.explicit_winner_variant <> m.explicit_winner_variant))
        ) AS disputed
        FROM matched m
      ), projected AS (
        UPDATE logical_tests lt SET
          result = CASE WHEN m.disputed THEN 'unknown' ELSE m.result END,
          result_evidence = CASE WHEN m.disputed THEN 'unknown' ELSE m.result_evidence END,
          result_semantics_version = m.result_semantics_version,
          data_quality_flag = CASE WHEN m.disputed THEN 'conflicting_finish_evidence'
            WHEN lt.data_quality_flag IN ('conflicting_finish_evidence','missing_finish_evidence','missing_start_and_finish_evidence')
              THEN '' ELSE lt.data_quality_flag END,
          explicit_winner_variant = CASE WHEN m.disputed THEN ''
            WHEN lt.result_evidence = 'studio_explicit' AND lt.result = m.result
              THEN COALESCE(NULLIF(m.explicit_winner_variant, ''), lt.explicit_winner_variant)
            ELSE m.explicit_winner_variant END,
          inconclusive_reason = CASE WHEN m.disputed THEN '' ELSE m.inconclusive_reason END,
          inconclusive_reason_evidence = CASE WHEN m.disputed THEN '' ELSE m.inconclusive_reason_evidence END,
          youtube_applied_variant = COALESCE(NULLIF(m.youtube_applied_variant, ''), lt.youtube_applied_variant),
          lifecycle_status = 'finished', updated_at = NOW()
        FROM evidence m WHERE lt.test_id = m.test_id AND m.result_evidence = 'studio_explicit'
          AND m.result IN ('winner', 'performed_same', 'inconclusive')
      ), written AS (
        INSERT INTO review_resolutions (resolution_id, target_type, target_id, action,
          actor_name, note, metadata, created_at, undone_at, undone_by)
        SELECT v.resolution_id, $2, $1, v.action, v.actor_name, v.note, v.metadata,
          v.created_at, v.undone_at, v.undone_by
        FROM checked CROSS JOIN jsonb_populate_recordset(NULL::review_resolutions, $4::jsonb) v
        WHERE $5::text IS NULL OR EXISTS (SELECT 1 FROM matched)
        ON CONFLICT (target_type, target_id, action) DO UPDATE SET
          resolution_id = EXCLUDED.resolution_id, actor_name = EXCLUDED.actor_name,
          note = EXCLUDED.note, metadata = EXCLUDED.metadata, created_at = EXCLUDED.created_at,
          undone_at = EXCLUDED.undone_at, undone_by = EXCLUDED.undone_by
        WHERE review_resolutions.resolution_id IS DISTINCT FROM EXCLUDED.resolution_id
           OR review_resolutions.undone_at IS DISTINCT FROM EXCLUDED.undone_at
        RETURNING resolution_id
      )
      SELECT (SELECT COUNT(*) FROM written) AS saved,
        (SELECT raw_text FROM matched) AS raw_text, (SELECT detected_outcome FROM matched) AS detected_outcome
    `, [targetId, targetType, state.revision, toJson(resolutionSlots(versions)),
      matching ? testRunId : null, input.actorName || "Reviewer", type || ""])
  ]);
  const result = results.at(-1)[0];
  if (!Number(result?.saved)) throw decisionError("Review target changed or does not match. Refresh and try again.");
  return result;
}

export async function resolveReviewItem(input) {
  await ensureSchema();
  const sql = getSql();
  const { targetType, targetId, action = "ignore", note = "", metadata = {} } = input;
  const state = await decisionSnapshot(sql, targetId, targetType);
  if (targetType === "finish_event" && state.status !== "unmatched" && action !== "match") throw decisionError();
  const versions = resolutionVersions(state.decisions);
  const plan = planDecision({ ...state, decisions: versions }, { ...input, action }, true);
  const matching = action === "match";
  const conflict = !matching && action !== "ignore" && decisionConflict(state, action);
  const base = { targetType, targetId, action, conflict, currentActionId: plan.currentActionId };
  if (plan.duplicate) {
    if (matching && (state.status !== "matched" || state.test_run_id !== input.testRunId)) throw decisionError();
    return { ...base, resolutionId: "", duplicate: true, corrected: false };
  }
  if (targetType === "finish_event" && state.status !== "unmatched") throw decisionError();
  const next = {
    resolution_id: plan.id, action, actor_name: plan.actor, note,
    created_at: state.changed_at, undone_at: null, undone_by: "",
    metadata: {
      source: String(metadata?.source || ""), testRunId: input.testRunId || metadata?.testRunId || "",
      ...plan.metadata
    }
  };
  for (const row of versions) {
    if (row.resolution_id !== plan.metadata.previousId) continue;
    row.undone_at = state.changed_at;
    row.undone_by = plan.actor;
  }
  const result = await writeResolution(sql, state, input, [next, ...versions]);
  return {
    ...base, resolutionId: plan.id, duplicate: false, corrected: plan.corrected,
    ...(matching ? { raw_text: result.raw_text, detected_outcome: result.detected_outcome, video_id: state.video_id }
      : { undoToken: plan.undoToken })
  };
}

export async function undoReviewResolution({ resolutionId, actorName = "Reviewer", undoToken }) {
  await ensureSchema();
  const sql = getSql();
  const [target] = await sql`
    SELECT target_type, target_id FROM review_resolutions WHERE resolution_id = ${resolutionId}
  `;
  if (!target) throw decisionError();
  const targetType = target.target_type;
  const targetId = target.target_id;
  const state = await decisionSnapshot(sql, targetId, targetType);
  if (targetType === "finish_event" && state.status !== "unmatched") throw decisionError();
  const previousId = verifyUndo(state, resolutionId, actorName, undoToken, "resolution_id");
  const versions = resolutionVersions(state.decisions);
  const previous = versions.find((row) => row.resolution_id === previousId);
  if (previousId && !previous?.undone_at) throw decisionError();
  for (const row of versions) {
    if (row === previous) {
      row.undone_at = null;
      row.undone_by = "";
      delete row.metadata.undoHash;
    } else if (row.resolution_id === resolutionId) {
      row.undone_at = state.changed_at;
      row.undone_by = actorName;
    }
  }
  const ordered = previous ? [previous, ...versions.filter((row) => row !== previous)] : versions;
  await writeResolution(sql, state, { targetType, targetId, actorName }, ordered);
  return { resolutionId, targetType, targetId, currentActionId: previousId };
}

export async function matchFinishEventToTestRun({ eventId, testRunId, actorName, note, operationId }) {
  const result = await resolveReviewItem({
    targetType: "finish_event", targetId: eventId, action: "match",
    testRunId, actorName, note, operationId
  });
  return { ...result, event_id: eventId, test_run_id: testRunId };
}

export async function listConnectorActiveRuns() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT
      tr.test_run_id,
      tr.test_id,
      tr.video_id,
      tr.source_kind,
      tr.sheet_name,
      tr.row_number,
      tr.test_type,
      tr.channel,
      tr.video_title,
      tr.video_url,
      tr.studio_url,
      tr.start_date,
      tr.finish_date,
      tr.status,
      tr.detected_outcome,
        tr.suggested_winner,
        tr.options,
        tr.current_youtube_title,
        tr.current_youtube_thumbnail_url,
        tr.youtube_channel_id,
        tr.youtube_channel_title,
      tr.youtube_channel_thumbnail_url,
      tr.thumbnail_previews,
      tr.updated_at
    FROM test_runs tr
    WHERE tr.status NOT IN ('scheduled', 'sheet_marked_done', 'result_logged', 'winner_found', 'no_clear', 'source_removed')
      AND tr.source_tab_mode = 'active'
      AND (tr.start_date IS NULL OR tr.start_date <= CURRENT_DATE)
      AND (tr.start_date IS NULL OR tr.start_date >= DATE '2005-01-01')
      AND NOT EXISTS (
        SELECT 1 FROM test_actions ta
        WHERE ta.undone_at IS NULL
          AND (
            ta.test_run_id = tr.test_run_id
            OR (ta.test_id IS NOT NULL AND ta.test_id = tr.test_id)
          )
      )
    ORDER BY LOWER(tr.channel), tr.updated_at DESC
    LIMIT 1000
  `;
  const hidden = await shadowedSheetRuns(sql);
  return rows.filter(row => !hidden.has(row.test_run_id)).map(runRow);
}

// Tests past their two weeks that Studio has not reported yet, newest first. After a third week they stay a manual check.
export async function listDueRuns(activeRuns, today = new Date()) {
  const day = days => new Date(today.getTime() - days * 86400000).toISOString().slice(0, 10);
  const due = activeRuns.filter(run => run.videoId && run.startDate >= day(21) && run.startDate <= day(14))
    .sort((a, b) => b.startDate.localeCompare(a.startDate));
  if (!due.length) return [];
  const reported = await getSql()`SELECT DISTINCT test_run_id FROM finish_events
    WHERE processing_status = 'matched' AND source <> 'metadata' AND test_run_id = ANY(${due.map(run => run.testRunId)}::text[])`;
  const known = new Set(reported.map(row => row.test_run_id));
  return due.filter(run => !known.has(run.testRunId));
}

export async function listKnownYouTubeChannels() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    WITH candidates AS (
      SELECT display_name, youtube_channel_id, priority, updated_at, 0 AS source_priority
      FROM channel_registry
      WHERE enabled = TRUE AND youtube_channel_id <> ''
      UNION ALL
      SELECT COALESCE(NULLIF(youtube_channel_title, ''), NULLIF(channel, ''), 'Unknown source'),
        youtube_channel_id, 1000, updated_at, 1
      FROM test_runs
      WHERE youtube_channel_id <> ''
    ), ranked AS (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY youtube_channel_id
        ORDER BY source_priority, updated_at DESC
      ) AS row_rank
      FROM candidates
    )
    SELECT display_name AS channel, youtube_channel_id,
      display_name AS youtube_channel_title, updated_at
    FROM ranked
    WHERE row_rank = 1
    ORDER BY priority, LOWER(display_name)
  `;
  return rows.map((row) => ({
    channel: row.youtube_channel_title || row.channel || "",
    youtubeChannelTitle: row.youtube_channel_title || "",
    youtubeChannelId: row.youtube_channel_id || ""
  }));
}

export async function syncChannelRegistry(records = []) {
  await ensureSchema();
  const sql = getSql();
  const byKey = new Map();
  for (const record of records) {
    const youtubeChannelId = String(record.youtubeChannelId || "").trim();
    const displayName = canonicalChannelName(record.youtubeChannelTitle || record.channel || record.sheetName) || "Unknown source";
    const normalizedName = normalizeMatchText(displayName).replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
    const channelKey = youtubeChannelId ? `id:${youtubeChannelId}` : `name:${normalizedName || "unknown"}`;
    const aliases = Array.from(new Set([
      record.channel,
      record.youtubeChannelTitle,
      record.sheetName,
      displayName
    ].map((item) => String(item || "").trim()).filter(Boolean)));
    const existing = byKey.get(channelKey);
    byKey.set(channelKey, {
      channel_key: channelKey,
      youtube_channel_id: youtubeChannelId,
      display_name: displayName,
      aliases: Array.from(new Set([...(existing?.aliases || []), ...aliases])),
      provisional: !youtubeChannelId
    });
  }
  const rows = Array.from(byKey.values());
  if (!rows.length) return 0;
  await sql.query(
    `
      INSERT INTO channel_registry (
        channel_key, youtube_channel_id, display_name, aliases, provisional, updated_at
      )
      SELECT channel_key, youtube_channel_id, display_name, aliases, provisional, NOW()
      FROM jsonb_to_recordset($1::jsonb) AS row_data(
        channel_key text, youtube_channel_id text, display_name text, aliases jsonb, provisional boolean
      )
      ON CONFLICT (channel_key) DO UPDATE SET
        youtube_channel_id = CASE
          WHEN EXCLUDED.youtube_channel_id <> '' THEN EXCLUDED.youtube_channel_id
          ELSE channel_registry.youtube_channel_id
        END,
        display_name = CASE
          WHEN EXCLUDED.provisional = FALSE THEN EXCLUDED.display_name
          ELSE channel_registry.display_name
        END,
        aliases = (
          SELECT COALESCE(jsonb_agg(value ORDER BY value), '[]'::jsonb)
          FROM (
            SELECT DISTINCT value
            FROM jsonb_array_elements_text(channel_registry.aliases || EXCLUDED.aliases) AS alias_rows(value)
          ) unique_aliases
        ),
        provisional = channel_registry.provisional AND EXCLUDED.provisional,
        updated_at = NOW()
    `,
    [JSON.stringify(rows)]
  );
  return rows.length;
}

// Everything matchFinishEventToRun could accept: the same video, or the same letters and digits in a title.
// Titles with accents or emoji stay in because SQL does not normalize them the way the matcher does.
function matchableBy(events) {
  if (!events) return { all: true, videoIds: [], titles: [] };
  const titles = events.flatMap(event => [event.videoTitle, parseStudioNotification(event).videoTitle]);
  return {
    all: false,
    videoIds: [...new Set(events.map(event => event.videoId).filter(Boolean))],
    titles: [...new Set(titles.map(title => normalizeMatchText(title).replaceAll(" ", "")).filter(Boolean))]
  };
}

async function listConnectorMatchRuns({ includeManaged = false, scanId = "", matchingOnly = false, events } = {}) {
  await ensureSchema();
  const sql = getSql();
  const wanted = matchableBy(events);
  const rows = await sql`
    SELECT
      decision.created_at AS reviewed_at,
      CASE WHEN NOT ${matchingOnly}::boolean THEN decision.action END AS reviewed_choice,
      CASE WHEN NOT ${matchingOnly}::boolean THEN decision.actor_name END AS reviewed_by,
      CASE WHEN NOT ${matchingOnly}::boolean THEN decision.reason END AS reviewed_reason,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.watch_time_share END AS saved_shares,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.result END AS saved_result,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.result_evidence END AS saved_evidence,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.explicit_winner_variant END AS saved_winner,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.inconclusive_reason END AS saved_reason,
      tr.test_run_id,
      tr.test_id,
      tr.video_id,
      tr.source_kind,
      tr.sheet_name,
      tr.row_number,
      tr.test_type,
      tr.channel,
      tr.video_title,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.video_url END AS video_url,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.studio_url END AS studio_url,
      tr.start_date,
      tr.finish_date,
      tr.status,
      tr.detected_outcome,
        tr.suggested_winner,
        tr.options,
        tr.current_youtube_title,
        CASE WHEN NOT ${matchingOnly}::boolean THEN tr.current_youtube_thumbnail_url END AS current_youtube_thumbnail_url,
        tr.youtube_channel_id,
        tr.youtube_channel_title,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.youtube_channel_thumbnail_url END AS youtube_channel_thumbnail_url,
      CASE WHEN NOT ${matchingOnly}::boolean THEN tr.thumbnail_previews END AS thumbnail_previews,
      tr.updated_at
    FROM test_runs tr
    LEFT JOIN LATERAL (
      SELECT a.created_at, a.action, a.actor_name, split_part(a.note, chr(10), 1) AS reason
      FROM test_actions a
      WHERE a.undone_at IS NULL AND (a.test_id = tr.test_id OR
        (a.test_run_id = tr.test_run_id AND (a.test_id IS NULL OR tr.test_id IS NULL)))
      ORDER BY a.created_at DESC, a.action_id DESC LIMIT 1
    ) decision ON true
    WHERE tr.status NOT IN ('scheduled', 'missing_data', 'source_removed')
      AND tr.source_tab_mode = 'active'
      AND (tr.start_date IS NULL OR tr.start_date <= CURRENT_DATE OR tr.finish_date IS NOT NULL)
      AND (tr.start_date IS NULL OR tr.start_date >= DATE '2005-01-01' OR tr.finish_date IS NOT NULL)
      AND (${includeManaged}::boolean OR tr.source_kind <> 'app_registry')
      AND (${wanted.all}::boolean OR tr.video_id = ANY(${wanted.videoIds}::text[]) OR EXISTS (
        SELECT 1 FROM (
          SELECT tr.video_title AS title UNION ALL SELECT tr.current_youtube_title
          UNION ALL SELECT value FROM jsonb_each_text(
            CASE WHEN jsonb_typeof(tr.options) = 'object' THEN tr.options ELSE '{}'::jsonb END)
        ) named
        WHERE named.title ~ '[^\\x01-\\x7F]'
          OR regexp_replace(replace(lower(named.title), '&', 'and'), '[^a-z0-9]+', '', 'g') = ANY(${wanted.titles}::text[])
      ))
    ORDER BY
      CASE WHEN tr.source_kind = 'app_registry' THEN 1 ELSE 0 END,
      CASE
        WHEN tr.status IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear')
          OR EXISTS (
            SELECT 1 FROM test_actions ta
            WHERE ta.test_run_id = tr.test_run_id AND ta.undone_at IS NULL
          )
        THEN 1
        ELSE 0
      END,
      LOWER(tr.channel),
      tr.updated_at DESC
  `;
  const shadowed = await shadowedSheetRuns(sql, scanId);
  return rows.filter(row => !shadowed.has(row.test_run_id)).map(row => ({
    ...runRow(row), reviewedAt: row.reviewed_at || "",
    sheetShares: fromJson(row.saved_shares, {}),
    reviewerDecision: row.reviewed_choice ? {
      action: row.reviewed_choice, label: reviewActionLabel(row.reviewed_choice, row.reviewed_reason),
      actor: row.reviewed_by, at: row.reviewed_at
    } : null,
    sheetResult: row.saved_evidence === "sheet_explicit" ? {
      result: row.saved_result, explicitWinnerVariant: row.saved_winner,
      inconclusiveReason: row.saved_reason, resultEvidence: "sheet_explicit"
    } : null
  }));
}

export async function listFinishSignalMatchCandidates(options) {
  return listConnectorMatchRuns(options);
}

// Recover evidence from a reviewer-supplied Studio report without running
// connector cleanup, creating a test, or touching shares or decisions.
export async function recordReviewedStudioReport({ testId, videoId, channelId, testType, rawText, actorName }) {
  if (!testId || !actorName) throw new Error("An existing test and reviewer are required.");
  const event = parseStudioNotification({
    source: "studio_page_status", parserVersion: "reviewer-transcription-v1",
    verifiedStatusElement: true, videoId, channelId, explicitTestType: testType,
    rawText, url: "https://studio.youtube.com/video/" + videoId + "/edit", observedAt: new Date().toISOString()
  });
  if (!event.reportDetail || !event.inconclusiveReason || !isStudioFinishEvidence(event)) {
    throw new Error("Provide the typed, dated Studio report and its specific inconclusive reason.");
  }
  const { run } = matchFinishEventToRun(event, await listConnectorMatchRuns());
  if (run?.testId !== testId) throw new Error("The report does not match exactly one existing logical test.");
  const sql = getSql();
  const [current] = await sql`
    SELECT lt.result, lt.inconclusive_reason, lt.data_quality_flag FROM logical_tests lt
    WHERE lt.test_id = ${testId} AND EXISTS (
      SELECT 1 FROM test_actions WHERE test_id = lt.test_id AND undone_at IS NULL
    )
  `;
  if (current?.result !== "inconclusive" || current.data_quality_flag === "conflicting_finish_evidence" ||
      (current.inconclusive_reason && current.inconclusive_reason !== "insufficient_views" &&
        current.inconclusive_reason !== event.inconclusiveReason)) {
    throw new Error("The reviewed result is missing or conflicts with the supplied report.");
  }
  const saved = await insertFinishEvent({
    event: { ...event, channel: run.channel, reportProvenance: "reviewer_supplied_transcription" },
    testRunId: run.testRunId, knownTestId: testId,
    matchedConfidence: "reviewed_report_transcription", processingStatus: "matched", actorName
  });
  if (saved?.test_id !== testId) throw new Error("The report is already linked to a different test.");
  await refreshLogicalResultsFromEvidence({ sql, testIds: [testId] });
  return { testId, eventId: saved.event_id, inconclusiveReason: event.inconclusiveReason };
}

export async function recordConnectorEvents({
  events = [],
  actorName = "",
  connectorId = "",
  source = "studio_bell",
  youtubeApiKey = "",
  channelScope = [],
  testTypeScope = "all"
} = {}) {
  await ensureSchema();
  let matchRuns;
  const scope = normalizeConnectorEventScope({ channelScope, testTypeScope });
  const inputs = events.map(item => parseStudioNotification({...item,
    observedAt: item.observedAt || new Date().toISOString(), source: item.source || source }));
  const prior = inputs.length ? await getSql()`
    SELECT event_id, event_hash, processing_status, test_run_id FROM finish_events
    WHERE event_hash IN (SELECT jsonb_array_elements_text(${toJson(inputs.map(finishEventHash))}::jsonb))
  ` : [];
  const known = new Map(prior.map(row => [row.event_hash, row]));
  let replayEvidence;
  const results = [];
  const pendingWrites = [];
  let youtubeLookups = 0;
  for (let event of inputs) {
    const previous = known.get(finishEventHash(event));
    if (previous) {
      // The same report may have been stored by an extension that could not read the shares yet.
      if (event.reportShares) await getSql()`UPDATE finish_events
        SET payload = payload || ${toJson({ reportShares: event.reportShares })}::jsonb, updated_at = NOW()
        WHERE event_id = ${previous.event_id} AND payload->'reportShares' IS NULL`;
      results.push({ eventId: previous.event_id, testRunId: previous.test_run_id,
        processingStatus: previous.processing_status === "ignored" ? "ignored" : "duplicate" });
      continue;
    }
    if (!isStudioFinishEvidence(event)) {
      results.push({
        eventId: "",
        testRunId: "",
        videoId: event.videoId,
        processingStatus: "ignored",
        matchedConfidence: "filtered_noise",
        detectedOutcome: event.detectedOutcome
      });
      continue;
    }
    const eligibleRuns = matchRuns ??= await listConnectorMatchRuns({ matchingOnly: true });
    let match = matchFinishEventToRun(event, eligibleRuns);
    let youtubeResolution = {
      event,
      summary: { resolved: false, reason: match.run ? "matched_local_registry" : "not_attempted" }
    };
    if (event.reportDetail && !match.run) {
      // A report refines a known attempt. Never create a second test for an
      // already reviewed bell or guess which undated attempt it belongs to.
      match.ambiguous = true;
    }
    if (!match.ambiguous && needsYouTubeResolution(match) && youtubeApiKey && youtubeLookups < 25) {
      youtubeLookups += 1;
      const resolved = await resolveFinishEventVideo(event, { youtubeApiKey });
      if (resolved.summary?.resolved || !match.run) {
        youtubeResolution = resolved;
        event = resolved.event;
        match = matchFinishEventToRun(event, eligibleRuns);
      }
    }
    if (match.run && !isPromotableStudioFinishEvent(event)) {
      match = { run: null, matchedConfidence: "insufficient_identity", ambiguous: true };
    }
    event = alignFinishEventToMatchedRun(event, match);
    if (!connectorEventInScope({ event, run: match.run, scope })) {
      results.push({
        eventId: "",
        testRunId: match.run?.testRunId || "",
        videoId: event.videoId,
        processingStatus: "ignored",
        matchedConfidence: "out_of_selected_scope",
        detectedOutcome: event.detectedOutcome,
        youtubeResolved: Boolean(youtubeResolution.summary?.resolved)
      });
      continue;
    }
    if (!match.run && !match.ambiguous && isPromotableStudioFinishEvent({
      ...event,
      youtubeResolution: youtubeResolution.summary
    })) {
      if (event.channelId && event.notificationAge) {
        replayEvidence ??= await studioReplayEvidence(getSql());
        const existing = priorBellObservation(event, replayEvidence);
        if (existing) {
          results.push({eventId: existing.event_id, testRunId: existing.test_run_id, processingStatus: "duplicate"});
          continue;
        }
      }
      const appRun = await ensureAppManagedRun({ sql: getSql(), event, youtubeApiKey });
      if (appRun) {
        match = { run: appRun, matchedConfidence: "app_registry", score: 1 };
        matchRuns.push(appRun);
      }
    }
    event = alignFinishEventToMatchedRun(event, match);
    const matchedConfidence = resolvedMatchedConfidence(match.matchedConfidence, youtubeResolution);
    const resultIndex = results.length;
    pendingWrites.push({
      event: {
        ...event,
        connectorId,
        youtubeResolution: youtubeResolution.summary
      },
      testRunId: match.run?.testRunId || "",
      knownTestId: match.run?.testId,
      matchedConfidence,
      processingStatus: match.run ? "matched" : "unmatched",
      actorName,
      resultIndex
    });
    results.push({
      eventId: "",
      testRunId: match.run?.testRunId || "",
      videoId: event.videoId,
      processingStatus: match.run ? "matched" : "unmatched",
      matchedConfidence,
      detectedOutcome: event.detectedOutcome,
      youtubeResolved: Boolean(youtubeResolution.summary?.resolved)
    });
  }
  if (!pendingWrites.length) return results;
  const affected = new Set();
  await persistConnectorEventGroups(pendingWrites, async (entry) => {
    const row = await insertFinishEvent(entry);
    if (row?.test_id) affected.add(row.test_id);
    Object.assign(results[entry.resultIndex], {
      eventId: row?.event_id || "", testRunId: row?.test_run_id || "",
      processingStatus: row?.processing_status === "superseded" ? "duplicate" : row?.processing_status || "deferred"
    });
  });
  await supersedeDuplicateFinishEvents();
  await refreshLogicalResultsFromEvidence({sql: getSql(), testIds: [...affected]});
  await cleanupUnmatchedFinishEvents();
  return results;
}

function normalizeConnectorEventScope({ channelScope = [], testTypeScope = "all" } = {}) {
  const channels = Array.isArray(channelScope)
    ? channelScope
        .map((channel) => canonicalChannelName(channel))
        .filter(Boolean)
    : [];
  return {
    channels: Array.from(new Set(channels)),
    testType: ["title", "thumbnail"].includes(String(testTypeScope || "").toLowerCase())
      ? String(testTypeScope).toLowerCase()
      : "all"
  };
}

function connectorEventInScope({ event, run, scope }) {
  if (!scope?.channels?.length && scope?.testType === "all") return true;
  const type = run?.testType || event.explicitTestType;
  if (scope.testType !== "all" && type && type !== "unknown" && type !== scope.testType) return false;
  if (!scope.channels.length) return true;
  const eventChannel = canonicalChannelName(event.channel);
  const runChannel = canonicalChannelName(run?.channel || run?.youtubeChannelTitle || "");
  if (runChannel) return scope.channels.includes(runChannel);
  if (eventChannel) return scope.channels.includes(eventChannel);
  // YouTube sometimes omits the channel label from a valid bell notification.
  // Retain that signal for automatic rematching instead of silently losing it.
  return true;
}

export async function rematchUnmatchedFinishEvents({ limit = 200, youtubeApiKey = "", freshRunIds, scanId } = {}) {
  if (freshRunIds?.size === 0) return [];
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT event_id, test_id, video_id, channel_id, channel, source, raw_text, notification_url, notification_age, detected_outcome, payload, occurred_at, observed_at
    FROM finish_events
    WHERE processing_status = 'unmatched'
      AND raw_text <> ''
      AND NOT EXISTS (SELECT 1 FROM finish_case_actions a WHERE a.event_id = finish_events.event_id AND a.undone_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM review_resolutions rr WHERE rr.target_type='finish_event'
        AND rr.target_id=finish_events.event_id AND rr.undone_at IS NULL)
    ORDER BY observed_at DESC
    LIMIT ${limit}
  `;
  if (!rows.length) return [];
  const matchRuns = await listConnectorMatchRuns({ scanId, matchingOnly: true });
  const matched = [];
  const affectedTestIds = new Set();
  let youtubeLookups = 0;
  for (const row of rows) {
    const payload = fromJson(row.payload, {});
    let event = parseStudioNotification({
      ...payload,
      source: row.source,
      rawText: row.raw_text,
      url: row.notification_url,
      videoId: row.video_id,
      channelId: row.channel_id,
      channel: row.channel,
      notificationAge: notificationAgeLabel(row.notification_age || payload.notificationAge || ""),
      occurredAt: row.occurred_at || payload.occurredAt || "",
      detectedOutcome: row.detected_outcome,
      observedAt: row.observed_at
    });
    if (freshRunIds && (!isStudioFinishEvidence(event) || !isPromotableStudioFinishEvent(event))) continue;
    if (!isStudioFinishEvidence(event)) {
      await sql`
        UPDATE finish_events
        SET test_run_id = '', processing_status = 'ignored', matched_confidence = 'filtered_noise', updated_at = NOW()
        WHERE event_id = ${row.event_id}
      `;
      continue;
    }
    if (!isPromotableStudioFinishEvent(event) && !youtubeApiKey) continue;
    let match = matchFinishEventToRun(event, matchRuns);
    // Match against the entire registry first so a filter cannot resolve ambiguity.
    if (freshRunIds && !freshRunIds.has(match.run?.testRunId)) continue;
    let youtubeResolution = {
      event,
      summary: { resolved: false, reason: match.run ? "matched_local_registry" : "not_attempted" }
    };
    if (event.reportDetail && !match.run) match.ambiguous = true;
    if (!freshRunIds && !match.ambiguous && needsYouTubeResolution(match) && youtubeApiKey && youtubeLookups < 25) {
      youtubeLookups += 1;
      const resolved = await resolveFinishEventVideo(event, { youtubeApiKey });
      if (resolved.summary?.resolved || !match.run) {
        youtubeResolution = resolved;
        event = resolved.event;
        match = matchFinishEventToRun(event, matchRuns);
      }
    }
    event = alignFinishEventToMatchedRun(event, match);
    if (!match.run && !match.ambiguous && isPromotableStudioFinishEvent({
      ...event,
      youtubeResolution: youtubeResolution.summary
    })) {
      const appRun = await ensureAppManagedRun({ sql, event, youtubeApiKey });
      if (appRun) {
        match = { run: appRun, matchedConfidence: "app_registry", score: 1 };
        matchRuns.push(appRun);
      }
    }
    event = alignFinishEventToMatchedRun(event, match);
    if (!match.run || !isPromotableStudioFinishEvent({ ...event, youtubeResolution: youtubeResolution.summary })) continue;
    const matchedConfidence = `rematch_${resolvedMatchedConfidence(match.matchedConfidence, youtubeResolution)}`;
    const updated = await sql`
      UPDATE finish_events
      SET test_run_id = ${match.run.testRunId},
          test_id = ${match.run.testId || null},
          video_id = CASE WHEN video_id = '' THEN ${event.videoId || ""} ELSE video_id END,
          channel_id = CASE WHEN channel_id = '' THEN ${event.channelId || ""} ELSE channel_id END,
          matched_confidence = ${matchedConfidence},
          processing_status = 'matched',
          payload = ${toJson({ ...event, youtubeResolution: youtubeResolution.summary })}::jsonb,
          updated_at = NOW()
      WHERE event_id = ${row.event_id}
        AND processing_status = 'unmatched'
        AND NOT EXISTS (SELECT 1 FROM review_resolutions rr WHERE rr.target_type='finish_event'
          AND rr.target_id=finish_events.event_id AND rr.undone_at IS NULL)
      RETURNING event_id
    `;
    if (!updated.length) continue;
    if (row.test_id) affectedTestIds.add(row.test_id);
    if (match.run.testId) affectedTestIds.add(match.run.testId);
    matched.push({
      eventId: row.event_id,
      testRunId: match.run.testRunId,
      matchedConfidence
    });
  }
  await refreshLogicalResultsFromEvidence({ sql, testIds: [...affectedTestIds] });
  if (freshRunIds) return matched;
  await supersedeDuplicateFinishEvents();
  await cleanupUnmatchedFinishEvents();
  return matched;
}

export async function revalidateMatchedFinishEvents({ limit = 500, youtubeApiKey = "" } = {}) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT finish_events.event_id, finish_events.video_id, finish_events.channel_id,
      finish_events.channel, finish_events.source, finish_events.raw_text,
      finish_events.notification_url, finish_events.notification_age,
      finish_events.detected_outcome, finish_events.matched_confidence,
      finish_events.payload, finish_events.occurred_at, finish_events.observed_at,
      finish_events.test_run_id, finish_events.test_id,
      target.source_kind AS target_source_kind,
      COALESCE(finish_events.payload->'youtubeResolution'->>'title', '') AS resolved_youtube_title
    FROM finish_events
    LEFT JOIN test_runs target ON target.test_run_id = finish_events.test_run_id
    WHERE processing_status = 'matched'
      AND finish_events.source <> 'metadata'
      AND target.source_kind <> 'app_registry'
      AND finish_events.matched_confidence NOT ILIKE '%manual%'
      AND NOT EXISTS (SELECT 1 FROM finish_link_repairs r WHERE r.event_id=finish_events.event_id)
      AND NOT EXISTS (SELECT 1 FROM finish_case_actions a WHERE a.event_id=finish_events.event_id AND a.undone_at IS NULL)
      -- Removing a source is not new finish evidence. Releasing an old title-only
      -- match here would create an anonymous registry card in the next pass.
      AND NOT (target.status = 'source_removed'
        AND finish_events.video_id = '' AND finish_events.channel_id = ''
        AND COALESCE(finish_events.payload->>'evidenceVideoId','') = ''
        AND finish_events.observed_at <= COALESCE(target.drifted_at, target.updated_at))
      AND NOT EXISTS (
        SELECT 1 FROM test_actions a WHERE a.test_id = target.test_id AND a.undone_at IS NULL
      )
      AND (finish_events.observed_at >= NOW() - INTERVAL '45 days'
        OR target.video_id IS DISTINCT FROM finish_events.video_id
        OR target.test_id IS DISTINCT FROM finish_events.test_id
        OR finish_events.matched_confidence ILIKE '%fuzzy%')
    ORDER BY finish_events.observed_at DESC
    LIMIT ${limit}
  `;
  if (!rows.length) return [];
  const matchRuns = await listConnectorMatchRuns({ matchingOnly: true });
  const changed = [];
  const affectedTestIds = new Set();
  let youtubeLookups = 0;
  for (const row of rows) {
    const payload = fromJson(row.payload, {});
    let event = parseStudioNotification({
      ...payload,
      source: row.source,
      rawText: row.raw_text,
      url: row.notification_url,
      videoId: row.video_id,
      channelId: row.channel_id,
      channel: row.channel,
      notificationAge: notificationAgeLabel(row.notification_age || payload.notificationAge || ""),
      occurredAt: row.occurred_at || payload.occurredAt || "",
      detectedOutcome: row.detected_outcome,
      observedAt: row.observed_at
    });
    if (!isStudioFinishEvidence(event)) {
      if (row.test_id) affectedTestIds.add(row.test_id);
      await sql`
        UPDATE finish_events
        SET test_run_id = '', test_id = NULL, processing_status = 'ignored', matched_confidence = 'filtered_noise', updated_at = NOW()
        WHERE event_id = ${row.event_id}
      `;
      changed.push({ eventId: row.event_id, status: "ignored" });
      continue;
    }
    const match = matchFinishEventToRun(event, matchRuns);
    if (match.run?.testId && match.run.testId === row.test_id && match.run.videoId === row.video_id) continue;
    // An already attached observation isn't a fresh delivery just because
    // its row was marked done after the first match.
    if (match.matchedConfidence === "possible_retest" && match.candidateTestRunIds.includes(row.test_run_id)) continue;
    if (row.test_id) affectedTestIds.add(row.test_id);
    const youtubeResolution = {summary: payload.youtubeResolution || {}};
    // Retain an ambiguous notification in the Studio inbox. Network resolution
    // belongs to the unmatched pass, not the validation of every existing link.
    if (!match.run) {
      await sql`
        UPDATE finish_events
        SET test_run_id = '', test_id = NULL,
            video_id = ${event.videoId || ""},
            processing_status = 'unmatched',
            matched_confidence = ${match.matchedConfidence || "revalidation_unmatched"},
            payload = ${toJson({ ...event, youtubeResolution: youtubeResolution.summary })}::jsonb,
            updated_at = NOW()
        WHERE event_id = ${row.event_id}
      `;
      changed.push({ eventId: row.event_id, status: "unmatched" });
      continue;
    }
    const matchedConfidence = `revalidated_${resolvedMatchedConfidence(match.matchedConfidence, youtubeResolution)}`;
    await sql`
      UPDATE finish_events
      SET test_run_id = ${match.run.testRunId},
          test_id = ${match.run.testId || null},
          video_id = ${event.videoId || match.run.videoId || ""},
          matched_confidence = ${matchedConfidence},
          processing_status = 'matched',
          payload = ${toJson({ ...event, youtubeResolution: youtubeResolution.summary })}::jsonb,
          updated_at = NOW()
      WHERE event_id = ${row.event_id}
    `;
    if (row.test_id) affectedTestIds.add(row.test_id);
    if (match.run.testId) affectedTestIds.add(match.run.testId);
    if (row.test_run_id !== match.run.testRunId || row.matched_confidence !== matchedConfidence) {
      changed.push({ eventId: row.event_id, status: "matched", testRunId: match.run.testRunId });
    }
  }
  await refreshLogicalResultsFromEvidence({ sql, testIds: [...affectedTestIds] });
  await supersedeDuplicateFinishEvents();
  await cleanupUnmatchedFinishEvents();
  return changed;
}

export async function refreshLogicalResultsForTests(testIds = []) {
  await ensureSchema();
  const sql = getSql();
  await refreshLogicalResultsFromEvidence({ sql, testIds });
}

async function refreshLogicalResultsFromEvidence({ sql, testIds = [] }) {
  const ids = [...new Set(testIds.filter(Boolean))];
  if (!ids.length) return;
  // Reproject all affected tests at the same snapshot. Never break a tie by ingestion order.
  await sql`
    WITH ids AS (SELECT jsonb_array_elements_text(${toJson(ids)}::jsonb) AS test_id),
    active AS (
      SELECT tr.* FROM test_runs tr JOIN ids USING(test_id)
      WHERE tr.status <> 'source_removed'
    ), evidence AS (
      SELECT test_id, result, result_evidence, result_semantics_version, explicit_winner_variant,
        inconclusive_reason, inconclusive_reason_evidence, observed_at AS stamp, 2 AS priority,
        CASE WHEN source = 'studio_page_status' AND payload->>'reportDetail' = 'true' THEN 1 ELSE 0 END AS detail_rank
      FROM finish_events JOIN ids USING(test_id)
      WHERE processing_status = 'matched' AND source <> 'metadata'
        AND result_evidence = 'studio_explicit' AND result IN ('winner','performed_same','inconclusive')
      UNION ALL
      SELECT test_id, result, result_evidence, result_semantics_version, explicit_winner_variant,
        inconclusive_reason, inconclusive_reason_evidence, updated_at, 1, 0
      FROM active WHERE result_evidence = 'sheet_explicit' AND result IN ('winner','performed_same','inconclusive')
    ), strongest AS (
      SELECT *, MAX(priority) OVER (PARTITION BY test_id) AS best FROM evidence
    ), differences AS (
      SELECT test_id, COUNT(DISTINCT result)>1 OR COUNT(DISTINCT NULLIF(explicit_winner_variant,''))>1 AS disputed
      FROM strongest WHERE priority = best GROUP BY test_id
    ), choice AS (
      SELECT DISTINCT ON (test_id) * FROM strongest JOIN differences USING(test_id)
      WHERE NOT disputed AND priority = best
      ORDER BY test_id, detail_rank DESC, (explicit_winner_variant <> '') DESC, stamp DESC
    ), sources AS (
      SELECT DISTINCT ON (test_id) test_id, test_run_id
      FROM active ORDER BY test_id, (source_kind <> 'app_registry') DESC,
        (finish_date IS NOT NULL) DESC, (watch_time_share <> '{}'::jsonb) DESC, updated_at DESC, test_run_id
    ), terminal AS (
      SELECT test_id FROM active WHERE finish_date IS NOT NULL OR
        status IN ('sheet_marked_done','result_logged','winner_found','no_clear')
      UNION SELECT test_id FROM differences
    )
    UPDATE logical_tests lt SET
      primary_test_run_id = COALESCE(s.test_run_id, lt.primary_test_run_id),
      result = COALESCE(c.result,'unknown'), result_evidence = COALESCE(c.result_evidence,'unknown'),
      result_semantics_version = COALESCE(c.result_semantics_version,${RESULT_SEMANTICS_VERSION}),
      explicit_winner_variant = COALESCE(c.explicit_winner_variant,''),
      inconclusive_reason = COALESCE(c.inconclusive_reason,''),
      inconclusive_reason_evidence = COALESCE(c.inconclusive_reason_evidence,''),
      lifecycle_status = CASE WHEN t.test_id IS NOT NULL THEN 'finished' ELSE 'unknown' END,
      data_quality_flag = CASE WHEN d.disputed THEN 'conflicting_finish_evidence'
        WHEN t.test_id IS NOT NULL AND lt.data_quality_flag IN
          ('conflicting_finish_evidence','missing_finish_evidence','missing_start_and_finish_evidence') THEN ''
        WHEN lt.data_quality_flag='conflicting_finish_evidence' THEN 'missing_finish_evidence'
        ELSE lt.data_quality_flag END, updated_at = NOW()
    FROM ids LEFT JOIN choice c USING(test_id) LEFT JOIN differences d USING(test_id)
      LEFT JOIN terminal t USING(test_id) LEFT JOIN sources s USING(test_id)
    WHERE lt.test_id = ids.test_id
  `;
}

export async function reconcileAppManagedRunsWithSheets({ freshRunIds, scanId } = {}) {
  if (freshRunIds?.size === 0) return [];
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT tr.test_run_id, tr.test_id, tr.video_id, tr.test_type, fe.payload, fe.observed_at,
      fe.occurred_at, fe.notification_age, fe.raw_text, fe.channel_id, fe.channel, fe.source
    FROM test_runs tr JOIN finish_events fe USING(test_run_id)
    WHERE tr.source_kind = 'app_registry' AND tr.status <> 'source_removed'
      AND fe.processing_status = 'matched' AND fe.source <> 'metadata'
  `;
  if (!rows.length) return [];
  const sheets = await listConnectorMatchRuns({ scanId, matchingOnly: true });
  const proposals = new Map();
  for (const row of rows) {
    const event = parseStudioNotification({
      ...fromJson(row.payload, {}), videoId: row.video_id, rawText: row.raw_text,
      channel: row.channel, channelId: row.channel_id, source: row.source,
      observedAt: row.observed_at, occurredAt: row.occurred_at, notificationAge: row.notification_age
    });
    const { run } = matchFinishEventToRun(event, sheets);
    const prior = proposals.get(row.test_run_id);
    // Every event on a registry row must agree before moving a reviewer decision.
    proposals.set(row.test_run_id, run?.testId && (!prior || prior.run?.testId === run.testId)
      ? { run, original: row.test_id } : { run: null });
  }
  const reconciled = [];
  const affected = [];
  for (const [managedRunId, {run, original}] of proposals) {
    if (!run || (freshRunIds && !freshRunIds.has(run.testRunId))) continue;
    const moved = await reconcileManagedRunIntoTarget({ sql, managedRunId, targetRunId: run.testRunId });
    if (!moved) continue;
    affected.push(original, run.testId);
    reconciled.push({ managedRunId, sheetRunId: run.testRunId });
  }
  await refreshLogicalResultsFromEvidence({sql, testIds: affected});
  return reconciled;
}

export async function reconcileLegacyYearlessDateRuns({ apply = true, rehearse = false } = {}) {
  await ensureSchema();
  const sql = getSql();
  const candidateRows = await sql`
    SELECT
      legacy.test_run_id AS legacy_run_id,
      legacy.test_id AS legacy_test_id,
      target.test_run_id AS target_run_id,
      target.test_id AS target_test_id,
      legacy.video_id,
      legacy.test_type,
      legacy.option_fingerprint,
      legacy.start_date AS legacy_start_date,
      target.start_date AS target_start_date,
      target.status AS target_status,
      target.updated_at AS target_updated_at
    FROM test_runs legacy
    JOIN test_runs target
      ON target.test_run_id <> legacy.test_run_id
      AND target.video_id <> ''
      AND target.video_id = legacy.video_id
      AND target.test_type = legacy.test_type
      AND target.option_fingerprint <> ''
      AND target.option_fingerprint = legacy.option_fingerprint
      AND target.start_date >= DATE '2020-01-01'
      AND EXTRACT(MONTH FROM target.start_date) = EXTRACT(MONTH FROM legacy.start_date)
      AND EXTRACT(DAY FROM target.start_date) = EXTRACT(DAY FROM legacy.start_date)
    WHERE legacy.start_date < DATE '2005-01-01'
      AND legacy.status <> 'source_removed'
      AND legacy.test_id IS NOT NULL
      AND target.test_id IS NOT NULL
  `;
  const unresolvedActiveRows = await sql`
    SELECT COUNT(*) OVER ()::int AS total, legacy.sheet_name, legacy.row_number
    FROM test_runs legacy
    WHERE legacy.start_date < DATE '2005-01-01'
      AND legacy.status <> 'source_removed'
      AND NOT EXISTS (
        SELECT 1
        FROM test_runs target
        WHERE target.test_run_id <> legacy.test_run_id
          AND target.video_id <> ''
          AND target.video_id = legacy.video_id
          AND target.test_type = legacy.test_type
          AND target.option_fingerprint <> ''
          AND target.option_fingerprint = legacy.option_fingerprint
          AND target.start_date >= DATE '2020-01-01'
          AND EXTRACT(MONTH FROM target.start_date) = EXTRACT(MONTH FROM legacy.start_date)
          AND EXTRACT(DAY FROM target.start_date) = EXTRACT(DAY FROM legacy.start_date)
      )
    ORDER BY legacy.sheet_name, legacy.row_number
    LIMIT 5
  `;
  const planned = planLegacyYearlessDateReconciliation(candidateRows.map((row) => ({
    legacyRunId: row.legacy_run_id,
    legacyTestId: row.legacy_test_id,
    targetRunId: row.target_run_id,
    targetTestId: row.target_test_id,
    videoId: row.video_id,
    testType: row.test_type,
    optionFingerprint: row.option_fingerprint,
    legacyStartDate: formatDateOnly(row.legacy_start_date),
    targetStartDate: formatDateOnly(row.target_start_date),
    targetStatus: row.target_status,
    targetUpdatedAt: row.target_updated_at
  })));
  const plan = {
    ...planned,
    unresolvedActive: Number(unresolvedActiveRows[0]?.total || 0),
    dateExamples: unresolvedActiveRows.map(row => [row.sheet_name, row.row_number])
  };
  if (!apply || !plan.mappings.length) return plan;

  const mappings = JSON.stringify(plan.mappings.map((item) => ({
    legacy_run_id: item.legacyRunId,
    legacy_test_id: item.legacyTestId,
    target_run_id: item.targetRunId,
    target_test_id: item.targetTestId
  })));
  try {
    await sql.transaction((txn) => [
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE logical_tests target
      SET result = CASE
            WHEN target.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN target.result
            WHEN legacy.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN legacy.result
            ELSE target.result
          END,
          result_evidence = CASE
            WHEN target.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN target.result_evidence
            WHEN legacy.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN legacy.result_evidence
            ELSE target.result_evidence
          END,
          result_semantics_version = COALESCE(NULLIF(target.result_semantics_version, ''), legacy.result_semantics_version),
          explicit_winner_variant = COALESCE(NULLIF(target.explicit_winner_variant, ''), legacy.explicit_winner_variant),
          operational_decision = COALESCE(NULLIF(target.operational_decision, ''), legacy.operational_decision),
          inconclusive_reason = COALESCE(NULLIF(target.inconclusive_reason, ''), legacy.inconclusive_reason),
          inconclusive_reason_evidence = COALESCE(NULLIF(target.inconclusive_reason_evidence, ''), legacy.inconclusive_reason_evidence),
          updated_at = NOW()
      FROM mapping
      JOIN logical_tests legacy ON legacy.test_id = mapping.legacy_test_id
      WHERE target.test_id = mapping.target_test_id
    `,
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE finish_events event
      SET test_run_id = mapping.target_run_id,
          test_id = mapping.target_test_id,
          matched_confidence = CASE
            WHEN event.matched_confidence = '' THEN 'legacy_yearless_date_reconciled'
            ELSE event.matched_confidence
          END,
          updated_at = NOW()
      FROM mapping
      WHERE event.test_run_id = mapping.legacy_run_id
         OR event.test_id = mapping.legacy_test_id
    `,
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE test_actions action
      SET test_run_id = mapping.target_run_id,
          test_id = mapping.target_test_id,
          metadata = COALESCE(action.metadata, '{}'::jsonb) ||
            jsonb_build_object('reconciledFrom', mapping.legacy_run_id, 'reason', 'legacy_yearless_date')
      FROM mapping
      WHERE action.test_run_id = mapping.legacy_run_id
         OR action.test_id = mapping.legacy_test_id
    `,
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      INSERT INTO review_resolutions (
        resolution_id, target_type, target_id, action, actor_name, note, metadata, created_at
      )
      SELECT
        'rr_' || md5(resolution.resolution_id || mapping.target_run_id),
        'test_run', mapping.target_run_id, resolution.action, resolution.actor_name,
        resolution.note,
        COALESCE(resolution.metadata, '{}'::jsonb) ||
          jsonb_build_object('reconciledFrom', mapping.legacy_run_id, 'reason', 'legacy_yearless_date'),
        resolution.created_at
      FROM review_resolutions resolution
      JOIN mapping ON resolution.target_type = 'test_run'
        AND resolution.target_id = mapping.legacy_run_id
      WHERE resolution.undone_at IS NULL
      ON CONFLICT (target_type, target_id, action) DO NOTHING
    `,
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE test_identity_aliases alias
      SET test_id = mapping.target_test_id,
          last_seen_at = NOW()
      FROM mapping
      WHERE alias.test_id = mapping.legacy_test_id
    `,
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE test_source_links link
      SET test_id = mapping.target_test_id,
          linkage_method = 'legacy_yearless_date_reconciled',
          linkage_confidence = 'deterministic',
          updated_at = NOW()
      FROM mapping
      WHERE link.test_id = mapping.legacy_test_id
    `,
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE test_id_history history
      SET test_id = mapping.target_test_id,
          reason = history.reason || '; reconciled legacy yearless date identity'
      FROM mapping
      WHERE history.test_id = mapping.legacy_test_id
    `,
    txn`
      WITH mapping AS (
        SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE test_runs run
      SET test_id = mapping.target_test_id,
          status = 'source_removed',
          drift_reason = 'legacy_yearless_date_reconciled:' || mapping.target_run_id,
          updated_at = NOW()
      FROM mapping
      WHERE run.test_run_id = mapping.legacy_run_id
    `,
    txn`
      WITH mapping AS (
        SELECT DISTINCT legacy_test_id, target_test_id
        FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      UPDATE test_runs run
      SET test_id = mapping.target_test_id,
          updated_at = NOW()
      FROM mapping
      WHERE run.test_id = mapping.legacy_test_id
        AND mapping.legacy_test_id <> mapping.target_test_id
    `,
    txn`
      WITH mapping AS (
        SELECT DISTINCT legacy_test_id, target_test_id
        FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
          legacy_run_id text, legacy_test_id text, target_run_id text, target_test_id text
        )
      )
      DELETE FROM logical_tests legacy
      USING mapping
      WHERE legacy.test_id = mapping.legacy_test_id
        AND legacy.test_id <> mapping.target_test_id
        AND NOT EXISTS (SELECT 1 FROM test_runs run WHERE run.test_id = legacy.test_id)
        AND NOT EXISTS (SELECT 1 FROM test_actions action WHERE action.test_id = legacy.test_id)
        AND NOT EXISTS (SELECT 1 FROM finish_events event WHERE event.test_id = legacy.test_id)
    `,
    ...(rehearse
      ? [txn`SELECT CAST(${'legacy_date_rehearsal_rollback'} AS integer)`]
      : [])
    ]);
  } catch (error) {
    if (rehearse && error?.code === "22P02") {
      return { ...plan, rehearsed: true };
    }
    throw error;
  }
  return { ...plan, rehearsed: false };
}

export async function reconcileExactMaterialIdentitySplits({ apply = true, rehearse = false } = {}) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    WITH split_keys AS (
      SELECT video_id, test_type, start_date, option_fingerprint
      FROM test_runs
      WHERE test_id IS NOT NULL
        AND video_id <> ''
        AND start_date >= DATE '2020-01-01'
        AND option_fingerprint <> ''
      GROUP BY video_id, test_type, start_date, option_fingerprint
      HAVING COUNT(DISTINCT test_id) > 1
    )
    SELECT DISTINCT ON (
      tr.video_id, tr.test_type, tr.start_date, tr.option_fingerprint, tr.test_id
    )
      tr.test_id,
      tr.video_id,
      tr.test_type,
      tr.start_date,
      tr.option_fingerprint,
      tr.status,
      tr.updated_at,
      lt.result,
      lt.result_evidence,
      lt.explicit_winner_variant,
      COALESCE((
        SELECT jsonb_agg(DISTINCT action.action)
        FROM test_actions action
        WHERE action.undone_at IS NULL
          AND (
            action.test_id = tr.test_id
            OR action.test_run_id IN (
              SELECT sibling.test_run_id FROM test_runs sibling WHERE sibling.test_id = tr.test_id
            )
          )
      ), '[]'::jsonb) AS active_actions
    FROM test_runs tr
    JOIN split_keys split
      ON split.video_id = tr.video_id
      AND split.test_type = tr.test_type
      AND split.start_date = tr.start_date
      AND split.option_fingerprint = tr.option_fingerprint
    LEFT JOIN logical_tests lt ON lt.test_id = tr.test_id
    ORDER BY
      tr.video_id,
      tr.test_type,
      tr.start_date,
      tr.option_fingerprint,
      tr.test_id,
      CASE WHEN tr.status = 'source_removed' THEN 1 ELSE 0 END,
      tr.updated_at DESC
  `;
  const plan = planExactMaterialReconciliation(rows.map((row) => ({
    testId: row.test_id,
    videoId: row.video_id,
    testType: row.test_type,
    startDate: formatDateOnly(row.start_date),
    optionFingerprint: row.option_fingerprint,
    status: row.status,
    result: row.result || "unknown",
    resultEvidence: row.result_evidence || "unknown",
    explicitWinnerVariant: row.explicit_winner_variant || "",
    activeActions: fromJson(row.active_actions, []),
    updatedAt: row.updated_at
  })));
  if (!apply || !plan.mappings.length) return plan;

  const mappings = JSON.stringify(plan.mappings.map((item) => ({
    source_test_id: item.sourceTestId,
    target_test_id: item.targetTestId
  })));
  try {
    await sql.transaction((txn) => [
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        UPDATE logical_tests target
        SET result = CASE
              WHEN target.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN target.result
              WHEN source.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN source.result
              ELSE target.result
            END,
            result_evidence = CASE
              WHEN target.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN target.result_evidence
              WHEN source.result_evidence IN ('studio_explicit', 'sheet_explicit') THEN source.result_evidence
              ELSE target.result_evidence
            END,
            result_semantics_version = COALESCE(NULLIF(target.result_semantics_version, ''), source.result_semantics_version),
            explicit_winner_variant = COALESCE(NULLIF(target.explicit_winner_variant, ''), source.explicit_winner_variant),
            operational_decision = COALESCE(NULLIF(target.operational_decision, ''), source.operational_decision),
            inconclusive_reason = COALESCE(NULLIF(target.inconclusive_reason, ''), source.inconclusive_reason),
            inconclusive_reason_evidence = COALESCE(NULLIF(target.inconclusive_reason_evidence, ''), source.inconclusive_reason_evidence),
            updated_at = NOW()
        FROM mapping
        JOIN logical_tests source ON source.test_id = mapping.source_test_id
        WHERE target.test_id = mapping.target_test_id
      `,
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        UPDATE finish_events event
        SET test_id = mapping.target_test_id,
            updated_at = NOW()
        FROM mapping
        WHERE event.test_id = mapping.source_test_id
      `,
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        UPDATE test_actions action
        SET test_id = mapping.target_test_id,
            metadata = COALESCE(action.metadata, '{}'::jsonb) ||
              jsonb_build_object('reconciledTestIdFrom', mapping.source_test_id, 'reason', 'exact_material_identity')
        FROM mapping
        WHERE action.test_id = mapping.source_test_id
      `,
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        UPDATE test_identity_aliases alias
        SET test_id = mapping.target_test_id,
            last_seen_at = NOW()
        FROM mapping
        WHERE alias.test_id = mapping.source_test_id
      `,
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        UPDATE test_source_links link
        SET test_id = mapping.target_test_id,
            linkage_method = 'exact_material_reconciled',
            linkage_confidence = 'deterministic',
            updated_at = NOW()
        FROM mapping
        WHERE link.test_id = mapping.source_test_id
      `,
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        UPDATE test_id_history history
        SET test_id = mapping.target_test_id,
            reason = history.reason || '; reconciled exact material identity'
        FROM mapping
        WHERE history.test_id = mapping.source_test_id
      `,
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        UPDATE test_runs run
        SET test_id = mapping.target_test_id,
            updated_at = NOW()
        FROM mapping
        WHERE run.test_id = mapping.source_test_id
      `,
      txn`
        WITH mapping AS (
          SELECT * FROM jsonb_to_recordset(${mappings}::jsonb) AS item(
            source_test_id text, target_test_id text
          )
        )
        DELETE FROM logical_tests source
        USING mapping
        WHERE source.test_id = mapping.source_test_id
          AND NOT EXISTS (SELECT 1 FROM test_runs run WHERE run.test_id = source.test_id)
          AND NOT EXISTS (SELECT 1 FROM test_actions action WHERE action.test_id = source.test_id)
          AND NOT EXISTS (SELECT 1 FROM finish_events event WHERE event.test_id = source.test_id)
      `,
      ...(rehearse
        ? [txn`SELECT CAST(${'exact_material_rehearsal_rollback'} AS integer)`]
        : [])
    ]);
  } catch (error) {
    if (rehearse && error?.code === "22P02") return { ...plan, rehearsed: true };
    throw error;
  }
  return { ...plan, rehearsed: false };
}

export async function auditDataIntegrity() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT
      (
        SELECT COUNT(*)::int
        FROM test_runs run
        WHERE run.status <> 'source_removed'
          AND run.finish_date IS NOT NULL
          AND run.start_date IS NOT NULL
          AND run.finish_date < run.start_date
      ) AS finish_before_start,
      (
        SELECT COUNT(*)::int
        FROM test_runs run
        WHERE run.result NOT IN ('winner', 'performed_same', 'inconclusive', 'cancelled', 'running', 'unknown')
      ) AS invalid_run_results,
      (
        SELECT COUNT(*)::int
        FROM logical_tests test
        WHERE test.result NOT IN ('winner', 'performed_same', 'inconclusive', 'cancelled', 'running', 'unknown')
      ) AS invalid_logical_results,
      (
        SELECT COUNT(*)::int
        FROM test_actions action
        JOIN test_runs run ON run.test_run_id = action.test_run_id
        WHERE action.test_id IS NOT NULL
          AND run.test_id IS NOT NULL
          AND action.test_id <> run.test_id
      ) AS action_identity_mismatches,
      (
        SELECT COUNT(*)::int
        FROM finish_events event
        JOIN test_runs run ON run.test_run_id = event.test_run_id
        WHERE event.test_id IS NOT NULL
          AND run.test_id IS NOT NULL
          AND event.test_id <> run.test_id
      ) AS event_identity_mismatches,
      (
        SELECT COUNT(*)::int
        FROM (
          SELECT video_id, test_type, start_date, option_fingerprint
          FROM test_runs
          WHERE test_id IS NOT NULL
            AND video_id <> ''
            AND start_date >= DATE '2020-01-01'
            AND option_fingerprint <> ''
          GROUP BY video_id, test_type, start_date, option_fingerprint
          HAVING COUNT(DISTINCT test_id) > 1
        ) split
      ) AS exact_material_splits
      ,(
        WITH desired_raw AS (
          SELECT DISTINCT
            run.test_id,
            'video-date:' || run.video_id || ':' || run.test_type || ':' || TO_CHAR(run.start_date, 'YYYY-MM-DD') AS alias_value
          FROM test_runs run
          WHERE run.test_id IS NOT NULL
            AND run.status <> 'source_removed'
            AND run.video_id <> ''
            AND run.test_type <> ''
            AND run.start_date IS NOT NULL
        ), desired AS (
          SELECT alias_value, MIN(test_id) AS test_id, COUNT(DISTINCT test_id)::int AS owners
          FROM desired_raw
          GROUP BY alias_value
        )
        SELECT COUNT(*)::int
        FROM test_identity_aliases alias
        LEFT JOIN desired ON desired.alias_value = alias.alias_value
        WHERE alias.active
          AND alias.alias_type = 'video-date'
          AND (
            desired.alias_value IS NULL
            OR desired.owners <> 1
            OR desired.test_id <> alias.test_id
          )
          AND EXISTS (
            SELECT 1 FROM test_runs active_run
            WHERE active_run.test_id = alias.test_id
              AND active_run.status <> 'source_removed'
          )
      ) AS date_alias_issues
  `;
  const row = rows[0] || {};
  return {
    finishBeforeStart: Number(row.finish_before_start || 0),
    invalidRunResults: Number(row.invalid_run_results || 0),
    invalidLogicalResults: Number(row.invalid_logical_results || 0),
    actionIdentityMismatches: Number(row.action_identity_mismatches || 0),
    eventIdentityMismatches: Number(row.event_identity_mismatches || 0),
    exactMaterialSplits: Number(row.exact_material_splits || 0),
    dateAliasIssues: Number(row.date_alias_issues || 0)
  };
}

export async function repairLinkedRecordIdentities() {
  await ensureSchema();
  const sql = getSql();
  const repairedEvents = await sql`
    WITH repaired AS (
      UPDATE finish_events event
      SET test_id = run.test_id,
          updated_at = NOW()
      FROM test_runs run
      WHERE run.test_run_id = event.test_run_id
        AND run.test_id IS NOT NULL
        AND event.test_id IS DISTINCT FROM run.test_id
      RETURNING event.event_id
    )
    SELECT COUNT(*)::int AS count FROM repaired
  `;
  const repairedActions = await sql`
    WITH repaired AS (
      UPDATE test_actions action
      SET test_id = run.test_id
      FROM test_runs run
      WHERE run.test_run_id = action.test_run_id
        AND run.test_id IS NOT NULL
        AND action.test_id IS DISTINCT FROM run.test_id
      RETURNING action.action_id
    )
    SELECT COUNT(*)::int AS count FROM repaired
  `;
  return {
    events: Number(repairedEvents[0]?.count || 0),
    actions: Number(repairedActions[0]?.count || 0)
  };
}

export async function repairDateIdentityAliases({ apply = true, rehearse = false } = {}) {
  await ensureSchema();
  const sql = getSql();
  const summaryRows = await sql`
    WITH desired_raw AS (
      SELECT DISTINCT
        run.test_id,
        'video-date:' || run.video_id || ':' || run.test_type || ':' || TO_CHAR(run.start_date, 'YYYY-MM-DD') AS alias_value
      FROM test_runs run
      WHERE run.test_id IS NOT NULL
        AND run.status <> 'source_removed'
        AND run.video_id <> ''
        AND run.test_type <> ''
        AND run.start_date IS NOT NULL
    ), desired AS (
      SELECT alias_value, MIN(test_id) AS test_id, COUNT(DISTINCT test_id)::int AS owners
      FROM desired_raw
      GROUP BY alias_value
    )
    SELECT
      COUNT(*) FILTER (WHERE desired.owners = 1 AND alias.alias_id IS NULL)::int AS missing,
      COUNT(*) FILTER (WHERE desired.owners = 1 AND alias.alias_id IS NOT NULL AND alias.test_id <> desired.test_id)::int AS wrong_owner,
      COUNT(*) FILTER (WHERE desired.owners > 1)::int AS ambiguous,
      (
        SELECT COUNT(*)::int
        FROM test_identity_aliases existing
        WHERE existing.active
          AND existing.alias_type = 'video-date'
          AND EXISTS (
            SELECT 1 FROM test_runs active_run
            WHERE active_run.test_id = existing.test_id
              AND active_run.status <> 'source_removed'
          )
          AND NOT EXISTS (
            SELECT 1 FROM desired_raw wanted
            WHERE wanted.test_id = existing.test_id
              AND wanted.alias_value = existing.alias_value
          )
      ) AS stale
    FROM desired
    LEFT JOIN test_identity_aliases alias ON alias.alias_value = desired.alias_value
  `;
  const summary = {
    missing: Number(summaryRows[0]?.missing || 0),
    wrongOwner: Number(summaryRows[0]?.wrong_owner || 0),
    ambiguous: Number(summaryRows[0]?.ambiguous || 0),
    stale: Number(summaryRows[0]?.stale || 0)
  };
  if (!apply || !Object.values(summary).some(Boolean)) return summary;

  try {
    await sql.transaction((txn) => [
      txn`
        WITH desired_raw AS (
          SELECT DISTINCT
            run.test_id,
            'video-date:' || run.video_id || ':' || run.test_type || ':' || TO_CHAR(run.start_date, 'YYYY-MM-DD') AS alias_value
          FROM test_runs run
          WHERE run.test_id IS NOT NULL
            AND run.status <> 'source_removed'
            AND run.video_id <> ''
            AND run.test_type <> ''
            AND run.start_date IS NOT NULL
        )
        UPDATE test_identity_aliases alias
        SET active = FALSE,
            last_seen_at = NOW()
        WHERE alias.alias_type = 'video-date'
          AND alias.active
          AND EXISTS (
            SELECT 1 FROM test_runs active_run
            WHERE active_run.test_id = alias.test_id
              AND active_run.status <> 'source_removed'
          )
          AND NOT EXISTS (
            SELECT 1 FROM desired_raw desired
            WHERE desired.test_id = alias.test_id
              AND desired.alias_value = alias.alias_value
          )
      `,
      txn`
        WITH desired_raw AS (
          SELECT DISTINCT
            run.test_id,
            'video-date:' || run.video_id || ':' || run.test_type || ':' || TO_CHAR(run.start_date, 'YYYY-MM-DD') AS alias_value
          FROM test_runs run
          WHERE run.test_id IS NOT NULL
            AND run.status <> 'source_removed'
            AND run.video_id <> ''
            AND run.test_type <> ''
            AND run.start_date IS NOT NULL
        ), desired AS (
          SELECT alias_value, MIN(test_id) AS test_id, COUNT(DISTINCT test_id)::int AS owners
          FROM desired_raw
          GROUP BY alias_value
        )
        UPDATE test_identity_aliases alias
        SET test_id = desired.test_id,
            active = TRUE,
            last_seen_at = NOW()
        FROM desired
        WHERE desired.owners = 1
          AND alias.alias_value = desired.alias_value
      `,
      txn`
        WITH desired_raw AS (
          SELECT DISTINCT
            run.test_id,
            'video-date:' || run.video_id || ':' || run.test_type || ':' || TO_CHAR(run.start_date, 'YYYY-MM-DD') AS alias_value
          FROM test_runs run
          WHERE run.test_id IS NOT NULL
            AND run.status <> 'source_removed'
            AND run.video_id <> ''
            AND run.test_type <> ''
            AND run.start_date IS NOT NULL
        ), desired AS (
          SELECT alias_value, MIN(test_id) AS test_id, COUNT(DISTINCT test_id)::int AS owners
          FROM desired_raw
          GROUP BY alias_value
        )
        INSERT INTO test_identity_aliases (
          alias_id, test_id, alias_type, alias_value, first_seen_at, last_seen_at, active
        )
        SELECT
          'alias_' || md5(desired.alias_value),
          desired.test_id,
          'video-date',
          desired.alias_value,
          NOW(),
          NOW(),
          TRUE
        FROM desired
        WHERE desired.owners = 1
        ON CONFLICT (alias_value) DO NOTHING
      `,
      txn`
        WITH desired_raw AS (
          SELECT DISTINCT
            run.test_id,
            'video-date:' || run.video_id || ':' || run.test_type || ':' || TO_CHAR(run.start_date, 'YYYY-MM-DD') AS alias_value
          FROM test_runs run
          WHERE run.test_id IS NOT NULL
            AND run.status <> 'source_removed'
            AND run.video_id <> ''
            AND run.test_type <> ''
            AND run.start_date IS NOT NULL
        ), ambiguous AS (
          SELECT alias_value
          FROM desired_raw
          GROUP BY alias_value
          HAVING COUNT(DISTINCT test_id) > 1
        )
        UPDATE test_identity_aliases alias
        SET active = FALSE,
            last_seen_at = NOW()
        FROM ambiguous
        WHERE alias.alias_value = ambiguous.alias_value
      `,
      ...(rehearse
        ? [txn`SELECT CAST(${'date_alias_rehearsal_rollback'} AS integer)`]
        : [])
    ]);
  } catch (error) {
    if (rehearse && error?.code === "22P02") return { ...summary, rehearsed: true };
    throw error;
  }
  return { ...summary, rehearsed: false };
}

async function reconcileManagedRunIntoTarget({
  sql,
  managedRunId,
  targetRunId,
  confidence = "app_registry_to_sheet",
  driftReason = "reconciled_to_sheet",
  replay = null
}) {
  if (!managedRunId || !targetRunId || managedRunId === targetRunId) return false;
  // Use the same lock order as review writes. If both sides have a decision,
  // retain both audit trails for review instead of selecting a winner by date.
  const results = await sql.transaction(txn => [
    txn`SELECT test_id FROM logical_tests WHERE test_id IN (
        SELECT test_id FROM test_runs WHERE test_run_id IN (${managedRunId}, ${targetRunId})
      ) ORDER BY test_id FOR UPDATE`,
    txn`SELECT test_run_id FROM test_runs WHERE test_run_id IN (${managedRunId}, ${targetRunId})
        ORDER BY test_run_id FOR UPDATE`,
    txn`WITH pair AS (
      SELECT src.test_run_id AS original, dst.test_run_id AS destination, dst.test_id
      FROM test_runs src JOIN test_runs dst ON dst.test_run_id = ${targetRunId}
      WHERE src.test_run_id = ${managedRunId} AND src.source_kind = 'app_registry'
        AND src.status <> 'source_removed' AND dst.status <> 'source_removed'
        AND dst.test_id IS NOT NULL AND src.test_id IS DISTINCT FROM dst.test_id
        AND (NOT ${Boolean(replay)}::boolean OR (
          src.test_id = ${replay?.source.test_id || ""} AND dst.test_id = ${replay?.target.test_id || ""}
          AND NOT EXISTS (SELECT 1 FROM test_actions WHERE test_id=src.test_id AND undone_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM review_resolutions WHERE target_type='test_run'
            AND target_id=src.test_run_id AND undone_at IS NULL)
          AND EXISTS (SELECT 1 FROM finish_events WHERE test_run_id=src.test_run_id
            AND event_id=${replay?.source.event_id || ""} AND processing_status='matched')
          AND EXISTS (SELECT 1 FROM finish_events WHERE test_run_id=dst.test_run_id
            AND event_id=${replay?.target.event_id || ""} AND processing_status='matched')
          AND NOT EXISTS (SELECT 1 FROM finish_events WHERE test_run_id IN (src.test_run_id,dst.test_run_id)
            AND processing_status='matched' AND source <> 'metadata'
            AND event_id NOT IN (${replay?.source.event_id || ""},${replay?.target.event_id || ""}))
        ))
        AND NOT (
          (EXISTS (SELECT 1 FROM test_actions WHERE test_id = src.test_id AND undone_at IS NULL)
            OR EXISTS (SELECT 1 FROM review_resolutions WHERE target_type = 'test_run' AND target_id = src.test_run_id AND undone_at IS NULL))
          AND (EXISTS (SELECT 1 FROM test_actions WHERE test_id = dst.test_id AND undone_at IS NULL)
            OR EXISTS (SELECT 1 FROM review_resolutions WHERE target_type = 'test_run' AND target_id = dst.test_run_id AND undone_at IS NULL))
        )
        AND NOT EXISTS (
          SELECT 1 FROM review_resolutions a JOIN review_resolutions b USING(target_type, action)
          WHERE a.target_type='test_run' AND a.target_id=src.test_run_id AND b.target_id=dst.test_run_id AND a.undone_at IS NULL
        )
    ), moved_events AS (
      UPDATE finish_events fe SET test_run_id = p.destination, test_id = p.test_id,
        processing_status = CASE WHEN ${Boolean(replay)}::boolean AND fe.processing_status='matched'
          THEN 'superseded' ELSE fe.processing_status END,
        matched_confidence = ${confidence}, updated_at = NOW()
      FROM pair p WHERE fe.test_run_id = p.original
    ), moved_actions AS (
      UPDATE test_actions a SET test_run_id = p.destination, test_id = p.test_id,
        metadata = COALESCE(a.metadata, '{}'::jsonb) || jsonb_build_object('reconciledFrom', p.original)
      FROM pair p WHERE a.test_run_id = p.original
    ), moved_resolutions AS (
      UPDATE review_resolutions r SET target_id = p.destination,
        metadata = COALESCE(r.metadata, '{}'::jsonb) || jsonb_build_object('reconciledFrom', p.original)
      FROM pair p WHERE r.target_type = 'test_run' AND r.target_id = p.original AND r.undone_at IS NULL
    )
    UPDATE test_runs tr SET status = 'source_removed', drift_reason = ${driftReason}, updated_at = NOW()
    FROM pair p WHERE tr.test_run_id = p.original RETURNING tr.test_id`,
    txn`UPDATE logical_tests lt SET operational_decision = COALESCE((
      SELECT a.action FROM test_actions a WHERE a.test_id = lt.test_id AND a.undone_at IS NULL
      ORDER BY a.created_at DESC, a.action_id DESC LIMIT 1
    ), '') WHERE lt.test_id IN (
      SELECT test_id FROM test_runs WHERE test_run_id IN (${managedRunId}, ${targetRunId})
    )`
  ]);
  return Boolean(results[2]?.length);
}

async function studioReplayEvidence(sql) {
  return sql`
    SELECT fe.event_id, fe.channel_id, fe.raw_text, fe.source, fe.video_id AS event_video_id,
      fe.observed_at, fe.notification_age, fe.occurred_at, fe.test_run_id, fe.test_id,
      fe.payload->>'notificationId' AS notification_id,
      fe.payload->>'explicitTestType' AS explicit_type,
      fe.payload->>'occurrencePrecision' AS precision_hint,
      fe.matched_confidence ILIKE '%manual%' AS manual,
      tr.source_kind, tr.test_type, tr.video_id, tr.youtube_channel_id, tr.channel,
      (SELECT COUNT(*) FROM finish_events e WHERE e.test_run_id=tr.test_run_id
        AND e.processing_status='matched' AND e.source <> 'metadata') AS event_count,
      (EXISTS (SELECT 1 FROM test_actions a WHERE a.test_id=tr.test_id AND a.undone_at IS NULL)
        OR EXISTS (SELECT 1 FROM review_resolutions r WHERE r.target_type='test_run'
          AND r.target_id=tr.test_run_id AND r.undone_at IS NULL)) AS has_decision
    FROM finish_events fe JOIN test_runs tr ON tr.test_run_id=fe.test_run_id AND tr.test_id=fe.test_id
    WHERE fe.processing_status='matched' AND tr.status <> 'source_removed'
      AND fe.observed_at >= NOW() - INTERVAL '90 days'
      AND fe.source IN ('studio_accessibility_label','studio_bell','notification_row')
      AND fe.channel_id <> ''
  `;
}

export async function consolidateDuplicateAppManagedRuns(filters = {}) {
  await ensureSchema();
  const sql = getSql();
  const plans = planStudioReplays(await studioReplayEvidence(sql));
  const moved = [];
  const affected = new Set();
  for (const {source, target} of plans) {
    // Older extensions assumed "title" when Studio gave no type. Reconcile
    // exact repeats of untyped events on either check, never an opposite type.
    const type = source.explicit_type || target.explicit_type;
    if (type && filters.testType && type !== filters.testType) continue;
    if (!matchesScanFilters({channel:source.channel, youtubeChannelId:source.channel_id},
      { ...filters, testType:"" })) continue;
    const reconciled = await reconcileManagedRunIntoTarget({
      sql, managedRunId: source.test_run_id, targetRunId: target.test_run_id,
      confidence: "studio_replay", driftReason: "duplicate_app_registry:" + target.test_run_id,
      replay: { source, target }
    });
    if (!reconciled) continue;
    moved.push({canonicalId: target.test_run_id, duplicateIds: [source.test_run_id]});
    affected.add(source.test_id);
    affected.add(target.test_id);
  }
  await refreshLogicalResultsFromEvidence({sql, testIds: [...affected]});
  return moved;
}

export async function quarantineWeakAppManagedRuns() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT
      tr.test_run_id,
      tr.test_id,
      tr.video_title,
      tr.current_youtube_title,
      tr.options,
      EXISTS (
        SELECT 1
        FROM test_actions ta
        WHERE (ta.test_run_id = tr.test_run_id OR ta.test_id = tr.test_id)
          AND ta.undone_at IS NULL
      ) AS has_action,
      COALESCE((
        SELECT json_agg(row_to_json(fe) ORDER BY fe.observed_at DESC)
        FROM finish_events fe
        WHERE fe.test_run_id = tr.test_run_id
          AND fe.processing_status = 'matched'
          AND fe.source <> 'metadata'
      ), '[]'::json) AS finish_events
    FROM test_runs tr
    WHERE tr.source_kind = 'app_registry'
      AND tr.status <> 'source_removed'
  `;

  const weakEventIds = [];
  const retiredRunIds = [];
  const affectedTestIds = new Set();
  for (const row of rows) {
    const events = fromJson(row.finish_events, []);
    const validEvents = events.filter((event) => {
      const payload = fromJson(event.payload, {});
      const candidate = {
        ...payload,
        rawText: event.raw_text,
        videoId: event.video_id,
        channelId: event.channel_id,
        channel: event.channel,
        payload
      };
      const parsed = parseStudioNotification(candidate);
      return isPromotableStudioFinishEvent(candidate) &&
        (!parsed.videoTitle || eventTitleMatchesRun(normalizeMatchText(parsed.videoTitle), runRowTitleShape(row)));
    });
    for (const event of events) {
      if (!validEvents.some((candidate) => candidate.event_id === event.event_id)) {
        weakEventIds.push(event.event_id);
        if (row.test_id) affectedTestIds.add(row.test_id);
      }
    }
    if (!validEvents.length && !row.has_action) retiredRunIds.push(row.test_run_id);
  }

  if (weakEventIds.length) {
    await sql.query(
      `
        UPDATE finish_events
        SET test_run_id = '',
            processing_status = 'ignored',
            matched_confidence = 'filtered_incomplete_signal',
            updated_at = NOW()
        WHERE event_id = ANY($1::text[])
      `,
      [weakEventIds]
    );
  }
  if (retiredRunIds.length) {
    await sql.query(
      `
        UPDATE test_runs
        SET status = 'source_removed',
            drift_reason = 'incomplete_studio_signal',
            updated_at = NOW()
        WHERE test_run_id = ANY($1::text[])
      `,
      [retiredRunIds]
    );
  }
  await refreshLogicalResultsFromEvidence({ sql, testIds: [...affectedTestIds] });
  return {
    ignoredEvents: weakEventIds.length,
    retiredRuns: retiredRunIds.length
  };
}

function needsYouTubeResolution(match) {
  return !match?.run || String(match.matchedConfidence || "").includes("fuzzy");
}

async function supersedeDuplicateFinishEvents() {
  const sql = getSql();
  await sql`
    WITH ranked AS (
      SELECT fe.event_id,
        ROW_NUMBER() OVER (
          PARTITION BY
            CASE
              WHEN fe.test_id IS NOT NULL THEN fe.test_id
              ELSE COALESCE(
                NULLIF(fe.video_id, ''),
                NULLIF(LOWER(fe.payload->>'videoTitle'), ''),
                LOWER(REGEXP_REPLACE(fe.raw_text, '\s+', ' ', 'g'))
              )
            END,
            CASE
              WHEN fe.test_id IS NULL THEN COALESCE(NULLIF(fe.channel_id, ''), LOWER(fe.channel))
              ELSE ''
            END,
            fe.explicit_winner_variant,
            CASE WHEN fe.result <> 'unknown' THEN fe.result ELSE fe.detected_outcome END,
            CASE WHEN fe.test_id IS NULL THEN DATE_TRUNC('day', COALESCE(fe.occurred_at, fe.observed_at)) END,
            CASE WHEN fe.test_id IS NULL THEN LOWER(REGEXP_REPLACE(fe.raw_text, '\s+', ' ', 'g')) ELSE '' END
          ORDER BY
            CASE WHEN fe.source = 'studio_page_status' AND fe.payload->>'reportDetail' = 'true' THEN 0 ELSE 1 END,
            CASE
              WHEN fe.raw_text ~* '(we updated your video to use the winner|results? with very similar performance|not enough (views|impressions)( to (determine|declare) a winner)?|(the )?test completed with no winner)[.!]?$'
                THEN 0
              WHEN fe.raw_text ~* 'we updated your video|results? with very similar performance|not enough (views|impressions)|completed with no winner'
                THEN 1
              ELSE 2
            END,
            CASE WHEN fe.notification_age <> '' THEN 0 ELSE 1 END,
            LENGTH(fe.raw_text) DESC,
            fe.observed_at DESC
        ) AS duplicate_rank
      FROM finish_events fe
      JOIN test_runs target ON target.test_run_id = fe.test_run_id
      WHERE fe.processing_status = 'matched'
        AND fe.source <> 'metadata'
        AND fe.test_id IS NOT NULL
        AND target.status <> 'source_removed'
    )
    UPDATE finish_events fe
    SET processing_status = CASE
          WHEN ranked.duplicate_rank = 1 THEN 'matched'
          ELSE 'superseded'
        END,
        updated_at = NOW()
    FROM ranked
    WHERE fe.event_id = ranked.event_id
      AND fe.processing_status IS DISTINCT FROM CASE
        WHEN ranked.duplicate_rank = 1 THEN 'matched'
        ELSE 'superseded'
      END
  `;
  await sql`
    UPDATE finish_events generic
    SET processing_status = 'superseded',
        matched_confidence = CASE
          WHEN matched_confidence = '' THEN 'superseded_by_explicit_result'
          ELSE matched_confidence
        END,
        updated_at = NOW()
    WHERE generic.processing_status = 'matched'
      AND generic.source <> 'metadata'
      AND generic.detected_outcome = 'finished_unknown'
      AND (generic.result_evidence <> 'studio_explicit' OR generic.result = 'unknown')
      AND EXISTS (
        SELECT 1
        FROM finish_events explicit
        WHERE explicit.test_run_id = generic.test_run_id
          AND explicit.event_id <> generic.event_id
          AND explicit.processing_status = 'matched'
          AND explicit.source <> 'metadata'
          AND explicit.result_evidence = 'studio_explicit'
          AND explicit.result IN ('winner', 'performed_same', 'inconclusive')
      )
  `;
}

async function cleanupUnmatchedFinishEvents() {
  const sql = getSql();
  const rows = await sql`
    SELECT event_id, video_id, channel_id, channel, source, raw_text, notification_url,
      notification_age, detected_outcome, actor_name, payload, occurred_at, observed_at, created_at
    FROM finish_events
    WHERE processing_status = 'unmatched'
    ORDER BY observed_at DESC
    LIMIT 1000
  `;
  const events = rows.map((row) => {
    const payload = fromJson(row.payload, {});
    return {
      eventId: row.event_id,
      videoId: row.video_id,
      channelId: row.channel_id,
      channel: row.channel,
      source: row.source,
      rawText: row.raw_text,
      notificationUrl: row.notification_url,
      notificationAge: notificationAgeLabel(row.notification_age || payload.notificationAge || ""),
      detectedOutcome: row.detected_outcome,
      videoTitle: payload.videoTitle || "",
      explicitTestType: payload.explicitTestType || "",
      notificationId: payload.notificationId,
      verifiedStatusElement: payload.verifiedStatusElement === true,
      occurredAt: row.occurred_at || payload.occurredAt || "",
      observedAt: row.observed_at,
      createdAt: row.created_at
    };
  });
  const consolidated = consolidateUnmatchedFinishEvents(events);
  if (consolidated.duplicateIds.length) {
    await sql.query(
      "UPDATE finish_events SET processing_status = 'superseded', matched_confidence = 'duplicate_unmatched', updated_at = NOW() WHERE event_id = ANY($1::text[])",
      [consolidated.duplicateIds]
    );
  }
  if (consolidated.rejectedIds.length) {
    await sql.query(
      "UPDATE finish_events SET processing_status = 'ignored', matched_confidence = 'filtered_noise', updated_at = NOW() WHERE event_id = ANY($1::text[])",
      [consolidated.rejectedIds]
    );
  }
  return {
    kept: consolidated.events.length,
    superseded: consolidated.duplicateIds.length,
    ignored: consolidated.rejectedIds.length
  };
}

export async function recordConnectorHeartbeat({ connectorId, actorName, channels, version, status, payload }) {
  await ensureSchema();
  const sql = getSql();
  const id = connectorId || crypto.randomUUID();
  const scan = payload?.lastStudioScan;
  const stamp = scan?.scanId || scan?.checkedAt;
  const recorded = await sql`
    WITH receipt AS (
      INSERT INTO connector_scan_receipts (connector_id, scan_key, receipts)
      SELECT ${id}, ${stamp || ""}::text, ${toJson(scan?.receipts || [])}::jsonb
      WHERE ${Boolean(stamp)}
      ON CONFLICT DO NOTHING RETURNING scan_key
    )
    INSERT INTO connector_heartbeats (
      connector_id,
      actor_name,
      channels,
      version,
      status,
      payload,
      last_seen_at
    )
    VALUES (
      ${id},
      ${actorName || ""},
      ${toJson(channels || [])}::jsonb,
      ${version || ""},
      ${status || "online"},
      ${toJson(payload || {})}::jsonb,
      NOW()
    )
    ON CONFLICT (connector_id)
    DO UPDATE SET
      actor_name = EXCLUDED.actor_name,
      channels = EXCLUDED.channels,
      version = EXCLUDED.version,
      status = EXCLUDED.status,
      payload = jsonb_set(EXCLUDED.payload, '{channelReceipts}',
        COALESCE(connector_heartbeats.payload->'channelReceipts','{}'::jsonb) ||
        COALESCE((SELECT jsonb_object_agg(r.key, r.value)
          FROM jsonb_each(EXCLUDED.payload->'channelReceipts') r
          WHERE r.value->>'checkedAt' >= COALESCE(connector_heartbeats.payload->'channelReceipts'->r.key->>'checkedAt','')), '{}'::jsonb)),
      last_seen_at = NOW()
    RETURNING EXISTS (SELECT 1 FROM receipt) AS first_observation
  `;
  return {status: await getConnectorStatus(), firstObservation: Boolean(recorded[0]?.first_observation)};
}

export async function getConnectorStatus({ includeHistory = false } = {}) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT h.connector_id, h.actor_name, h.channels, h.version, h.status, h.payload, h.last_seen_at,
      CASE WHEN ${includeHistory}::boolean THEN (
        SELECT jsonb_agg(r.receipts ORDER BY r.created_at DESC)
        FROM connector_scan_receipts r
        WHERE r.connector_id=h.connector_id AND r.created_at > NOW() - INTERVAL '24 hours'
          AND jsonb_array_length(r.receipts) > 0
      ) END AS scan_history,
      (
        SELECT jsonb_build_object(
          'completedAt', d.created_at,
          'startedAt', d.context->>'startedAt',
          'durationMs', d.context->'durationMs',
          'received', d.context->'expanded',
          'matched', d.context->'matched',
          'unmatched', d.context->'unmatched',
          'ignored', d.context->'ignored'
        )
        FROM diagnostic_logs d
        WHERE d.category = 'connector_events'
          AND d.message = 'Connector events received'
          AND d.context->>'connectorId' = h.connector_id
          AND d.created_at > NOW() - INTERVAL '1 day'
        ORDER BY d.created_at DESC
        LIMIT 1
      ) AS server_receipt
    FROM connector_heartbeats h
    WHERE h.last_seen_at >= NOW() - INTERVAL '3 hours'
       OR h.last_seen_at = (SELECT MAX(last_seen_at) FROM connector_heartbeats)
    ORDER BY h.last_seen_at DESC
    LIMIT 50
  `;
  return rows.map((row) => ({
    connectorId: row.connector_id,
    actorName: row.actor_name,
    channels: fromJson(row.channels, []),
    version: row.version,
    status: row.status,
    payload: fromJson(row.payload, {}),
    scanHistory: (row.scan_history || []).flatMap(r => fromJson(r, [])),
    serverReceipt: fromJson(row.server_receipt, null),
    lastSeenAt: row.last_seen_at,
    active: isRecent(row.last_seen_at)
  }));
}

export async function listUnmatchedFinishEvents() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
      SELECT
        fe.event_id,
        fe.matched_confidence,
        fe.repair_history,
        fe.video_id,
        fe.channel_id,
        fe.channel,
      fe.source,
      fe.raw_text,
        fe.notification_url,
        fe.notification_age,
      fe.detected_outcome,
      fe.actor_name,
        fe.payload,
        fe.occurred_at,
        fe.observed_at,
      fe.created_at
    FROM inbox_events fe
    LEFT JOIN review_resolutions rr
      ON rr.target_type = 'finish_event'
      AND rr.target_id = fe.event_id
      AND rr.action <> 'match'
      AND rr.undone_at IS NULL
    WHERE fe.processing_status IN ('unmatched','possible')
      AND rr.resolution_id IS NULL
      AND fe.source <> 'metadata'
    ORDER BY fe.observed_at DESC
  `;
    return rows.map((row) => {
      const payload = fromJson(row.payload, {});
      return {
        eventId: row.event_id,
        matchedConfidence: row.matched_confidence,
        repairHistory:row.repair_history,
        evidenceVideoId: payload.evidenceVideoId,
        videoId: row.video_id,
        channelId: row.channel_id,
        channel: row.channel,
        explicitTestType: payload.explicitTestType || "",
        notificationId: payload.notificationId,
        verifiedStatusElement: payload.verifiedStatusElement === true,
        occurrencePrecision: payload.occurrencePrecision,
        videoTitle: payload.videoTitle || "",
        source: row.source,
        rawText: row.raw_text,
        notificationUrl: row.notification_url,
        notificationAge: notificationAgeLabel(row.notification_age || payload.notificationAge || ""),
        detectedOutcome: row.detected_outcome,
        youtubeCandidates: payload.youtubeCandidates || payload.youtubeResolution?.candidates || [],
        actorName: row.actor_name,
        occurredAt: row.occurred_at || payload.occurredAt || "",
        observedAt: row.observed_at,
        createdAt: row.created_at
      };
    });
}

async function resolveFinishEventVideo(event, { youtubeApiKey = "" } = {}) {
  if (!event.videoTitle || !youtubeApiKey) {
    return { event, summary: { source: "none", candidates: [] } };
  }
  try {
    let searchEvent = event;
    let rejectedVideoContext = null;
    if (event.videoId) {
      const found = await fetchYouTubeVideoMetadata([event.videoId], youtubeApiKey);
      const metadata = found[event.videoId] || {};
      // A missing or restricted video isn't permission to substitute a search hit.
      if (!metadata.title || (event.channelId && metadata.channelId && event.channelId !== metadata.channelId)) {
        return { event, summary: { resolved: false, reason: "unverified_metadata", candidates: [] } };
      }
      if (notificationTitleMatchesVideoMetadata(event, metadata)) {
        return {
          event: {
            ...event,
            channelId: event.channelId || metadata.channelId || "",
            channel: event.channel || metadata.channelTitle || ""
          },
          summary: {
            source: "youtube_metadata",
            resolved: true,
            videoId: event.videoId,
            title: metadata.title,
            channel: metadata.channelTitle || "",
            channelId: metadata.channelId || "",
            score: 1,
            candidates: []
          }
        };
      }
      if (metadata.title) {
        rejectedVideoContext = {
          videoId: event.videoId,
          title: metadata.title,
          reason: "notification_title_does_not_match_page_video"
        };
        searchEvent = {
          ...event,
          videoId: ""
        };
      }
    }
    const candidates = await findYouTubeVideoCandidates({
      title: searchEvent.videoTitle,
      channel: searchEvent.channel,
      channelId: searchEvent.channelId,
      apiKey: youtubeApiKey,
      limit: 5
    });
    const exact = candidates.filter(item => isTrustedYouTubeSearchCandidate(searchEvent, item));
    const candidate = exact.length === 1 ? exact[0] : null;
    if (!candidate) {
      return {
        event: {
          ...searchEvent,
          youtubeCandidates: candidates
        },
        summary: {
          source: "youtube_search",
          resolved: false,
          rejectedVideoContext,
          candidates
        }
      };
    }
    return {
      event: {
        ...searchEvent,
        videoId: candidate.videoId,
        channelId: searchEvent.channelId || candidate.channelId || "",
        channel: searchEvent.channel || candidate.channel || "",
        youtubeCandidates: candidates
      },
      summary: {
        source: "youtube_search",
        resolved: true,
        videoId: candidate.videoId,
        title: candidate.title,
        channel: candidate.channel,
        channelId: candidate.channelId || "",
        score: candidate.score,
        rejectedVideoContext,
        candidates
      }
    };
  } catch (error) {
    return {
      event,
      summary: {
        source: "youtube_search",
        resolved: false,
        error: error.message,
        candidates: []
      }
    };
  }
}

async function ensureAppManagedRun({ sql, event, youtubeApiKey = "" }) {
  if (!event?.videoId && !event?.videoTitle) return null;
  let metadata = {};
  let managedEvent = { ...event };
  let rejectedVideoContext = null;
  if (event.videoId && youtubeApiKey) {
    const found = await fetchYouTubeVideoMetadata([event.videoId], youtubeApiKey).catch(() => ({}));
    metadata = found[event.videoId] || {};
    if (metadata.channelId && event.channelId && metadata.channelId !== event.channelId) return null;
    if (metadata.title && !notificationTitleMatchesVideoMetadata(event, metadata)) {
      rejectedVideoContext = {
        videoId: event.videoId,
        title: metadata.title,
        reason: "notification_title_does_not_match_page_video"
      };
      managedEvent = {
        ...event,
        videoId: ""
      };
      metadata = {};
    }
  }
  const identity = appManagedRunIdentity({
    ...managedEvent,
    videoId: managedEvent.videoId || metadata.videoId || "",
    videoTitle: managedEvent.videoTitle || metadata.title || "",
    channelId: managedEvent.channelId || metadata.channelId || "",
    channel: metadata.channelTitle || managedEvent.channel || ""
  });
  const testType = identity.testType;
  const videoId = managedEvent.videoId || metadata.videoId || "";
  const videoTitle = managedEvent.videoTitle || metadata.title || videoId || "Finished A/B test";
  const channelId = managedEvent.channelId || metadata.channelId || "";
  const channel = canonicalChannelName(metadata.channelTitle || managedEvent.channel) || metadata.channelTitle || managedEvent.channel || "Unknown source";
  const testRunId = identity.testRunId;
  const studioUrl = videoId
    ? `https://studio.youtube.com/video/${videoId}/edit`
    : "";
  const detectedOutcome = managedEvent.detectedOutcome || "finished_unknown";
  const canonicalResult = projectCanonicalResult({
    result: managedEvent.result,
    resultEvidence: managedEvent.resultEvidence,
    resultSemanticsVersion: managedEvent.resultSemanticsVersion,
    explicitWinnerVariant: managedEvent.explicitWinnerVariant,
    detectedOutcome,
    finishEventText: managedEvent.rawText,
    finishEventSource: managedEvent.source
  });
  const suggestedWinner = "";
  const managedRecord = {
    testRunId,
    testId: "test_" + identity.identityHash,
    videoId,
    sourceKind: "app_registry",
    spreadsheetId: "",
    sheetName: "App registry",
    rowNumber: 0,
    testType,
    channel,
    videoTitle,
    startDate: "",
    finishDate: "",
    options: {},
    status: "needs_review",
    result: canonicalResult.result,
    resultEvidence: canonicalResult.resultEvidence,
    resultSemanticsVersion: canonicalResult.resultSemanticsVersion,
    explicitWinnerVariant: canonicalResult.explicitWinnerVariant,
    highestShareVariant: "",
    inconclusiveReason: canonicalResult.inconclusiveReason,
    inconclusiveReasonEvidence: canonicalResult.inconclusiveReasonEvidence
  };
  managedRecord.contentHash = identity.identityHash;
  await assignPersistentTestIds(sql, [managedRecord]);
  const sourcePayload = {
    registry: "app",
    event: {
      source: managedEvent.source || "studio_bell",
      rawText: managedEvent.rawText || "",
      notificationAge: managedEvent.notificationAge || "",
      occurredAt: managedEvent.occurredAt || ""
    },
    rejectedVideoContext
  };
  await sql`
    INSERT INTO test_runs (
      test_run_id, test_id, content_hash, video_id, source_kind, spreadsheet_id, sheet_name, row_number,
      test_type, channel, video_title, video_url, studio_url, status, detected_outcome,
      suggested_winner, winner_reason, result, result_evidence, result_semantics_version,
      explicit_winner_variant, highest_share_variant, inconclusive_reason,
      inconclusive_reason_evidence, options, watch_time_share, troubles,
      thumbnail_previews, current_youtube_title, current_youtube_thumbnail_url,
      youtube_channel_id, youtube_channel_title, youtube_channel_thumbnail_url,
      option_fingerprint, row_fingerprint, source_payload_hash, source_payload,
      updated_at, possible_retest
    ) VALUES (
      ${testRunId}, ${managedRecord.testId}, ${managedRecord.contentHash}, ${videoId}, 'app_registry', '', 'App registry', 0,
      ${testType}, ${channel}, ${videoTitle},
      ${videoId ? `https://www.youtube.com/watch?v=${videoId}` : ""}, ${studioUrl},
      'needs_review', ${detectedOutcome}, ${suggestedWinner},
      'Studio confirmed this test finished; the app is tracking it independently until a sheet row is available.',
      ${canonicalResult.result}, ${canonicalResult.resultEvidence},
      ${canonicalResult.resultSemanticsVersion}, ${canonicalResult.explicitWinnerVariant},
      '', ${canonicalResult.inconclusiveReason}, ${canonicalResult.inconclusiveReasonEvidence},
      '{}'::jsonb, '{}'::jsonb, '[]'::jsonb, '{}'::jsonb,
      ${metadata.title || videoTitle}, ${metadata.thumbnailUrl || ""},
      ${channelId}, ${metadata.channelTitle || channel}, '', '', '',
      ${identity.identityHash},
      ${toJson(sourcePayload)}::jsonb, NOW(), FALSE
    )
    ON CONFLICT (test_run_id)
    DO UPDATE SET
      test_id = COALESCE(test_runs.test_id, EXCLUDED.test_id),
      content_hash = EXCLUDED.content_hash,
      video_id = CASE WHEN test_runs.video_id = '' THEN EXCLUDED.video_id ELSE test_runs.video_id END,
      channel = CASE WHEN test_runs.channel = '' OR test_runs.channel = 'Unknown source' THEN EXCLUDED.channel ELSE test_runs.channel END,
      video_title = CASE
        WHEN test_runs.status = 'source_removed' AND test_runs.drift_reason = 'incomplete_studio_signal'
          THEN EXCLUDED.video_title
        WHEN test_runs.video_title = '' THEN EXCLUDED.video_title
        ELSE test_runs.video_title
      END,
      video_url = CASE WHEN test_runs.video_url = '' THEN EXCLUDED.video_url ELSE test_runs.video_url END,
      studio_url = CASE WHEN test_runs.studio_url = '' THEN EXCLUDED.studio_url ELSE test_runs.studio_url END,
      status = CASE
        WHEN test_runs.status = 'source_removed' AND test_runs.drift_reason = 'incomplete_studio_signal'
          THEN EXCLUDED.status
        ELSE test_runs.status
      END,
      drift_reason = CASE
        WHEN test_runs.status = 'source_removed' AND test_runs.drift_reason = 'incomplete_studio_signal'
          THEN ''
        ELSE test_runs.drift_reason
      END,
      detected_outcome = EXCLUDED.detected_outcome,
      suggested_winner = EXCLUDED.suggested_winner,
      result = EXCLUDED.result,
      result_evidence = EXCLUDED.result_evidence,
      result_semantics_version = EXCLUDED.result_semantics_version,
      explicit_winner_variant = EXCLUDED.explicit_winner_variant,
      inconclusive_reason = EXCLUDED.inconclusive_reason,
      inconclusive_reason_evidence = EXCLUDED.inconclusive_reason_evidence,
      current_youtube_title = CASE WHEN EXCLUDED.current_youtube_title <> '' THEN EXCLUDED.current_youtube_title ELSE test_runs.current_youtube_title END,
      current_youtube_thumbnail_url = CASE WHEN EXCLUDED.current_youtube_thumbnail_url <> '' THEN EXCLUDED.current_youtube_thumbnail_url ELSE test_runs.current_youtube_thumbnail_url END,
      youtube_channel_id = CASE WHEN EXCLUDED.youtube_channel_id <> '' THEN EXCLUDED.youtube_channel_id ELSE test_runs.youtube_channel_id END,
      youtube_channel_title = CASE WHEN EXCLUDED.youtube_channel_title <> '' THEN EXCLUDED.youtube_channel_title ELSE test_runs.youtube_channel_title END,
      source_payload = EXCLUDED.source_payload,
      updated_at = NOW()
  `;
  await persistIdentityLinks(sql, [{
    test_run_id: testRunId,
    test_id: managedRecord.testId,
    content_hash: managedRecord.contentHash,
    identity_match: managedRecord.identityMatch,
    source_kind: "app_registry",
    spreadsheet_id: "",
    sheet_name: "App registry",
    row_number: 0,
    video_id: videoId,
    test_type: testType,
    start_date: "",
    options: {}
  }]);
  return {
    testRunId,
    testId: managedRecord.testId,
    videoId,
    sourceKind: "app_registry",
    sheetName: "App registry",
    rowNumber: 0,
    testType,
    channel,
    videoTitle,
    currentYoutubeTitle: metadata.title || videoTitle,
    youtubeChannelId: channelId,
    youtubeChannelTitle: metadata.channelTitle || channel,
    options: {},
    status: "needs_review"
  };
}

function resolvedMatchedConfidence(base, youtubeResolution) {
  if (youtubeResolution?.summary?.resolved && base === "video_id") return "youtube_search_video_id";
  if (youtubeResolution?.summary?.resolved && base) return `youtube_search_${base}`;
  return base || "unmatched";
}

async function insertFinishEvent({ event, testRunId, knownTestId, matchedConfidence, processingStatus, actorName }) {
  const sql = getSql();
  const linkedRunId = testRunId || event.testRunId || "";
  const linkedTests = knownTestId
    ? [{ test_id: knownTestId }]
    : linkedRunId
    ? await sql`SELECT test_id FROM test_runs WHERE test_run_id = ${linkedRunId} LIMIT 1`
    : [];
  const canonicalResult = projectCanonicalResult({
    result: event.result,
    resultEvidence: event.resultEvidence,
    resultSemanticsVersion: event.resultSemanticsVersion,
    explicitWinnerVariant: event.explicitWinnerVariant,
    inconclusiveReason: event.inconclusiveReason,
    inconclusiveReasonEvidence: event.inconclusiveReasonEvidence,
    detectedOutcome: event.detectedOutcome,
    finishEventText: event.rawText,
    finishEventSource: event.source
  });
  const hash = finishEventHash({ ...event, testRunId });
  const eventId = `fe_${hash.slice(0, 24)}`;
  const rows = await sql`
    INSERT INTO finish_events (
      event_id,
      event_hash,
        test_run_id,
        test_id,
        video_id,
        channel_id,
        channel,
        source,
        raw_text,
        notification_url,
        notification_age,
        matched_confidence,
      detected_outcome,
      result,
      result_evidence,
      result_semantics_version,
      explicit_winner_variant,
      youtube_applied_variant,
      inconclusive_reason,
      inconclusive_reason_evidence,
      processing_status,
      actor_name,
        payload,
        occurred_at,
        observed_at,
      updated_at
    )
    VALUES (
        ${eventId},
        ${hash},
        ${testRunId || event.testRunId || ""},
        ${linkedTests[0]?.test_id || event.testId || null},
        ${event.videoId || ""},
        ${event.channelId || ""},
        ${event.channel || ""},
        ${event.source || "studio_bell"},
        ${event.rawText || ""},
        ${event.url || ""},
        ${notificationAgeLabel(event.notificationAge)},
        ${matchedConfidence || ""},
      ${event.detectedOutcome || ""},
      ${canonicalResult.result},
      ${canonicalResult.resultEvidence},
      ${canonicalResult.resultSemanticsVersion},
      ${canonicalResult.explicitWinnerVariant},
      ${event.youtubeAppliedVariant || ""},
      ${canonicalResult.inconclusiveReason || ""},
      ${canonicalResult.inconclusiveReasonEvidence || ""},
      ${processingStatus || "unmatched"},
      ${actorName || ""},
      ${toJson(event)}::jsonb,
      ${event.occurredAt || null},
      ${event.observedAt || new Date().toISOString()},
      NOW()
    )
    ON CONFLICT (event_hash) DO NOTHING
    RETURNING *
  `;
  if (rows[0]) return rows[0];
  // A second worker may have committed the same evidence since our initial read.
  const [prior] = await sql`SELECT event_id, test_id, test_run_id FROM finish_events WHERE event_hash = ${hash}`;
  return prior ? { ...prior, processing_status: "duplicate" } : null;
}

export async function saveThumbnailPreviews(assets) {
  if (!assets.length) return;
  const rows = assets.map((asset) => {
    const key = previewKey(asset, asset.option);
    if (!asset.testId || !asset.contentHash || !asset.spreadsheetId || !asset.sheetName ||
        !/^[ABC]$/.test(asset.option) || !/^[0-9a-f]{64}$/.test(asset.imageSha256)) {
      throw new Error("Incomplete preview identity.");
    }
    return {
      preview_id: crypto.createHash("sha256").update(JSON.stringify([key, asset.testId])).digest("hex"),
      source_kind: asset.sourceKind, spreadsheet_id: asset.spreadsheetId, external_tab_id: String(asset.externalTabId ?? ""),
      test_id: asset.testId, content_hash: asset.contentHash, image_sha256: asset.imageSha256,
      sheet_name: asset.sheetName, row_number: asset.rowNumber, option_key: asset.option,
      url: asset.url, content_type: asset.contentType, upload_id: asset.uploadId
    };
  });
  await ensureSchema();
  const sql = getSql();
  await sql.query(`
    INSERT INTO thumbnail_preview_assets (
      preview_id, source_kind, spreadsheet_id, external_tab_id, test_id, content_hash, image_sha256,
      sheet_name, row_number, option_key, url, content_type, upload_id, updated_at
    )
    SELECT asset.*, NOW() FROM jsonb_to_recordset($1::jsonb) AS asset(
      preview_id text, source_kind text, spreadsheet_id text, external_tab_id text, test_id text,
      content_hash text, image_sha256 text, sheet_name text, row_number integer, option_key text,
      url text, content_type text, upload_id text
    )
    ON CONFLICT (preview_id) DO UPDATE SET
      image_sha256 = EXCLUDED.image_sha256, sheet_name = EXCLUDED.sheet_name, row_number = EXCLUDED.row_number,
      url = EXCLUDED.url, content_type = EXCLUDED.content_type, upload_id = EXCLUDED.upload_id, updated_at = NOW()
  `, [JSON.stringify(rows)]);
}

export async function saveUpload({ uploadId, filename, sourceKind, importedCount }) {
  await ensureSchema();
  const sql = getSql();
  await sql`
    INSERT INTO uploads (upload_id, filename, source_kind, imported_count)
    VALUES (${uploadId}, ${filename}, ${sourceKind}, ${importedCount})
  `;
}

export async function listUploads() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT upload_id, filename, source_kind, imported_count, created_at
    FROM uploads
    ORDER BY created_at DESC
    LIMIT 50
  `;
  return rows.map((row) => ({
    uploadId: row.upload_id,
    filename: row.filename,
    sourceKind: row.source_kind,
    importedCount: row.imported_count,
    createdAt: row.created_at
  }));
}

export function summarizeQueue(runs, previous = null) {
  const today = istanbulDay(new Date());
  const key = r => r.caseId || r.testId || r.testRunId;
  const known = previous && new Set(previous.filter(r => r.queueStatus === "confirmed_finished").map(key));
  const summary = {
    total: runs.length,
    trackedTests: runs.filter(r => !r.unregistered).length,
    possibleFinish: 0,
    newlyFinished: 0,
    confirmedFinished: 0,
    appliedChangeObserved: 0,
    pastDueCheck: 0,
    historicalManual: 0,
    uncovered: 0,
    watching: 0,
    needsReview: 0,
    missingData: 0,
    sheetChangedAfterDone: 0,
    actionConflict: 0,
    possibleRetest: 0,
    unregisteredSignals: 0,
    appManagedRuns: 0,
    mergedDuplicateRows: 0
  };
  for (const run of runs) {
    summary.mergedDuplicateRows += Number(run.duplicateCount || 0);
    if (run.sourceKind === "app_registry") summary.appManagedRuns += 1;
    if (run.unregistered) summary.unregisteredSignals += 1;
    if (run.queueStatus === "action_conflict") {
      summary.actionConflict += 1;
      summary.needsReview += 1;
    }
    else if (run.queueStatus === "sheet_changed_after_done") summary.sheetChangedAfterDone += 1;
    else if (run.queueStatus === "confirmed_finished") {
      summary.confirmedFinished += 1;
      summary.needsReview += 1;
      if (known && !known.has(key(run)) && (!run.firstConfirmedAt || !previous.revision ||
          Date.parse(run.firstConfirmedAt) >= previous.revision)) summary.newlyFinished += 1;
    }
    else if (run.queueStatus === "possible_finish") {
      summary.possibleFinish += 1;
      summary.needsReview += 1;
    }
    else if (run.queueStatus === "applied_change_observed") summary.appliedChangeObserved += 1;
    else if (run.queueStatus === "past_due_check") {
      if (manualCheckView(run, today) === "historical_manual") summary.historicalManual += 1;
      else summary.pastDueCheck += 1;
    }
    else if (run.queueStatus === "uncovered") summary.uncovered += 1;
    else if (run.queueStatus === "watching") summary.watching += 1;
    else if (run.status === "missing_data") summary.missingData += 1;
    if (run.possibleRetest) summary.possibleRetest += 1;
  }
  return summary;
}

async function activeConnectorCoverage(snapshot) {
  return coverageReceipts(snapshot || await getConnectorStatus());
}

function applyConnectorCoverage(run, coverage) {
  const receipt = channelProof(coverage, run.channel, run.youtubeChannelId, run.testType);
  const covered = receipt?.committed ? receipt : null;
  const next = {
    ...run,
    connectorCovered: Boolean(covered),
    connectorLastSeenAt: covered?.lastSeenAt || "",
    connectorActorName: covered?.actorName || ""
  };
  if (next.queueStatus === "running") {
    next.queueStatus = covered ? "watching" : "uncovered";
  }
  return next;
}

function connectorCoverageKey(channel) {
  return normalizeMatchText(canonicalChannelName(channel) || channel);
}

function connectorChannelIdKey(channelId) {
  const text = String(channelId || "").trim();
  return /^UC[A-Za-z0-9_-]{10,}$/.test(text) ? `id:${text}` : "";
}

function runRow(row) {
  if (row.source_kind === "app_registry" && row.video_id && row.video_origin === "youtube_search" &&
      !isTrustedYouTubeSearchCandidate(
        {videoTitle:row.video_title, channelId:row.finish_event_channel_id, channel:row.channel},
        {videoId:row.video_id, title:row.search_title, channelId:row.search_channel_id, channel:row.youtube_channel_title}
      )) {
    // Keep the original signal and audit history but don't present a search
    // suggestion as a verified Studio link, video title, or thumbnail.
    row = {...row, video_id:"", video_url:"", studio_url:"", finish_event_video_id:"",
      finish_event_url:"", current_youtube_title:"", current_youtube_thumbnail_url:"", uncertain_video:true};
  }
  const sheetShares = fromJson(row.watch_time_share, {});
  const reportShares = fromJson(row.report_shares, null);
  const fromStudio = Object.values(sheetShares).some(Number.isFinite) ? null
    : sharesByOption(reportShares, { options: fromJson(row.options, {}), testType: row.test_type });
  const drifted = Boolean(row.drifted_at);
  const hasAction = Boolean(row.latest_action || row.action);
  const validFinishEvent = isValidQueueFinishEvent(row);
  const finishEventSource = validFinishEvent ? row.finish_event_source || "" : "";
  const finishEventStatus = finishEventSource
    ? finishEventSource === "metadata"
      ? "applied_change_observed"
      : "confirmed_finished"
    : "";
  const baseQueueStatus = resolveBaseQueueStatus({
    rowStatus: row.status,
    finishEventStatus
  });
  const canonicalResult = projectCanonicalResult({
    result: row.result,
    studioConflict: row.data_quality_flag === "conflicting_finish_evidence",
    inconclusiveReason: row.inconclusive_reason,
    inconclusiveReasonEvidence: row.inconclusive_reason_evidence,
    resultEvidence: row.result_evidence,
    resultSemanticsVersion: row.result_semantics_version,
    explicitWinnerVariant: row.explicit_winner_variant,
    detectedOutcome: row.detected_outcome,
    suggestedWinner: row.suggested_winner,
    winnerReason: row.winner_reason,
    finishEventText: validFinishEvent ? row.finish_event_text : "",
    finishEventOutcome: validFinishEvent ? row.finish_event_outcome : "",
    finishEventSource,
    shares: fromJson(row.watch_time_share, {}),
    options: fromJson(row.options, {})
  });
  const queueStatus = deriveQueueStatus({
    drifted,
    hasAction,
    baseQueueStatus,
    startDate: row.start_date,
    latestAction: row.latest_action || row.action || "",
    result: canonicalResult.result,
    resultEvidence: canonicalResult.resultEvidence,
    explicitWinnerVariant: canonicalResult.explicitWinnerVariant
  });
  return {
    testRunId: row.test_run_id,
    testId: row.test_id || "",
    videoId: row.video_id,
    sourceKind: row.source_kind,
    firstSeenAt: row.first_seen_at,
    updatedAt: row.updated_at,
    sourceTabMode: row.source_tab_mode || "active",
    uncertainVideo: Boolean(row.uncertain_video),
    spreadsheetId: row.spreadsheet_id,
    externalTabId: row.external_tab_id || "",
    sheetName: row.sheet_name,
    rowNumber: row.row_number,
    testType: row.source_kind === "app_registry" && row.finish_event_id ? row.explicit_type || "unknown" : row.test_type,
    channel: row.channel,
    videoTitle: row.video_title,
    videoUrl: row.video_url,
    studioUrl: row.studio_url,
    startDate: formatDateOnly(row.start_date),
    finishDate: formatDateOnly(row.finish_date),
    effectiveFinishDate: formatDateOnly(row.effective_finish_date),
    overdueDays: row.overdue_days,
    status: row.status,
    queueStatus,
    detectedOutcome: row.detected_outcome,
    suggestedWinner: row.suggested_winner,
    winnerReason: row.winner_reason,
    result: canonicalResult.result,
    resultEvidence: canonicalResult.resultEvidence,
    resultSemanticsVersion: canonicalResult.resultSemanticsVersion,
    explicitWinnerVariant: canonicalResult.explicitWinnerVariant,
    highestShareVariant:
      row.highest_share_variant || canonicalResult.highestShareVariant || "",
    configuredVariantCount: Number(row.registered_count ?? row.source_payload?.configuredVariantCount) || canonicalResult.configuredVariantCount || 0,
    populatedShareCount: canonicalResult.populatedShareCount || 0,
    shareSum: canonicalResult.shareSum,
    shareSumValid: Boolean(canonicalResult.shareSumValid),
    shareQuality: canonicalResult.quality || "",
    operationalDecision: row.operational_decision || "",
    youtubeAppliedVariant: row.youtube_applied_variant || "",
    inconclusiveReason: canonicalResult.inconclusiveReason,
    inconclusiveReasonEvidence: canonicalResult.inconclusiveReasonEvidence,
    options: fromJson(row.options, {}),
    watchTimeShare: fromStudio || sheetShares,
    reportShares: reportShares || undefined,
    sharesFromStudio: fromStudio ? true : undefined,
    troubles: fromJson(row.troubles, []),
    thumbnailPreviews: displayThumbnailPreviews(fromJson(row.thumbnail_previews, {})),
      currentYoutubeTitle: row.current_youtube_title,
      currentYoutubeThumbnailUrl: row.current_youtube_thumbnail_url,
      youtubeChannelId: row.youtube_channel_id || "",
      youtubeChannelTitle: row.youtube_channel_title,
      youtubeChannelThumbnailUrl: row.youtube_channel_thumbnail_url || "",
    optionFingerprint: row.option_fingerprint || "",
    rowFingerprint: row.row_fingerprint || "",
    possibleRetest: Boolean(row.possible_retest),
    driftedAt: row.drifted_at,
    driftReason: row.drift_reason,
    latestAction: row.latest_action || "",
    latestActor: row.latest_actor || "",
    latestActionAt: row.latest_action_at || "",
    finishEventId: row.finish_event_id || "",
    evidenceDisputed: row.data_quality_flag === "conflicting_finish_evidence",
    latestActionId: row.latest_action_id || "",
    finishEventValid: validFinishEvent,
    reportFinishDate: validFinishEvent && finishEventSource === "studio_page_status" ?
      verifiedStatusRange({source: finishEventSource, verifiedStatusElement: row.verified_element === "true",
        rawText: row.finish_event_text, observedAt: row.finish_event_at})?.finishDate || "" : "",
    finishEventVideoId: row.finish_event_video_id || "",
    finishEventSource,
    finishEventText: row.finish_event_text || "",
      finishEventUrl: row.finish_event_url || "",
      finishEventChannelId: row.finish_event_channel_id || "",
      finishEventNotificationAge: row.finish_event_notification_age || "",
    finishEventOutcome: row.finish_event_outcome || "",
    finishEventOccurredAt: resolveEventOccurredAt({
      occurredAt: row.finish_event_occurred_at || "",
      observedAt: row.finish_event_at || "",
      notificationAge: row.finish_event_notification_age || ""
    }),
    finishEventAt: row.finish_event_at || "",
    matchedConfidence: row.matched_confidence || "",
    connectorCovered: false,
    connectorLastSeenAt: "",
    connectorActorName: ""
  };
}

function activeQueueRun(run) {
  if (run.sourceKind === "app_registry" && !run.finishEventValid) return false;
  if (run.queueStatus === "action_conflict") return true;
  if (["running", "scheduled"].includes(run.queueStatus) && isFutureDate(run.startDate)) return false;
  if (["running", "scheduled", "missing_data"].includes(run.queueStatus) && isPreYouTubeDate(run.startDate)) return false;
  return !["scheduled", "done", "sheet_marked_done", "result_logged", "winner_found", "no_clear"].includes(run.queueStatus);
}

function isFutureDate(value) {
  const day = formatDateOnly(value);
  if (!day) return false;
  return day > istanbulDay(new Date());
}

function isPreYouTubeDate(value) {
  const day = formatDateOnly(value);
  return Boolean(day && day < "2005-01-01");
}

function isValidQueueFinishEvent(row) {
  const source = row.finish_event_source || "";
  if (!source) return false;
  if (row.finish_event_channel_id && row.youtube_channel_id && row.finish_event_channel_id !== row.youtube_channel_id) return false;
  if (source === "metadata") return true;
  const outcome = row.finish_event_outcome || "";
  if (!outcome || outcome === "unknown") return false;
  if (!isLikelyFinishNotification(row.finish_event_text || "")) return false;
  const event = parseStudioNotification({
    rawText: row.finish_event_text || "",
    url: row.finish_event_url || "",
    source, verifiedStatusElement: row.verified_element === "true", explicitTestType: row.explicit_type,
    notificationAge: row.finish_event_notification_age, observedAt: row.finish_event_at,
    occurredAt: row.finish_event_occurred_at,
    videoId: row.finish_event_video_id || "",
    channel: row.channel || "",
    channelId: row.finish_event_channel_id || ""
  });
  if (!isPromotableStudioFinishEvent(event)) return false;
  if (event.reportDetail) {
    const range = verifiedStatusRange(event);
    if (!range || event.videoId !== row.video_id || event.channelId !== row.youtube_channel_id ||
        event.testType !== row.test_type || (row.start_date && range.startDate !== formatDateOnly(row.start_date)) ||
        (row.finish_date && range.finishDate !== formatDateOnly(row.finish_date))) return false;
  }
  if (event.explicitTestType && row.test_type !== "unknown" && event.explicitTestType !== row.test_type) return false;
  const window = eventOccurrenceWindow(event);
  if (window.latest && row.start_date && window.latest.slice(0, 10) < formatDateOnly(row.start_date)) return false;
  if (window.earliest && row.finish_date && window.earliest.slice(0, 10) > formatDateOnly(row.finish_date)) return false;
  if (event.videoId && row.video_id && event.videoId !== row.video_id) return false;
  const eventTitle = normalizeMatchText(event.videoTitle);
  if (eventTitle && source !== "studio_page_status" && row.matched_confidence !== "manual_correction" &&
      !eventTitleMatchesRun(eventTitle, runRowTitleShape(row))) return false;
  return true;
}

function runRowTitleShape(row) {
  return {
    videoTitle: row.video_title || "",
    currentYoutubeTitle: row.current_youtube_title || "",
    options: fromJson(row.options, {})
  };
}

function scanRow(row) {
  return {
    scanId: row.scan_id,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    status: row.status,
    summary: fromJson(row.summary, {}),
    progress: fromJson(row.progress, {}),
    warnings: fromJson(row.warnings, []),
    actorName: row.actor_name
  };
}

function scanProgressSteps(activeStage = "") {
  const steps = [
    ["starting", "Prepare"],
    ["read_sheets", "Read sheets"],
    ["youtube_metadata", "YouTube data"],
    ["thumbnail_previews", "Thumbnail previews"],
    ["save_runs", "Save results"],
    ["finish_signals", "Finish signals"],
    ["complete", "Complete"]
  ];
  const activeIndex = steps.findIndex(([stage]) => stage === activeStage);
  return steps.map(([stage, label], index) => ({
    stage,
    label,
    state: activeStage === "complete"
      ? "done"
      : activeStage === "failed"
      ? index < steps.length - 1 ? "done" : "failed"
      : activeIndex < 0
        ? "pending"
        : index < activeIndex
          ? "done"
          : index === activeIndex
            ? "active"
            : "pending"
  }));
}

function notificationAgeLabel(value) {
  if (!value) return "";
  if (typeof value === "object") {
    if (value.label) return String(value.label);
    if (Number.isFinite(Number(value.days))) {
      const days = Number(value.days);
      return `${days} day${days === 1 ? "" : "s"} ago`;
    }
    return "";
  }
  const text = String(value);
  if (text.startsWith("{")) {
    try {
      return notificationAgeLabel(JSON.parse(text));
    } catch {}
  }
  return text;
}

function displayThumbnailPreviews(previews) {
  return Object.fromEntries(
    Object.entries(previews || {}).map(([option, url]) => [option, previewDisplayUrl(url)])
  );
}

function isRecent(value) {
  if (!value) return false;
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) return false;
  return Date.now() - date.valueOf() < 3 * 60 * 60 * 1000;
}
