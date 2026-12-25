import { ensureSchema, fromJson, getSql } from "@/lib/db.js";
import { liveCheck } from "./option-titles.mjs";

// Chosen titles YouTube does not show, by the same rule as History.
// SQL drops exact matches first, so a normal day reads almost nothing.
export async function listNotLive() {
  await ensureSchema();
  const rows = await getSql()`
    WITH choice AS (
      SELECT DISTINCT ON (COALESCE(a.test_id, source.test_id, a.test_run_id)) a.*
      FROM test_actions a JOIN test_runs source ON source.test_run_id = a.test_run_id
      WHERE a.undone_at IS NULL
      ORDER BY COALESCE(a.test_id, source.test_id, a.test_run_id), a.created_at DESC, a.action_id DESC
    )
    SELECT c.action_id, c.action, c.created_at, tr.test_type, tr.options, tr.current_youtube_title, tr.troubles,
      seen.started_at AS checked_at,
      EXISTS (SELECT 1 FROM test_runs later WHERE later.video_id = tr.video_id AND tr.video_id <> ''
        AND later.test_type = tr.test_type AND later.test_id IS DISTINCT FROM tr.test_id
        AND later.start_date > tr.start_date AND later.status <> 'source_removed') AS retested
    FROM choice c
    JOIN test_runs tr ON tr.test_run_id = c.test_run_id
    JOIN scan_runs seen ON seen.scan_id = tr.last_seen_scan_id
    WHERE c.action IN ('A', 'B', 'C') AND tr.test_type = 'title' AND seen.started_at > c.created_at
      AND tr.current_youtube_title <> '' AND tr.options->>c.action <> tr.current_youtube_title
  `;
  return rows.filter(row => liveCheck({
    testType: row.test_type, options: fromJson(row.options, {}), currentYoutubeTitle: row.current_youtube_title,
    troubles: fromJson(row.troubles, []), checkedAt: row.checked_at, retested: row.retested,
    action: { action: row.action, status: "current", createdAt: row.created_at }
  })?.state === "not_live").map(row => row.action_id);
}
