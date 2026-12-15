// Only supersede incomplete observations at the same physical source cell.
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
  `;
  return new Set(rows.map(row => row.test_run_id));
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
