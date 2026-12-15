import { linkedThumbnailColumns, normalizeHeader, parseDate } from "./domain.mjs";

// A nonempty source row skipped by parsing or policy isn't proof of deletion.
// Keep only row numbers in scan progress, never raw sheet values.
export function unparsedSourceRows(values, records) {
  if (!Array.isArray(values) || !Array.isArray(records)) return null;
  const parsed = new Set(records.map(record => record.rowNumber));
  const gaps = [];
  values.forEach((row, index) => {
    if (!parsed.has(index + 1) && row?.some(cell => String(cell ?? "").trim())) gaps.push(index + 1);
  });
  return gaps;
}

// The old linked tracker reader used Publish Date as the start and share A
// as a thumbnail. Compare the original cells, not the two derived identities.
function correctedTrackerDate({ old_payload: prior, new_payload: current, old_start, new_start }) {
  if (!Array.isArray(current?.headers) || !Array.isArray(prior?.headers) ||
      !linkedThumbnailColumns(current.headers) || !linkedThumbnailColumns(prior.headers)) return false;
  const cell = (payload, label) => payload.row?.[payload.headers.findIndex(h => normalizeHeader(h) === label)];
  const original = cell(prior, "test start date");
  const typed = cell(current, "test start date");
  const shown = current.displayStart || typed;
  if (!original || normalizeHeader(original) !== normalizeHeader(shown) ||
      parseDate(typed, new_start).date !== new_start || parseDate(shown, new_start).date !== new_start) return false;
  // Only replace the previous reader's blank/publish-date fallback. A
  // previously verified start in a different year may be a genuine retest.
  if (prior.displayStart) return false;
  const published = cell(prior, "publish date");
  return old_start ? parseDate(published, old_start).date === old_start : !String(published ?? "").trim();
}

// Older imports sometimes serialized local midnight as the previous UTC
// day. Only deactivate a stale lookup after its replacement is persisted.
export async function retireShiftedAliases(sql, scanId) {
  if (!scanId) return 0;
  const changed = await sql`
    UPDATE test_identity_aliases stale SET active = FALSE
    FROM test_runs fresh
    JOIN test_identity_aliases correct ON correct.test_id = fresh.test_id
      AND correct.alias_type = 'video-date' AND correct.active
      AND correct.alias_value = 'video-date:' || fresh.video_id || ':' || fresh.test_type ||
        ':' || to_char(fresh.start_date, 'YYYY-MM-DD')
    WHERE fresh.last_seen_scan_id = ${scanId} AND fresh.status <> 'source_removed'
      AND fresh.source_kind IN ('title','thumbnail') AND fresh.video_id <> ''
      AND fresh.source_payload->'datePrecision'->>'start' = 'explicit'
      AND stale.active AND stale.alias_type = 'video-date' AND stale.test_id = fresh.test_id
      AND stale.alias_value = 'video-date:' || fresh.video_id || ':' || fresh.test_type ||
        ':' || to_char(fresh.start_date - 1, 'YYYY-MM-DD')
      AND NOT EXISTS (SELECT 1 FROM test_runs other
        WHERE other.video_id = fresh.video_id AND other.test_type = fresh.test_type
          AND other.start_date = fresh.start_date - 1 AND other.status <> 'source_removed')
    RETURNING stale.alias_id
  `;
  return changed.length;
}

// A partial sibling workbook doesn't invalidate an independently verified tab.
// Require the exact inventory, scan and persisted row count, not just a newer scan.
async function supersededSourceRows(sql, scanId) {
  const candidates = await sql`
    WITH snapshots AS (
      SELECT DISTINCT scan.scan_id, scan.started_at
      FROM source_tabs tab
      JOIN scan_runs scan ON scan.scan_id = tab.last_seen_scan_id
      WHERE (scan.status = 'ok' OR (scan.scan_id = ${scanId} AND scan.status = 'running'
        AND scan.progress->>'stage' <> 'cancel_requested'))
        AND scan.progress->'counts'->>'channelFiltered' = 'false'
        AND scan.progress->'counts'->'scope'->>'testType' = 'all'
    ), inventory AS (
      SELECT s.*, entry,
        COUNT(*) OVER (PARTITION BY s.scan_id, entry->>'sourceKind', entry->>'spreadsheetId',
          lower(trim(entry->>'title'))) AS title_count
      FROM snapshots s JOIN scan_runs scan USING (scan_id)
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(scan.progress->'counts'->'sheetTabs') = 'array'
        THEN scan.progress->'counts'->'sheetTabs' ELSE '[]'::jsonb END) entry
    ), verified AS (
      SELECT t.*, i.scan_id, i.started_at, i.entry
      FROM inventory i
      JOIN source_tabs t ON t.last_seen_scan_id = i.scan_id
        AND t.source_kind = i.entry->>'sourceKind' AND t.spreadsheet_id = i.entry->>'spreadsheetId'
        AND t.external_tab_id = i.entry->>'externalTabId' AND trim(t.current_title) = trim(i.entry->>'title')
      JOIN source_workbooks b ON b.source_kind = t.source_kind AND b.spreadsheet_id = t.spreadsheet_id
        AND b.last_seen_scan_id = i.scan_id AND b.read_status IN ('fresh','partial')
      WHERE i.title_count = 1 AND t.source_kind IN ('thumbnail','title') AND t.spreadsheet_id <> ''
        AND trim(t.current_title) <> '' AND t.mode = 'active' AND t.recognized
        AND t.read_status = 'fresh' AND t.last_error = '' AND t.missing_since IS NULL
        AND i.entry @> '{"identityVerified":true,"recognized":true,"mode":"active","readStatus":"fresh"}'
        AND COALESCE(i.entry->>'readError','') = ''
        AND NOT EXISTS (SELECT 1 FROM source_tabs other WHERE other.source_kind = t.source_kind
          AND other.spreadsheet_id = t.spreadsheet_id AND other.source_tab_key <> t.source_tab_key
          -- A previous name-only inventory entry survives a verified gid upgrade.
          -- Never resolve two live names or two different gids by name.
          AND NOT (t.external_tab_id <> '' AND other.external_tab_id = ''
            AND other.last_seen_scan_id <> t.last_seen_scan_id)
          AND (trim(other.current_title) = trim(t.current_title) OR
            (t.external_tab_id <> '' AND other.external_tab_id = t.external_tab_id)))
    ), persisted AS (
      SELECT v.source_tab_key, tr.test_run_id, tr.row_number
      FROM verified v JOIN test_runs tr ON tr.source_kind = v.source_kind
        AND tr.spreadsheet_id = v.spreadsheet_id AND tr.external_tab_id = v.external_tab_id
        AND trim(tr.sheet_name) = trim(v.current_title)
      JOIN scan_runs seen ON seen.scan_id = tr.last_seen_scan_id
        AND (seen.scan_id = v.scan_id OR (seen.started_at > v.started_at AND seen.status = 'ok'
          AND seen.progress->'counts'->>'channelFiltered' = 'true'))
      WHERE tr.source_tab_mode = 'active' AND tr.status <> 'source_removed'
    ), complete AS (
      SELECT source_tab_key, COUNT(*) AS saved FROM persisted
      GROUP BY source_tab_key HAVING COUNT(*) = COUNT(DISTINCT row_number)
    )
    SELECT prior.test_run_id, prior.video_id = fresh.video_id AS same_video,
      to_char(prior.start_date, 'YYYY-MM-DD') AS old_start, to_char(fresh.start_date, 'YYYY-MM-DD') AS new_start,
      CASE WHEN prior.video_id = fresh.video_id THEN prior.source_payload END AS old_payload,
      CASE WHEN prior.video_id = fresh.video_id THEN fresh.source_payload END AS new_payload
    FROM verified v JOIN complete c USING (source_tab_key)
    JOIN test_runs prior ON prior.source_kind = v.source_kind AND prior.spreadsheet_id = v.spreadsheet_id
      AND trim(prior.sheet_name) = trim(v.current_title)
      AND (prior.external_tab_id = v.external_tab_id OR
        (prior.external_tab_id = '' AND v.external_tab_id <> '' AND EXISTS (
          SELECT 1 FROM source_tabs legacy
          JOIN scan_runs previous ON previous.scan_id = legacy.last_seen_scan_id
          WHERE legacy.source_kind = v.source_kind AND legacy.spreadsheet_id = v.spreadsheet_id
            AND legacy.external_tab_id = '' AND trim(legacy.current_title) = trim(v.current_title)
            AND legacy.mode = 'active' AND legacy.recognized AND legacy.read_status = 'fresh'
            AND previous.started_at < v.started_at AND previous.status = 'ok'
        )))
    JOIN scan_runs older ON older.scan_id = prior.last_seen_scan_id AND older.status = 'ok'
      AND older.started_at < v.started_at
    LEFT JOIN persisted p ON p.source_tab_key = v.source_tab_key AND p.row_number = prior.row_number
    LEFT JOIN test_runs fresh ON fresh.test_run_id = p.test_run_id
    WHERE c.saved::text = v.entry->>'testRows'
      AND prior.source_tab_mode = 'active'
      AND ((prior.status IN ('running','scheduled','needs_review') AND prior.start_date IS NOT NULL)
        OR (prior.status = 'missing_data' AND prior.start_date IS NULL AND prior.video_id = fresh.video_id))
      AND prior.video_id ~ '^[a-zA-Z0-9_-]{11}$' AND prior.row_number > 0
      AND NOT prior.troubles @> '[{"code":"conflicting_video_ids"}]'
      AND (
        (fresh.test_run_id IS NULL AND jsonb_typeof(v.entry->'unparsedRows') = 'array'
          AND NOT (v.entry->'unparsedRows') @> jsonb_build_array(prior.row_number))
        OR (fresh.video_id ~ '^[a-zA-Z0-9_-]{11}$' AND fresh.test_type = prior.test_type
          AND fresh.start_date IS NOT NULL AND fresh.status <> 'missing_data'
          AND NOT fresh.troubles @> '[{"code":"conflicting_video_ids"}]'
          AND (fresh.video_id <> prior.video_id OR (prior.test_type = 'thumbnail'
            AND fresh.start_date IS DISTINCT FROM prior.start_date AND prior.finish_date IS NULL)))
      )
      -- A same-cell correction must still pass correctedTrackerDate. Another
      -- test of that video on a different date isn't evidence of a move.
      AND (fresh.video_id = prior.video_id OR NOT EXISTS (SELECT 1 FROM test_runs moved
        JOIN scan_runs observed ON observed.scan_id = moved.last_seen_scan_id
        WHERE observed.started_at >= v.started_at AND moved.test_type = prior.test_type
          AND moved.test_run_id IS DISTINCT FROM fresh.test_run_id
          AND (moved.video_id = prior.video_id OR moved.test_id = prior.test_id)))
      AND NOT EXISTS (SELECT 1 FROM test_actions a WHERE a.undone_at IS NULL
        AND (a.test_id = prior.test_id OR a.test_run_id = prior.test_run_id))
      AND NOT EXISTS (SELECT 1 FROM finish_events e WHERE e.processing_status = 'matched'
        AND (e.test_id = prior.test_id OR e.test_run_id = prior.test_run_id))
      AND NOT EXISTS (SELECT 1 FROM review_resolutions r WHERE r.target_type = 'test_run'
        AND r.target_id = prior.test_run_id AND r.undone_at IS NULL)
  `;
  return candidates.filter(row => !row.same_video || correctedTrackerDate(row));
}

// This is a read projection: no row, reviewer decision or signal is moved.
export async function shadowedSheetRuns(sql, scanId = "") {
  const rows = await sql`
    SELECT DISTINCT prior.test_run_id
    FROM test_runs prior
    JOIN scan_runs older ON older.scan_id = prior.last_seen_scan_id
    JOIN test_runs fresh ON fresh.spreadsheet_id = prior.spreadsheet_id
      AND fresh.source_kind = prior.source_kind AND fresh.test_type = prior.test_type
      AND fresh.row_number = prior.row_number AND prior.row_number > 0
      AND CASE WHEN fresh.external_tab_id <> '' AND prior.external_tab_id <> ''
        THEN fresh.external_tab_id = prior.external_tab_id
        ELSE trim(fresh.sheet_name) = trim(prior.sheet_name) AND trim(prior.sheet_name) <> '' END
    JOIN scan_runs newer ON newer.scan_id = fresh.last_seen_scan_id
      AND newer.started_at > older.started_at
      AND (newer.status = 'ok' OR (newer.scan_id = ${scanId} AND newer.status = 'running'))
    WHERE prior.source_kind IN ('title','thumbnail') AND prior.spreadsheet_id <> ''
      AND prior.source_tab_mode = 'active' AND fresh.source_tab_mode = 'active'
      AND fresh.status <> 'source_removed' AND prior.status IN ('running','missing_data','scheduled')
      AND prior.finish_date IS NULL AND fresh.start_date IS NOT NULL
      AND (
        (prior.video_id = fresh.video_id AND prior.video_id <> ''
          AND prior.troubles @> '[{"code":"missing_options"}]'::jsonb
          AND prior.options->>'A' <> '' AND fresh.options->>'B' <> ''
          AND fresh.options @> prior.options
          AND (prior.start_date IS NULL OR abs(fresh.start_date - prior.start_date) <= 2))
        OR (fresh.start_date = prior.start_date AND fresh.options = prior.options
          AND prior.options->>'A' <> '' AND prior.options->>'B' <> ''
          AND ((prior.video_id = '' AND fresh.video_id <> ''
                AND prior.troubles @> '[{"code":"missing_video_id"}]'::jsonb)
            OR (prior.video_id <> '' AND fresh.video_id = ''
                AND fresh.troubles @> '[{"code":"conflicting_video_ids"}]'::jsonb)))
      )
      AND NOT EXISTS (SELECT 1 FROM test_actions a WHERE a.undone_at IS NULL
        AND (a.test_id = prior.test_id OR a.test_run_id = prior.test_run_id))
      AND NOT EXISTS (SELECT 1 FROM finish_events e WHERE e.processing_status = 'matched'
        AND (e.test_id = prior.test_id OR e.test_run_id = prior.test_run_id))
      AND NOT EXISTS (SELECT 1 FROM review_resolutions r WHERE r.target_type = 'test_run'
        AND r.target_id = prior.test_run_id AND r.undone_at IS NULL)
    UNION
    -- A legacy name-only read could return another tab's rows. Hide its
    -- copy only when a verified comparison layout and a live twin agree.
    SELECT prior.test_run_id
    FROM source_tabs tab
    JOIN scan_runs scan ON scan.scan_id = tab.last_seen_scan_id
    JOIN test_runs prior ON prior.source_kind = tab.source_kind
      AND prior.spreadsheet_id = tab.spreadsheet_id AND trim(prior.sheet_name) = trim(tab.current_title)
      AND prior.external_tab_id = '' AND prior.source_tab_mode = 'active'
    WHERE tab.source_kind = 'thumbnail' AND tab.mode = 'archive' AND tab.read_status = 'fresh'
      AND (scan.status = 'ok' OR (scan.scan_id = ${scanId} AND scan.status = 'running'))
      AND scan.progress->'counts'->'sheetTabs' @> jsonb_build_array(jsonb_build_object(
        'spreadsheetId',tab.spreadsheet_id, 'title',trim(tab.current_title), 'manualComparison',true,
        'sourceKind',tab.source_kind,'identityVerified',true,'readStatus','fresh'))
      AND prior.content_hash <> '' AND prior.video_id <> ''
      AND NOT EXISTS (SELECT 1 FROM test_actions a WHERE a.undone_at IS NULL
        AND (a.test_id = prior.test_id OR a.test_run_id = prior.test_run_id))
      AND NOT EXISTS (SELECT 1 FROM finish_events e WHERE e.processing_status = 'matched'
        AND (e.test_id = prior.test_id OR e.test_run_id = prior.test_run_id))
      AND NOT EXISTS (SELECT 1 FROM review_resolutions r WHERE r.target_type = 'test_run'
        AND r.target_id = prior.test_run_id AND r.undone_at IS NULL)
      AND EXISTS (SELECT 1 FROM test_runs sibling
        WHERE sibling.spreadsheet_id = prior.spreadsheet_id AND sibling.source_kind = prior.source_kind
          AND trim(sibling.sheet_name) <> trim(prior.sheet_name)
          AND sibling.test_id = prior.test_id AND sibling.content_hash = prior.content_hash
          AND sibling.video_id = prior.video_id AND sibling.test_type = prior.test_type
          AND sibling.source_tab_mode = 'active' AND sibling.status <> 'source_removed')
  `;
  const superseded = await supersededSourceRows(sql, scanId);
  return new Set([...rows, ...superseded].map(row => row.test_run_id));
}

// Identity includes video, type, start date and options. An undated test
// also needs the same source position. Never guess across split identities.
export async function handledThumbnailCandidates(sql) {
  return sql`
    SELECT tr.test_id, tr.content_hash, tr.spreadsheet_id, tr.sheet_name, tr.external_tab_id, tr.row_number,
      (EXISTS (SELECT 1 FROM test_actions a WHERE a.undone_at IS NULL
        AND (a.test_id = tr.test_id OR a.test_run_id = tr.test_run_id))
      OR EXISTS (SELECT 1 FROM review_resolutions r WHERE r.target_type='test_run'
        AND r.target_id = tr.test_run_id AND r.undone_at IS NULL)) AS handled
    FROM test_runs tr
    WHERE tr.source_kind = 'thumbnail' AND tr.test_type = 'thumbnail' AND tr.video_id <> ''
      AND tr.content_hash <> '' AND tr.test_id IS NOT NULL AND tr.status <> 'source_removed'
  `;
}

export function isHandledThumbnail(record, candidates) {
  if (!record.videoId || !record.contentHash) return false;
  const matches = candidates.filter(row => row.content_hash === record.contentHash &&
    row.spreadsheet_id === record.spreadsheetId &&
    (row.external_tab_id && record.externalTabId
      ? row.external_tab_id === String(record.externalTabId)
      : row.sheet_name.trim() === record.sheetName.trim()) &&
    (record.startDate || row.row_number === record.rowNumber));
  return matches.some(row => row.handled) && new Set(matches.map(row => row.test_id)).size === 1;
}
