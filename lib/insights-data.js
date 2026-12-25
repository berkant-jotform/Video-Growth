import { ensureSchema, fromJson, getSql } from "@/lib/db.js";
import { sharesByOption } from "./option-titles.mjs";
import { revisionRead } from "./revision-read.mjs";

// Past results change slowly, and every read counts against the Neon transfer limit.
export const readFinishedTests = revisionRead(listFinishedTests, { ttlMs: 60 * 60000 });

// One compact row per finished test. Copies of a test in several tabs share its test_id.
export async function listFinishedTests() {
  await ensureSchema();
  const rows = await getSql()`
    SELECT DISTINCT ON (COALESCE(tr.test_id, tr.test_run_id))
      COALESCE(tr.test_id, tr.test_run_id) AS id, tr.video_id, tr.channel, tr.test_type,
      TO_CHAR(COALESCE(tr.finish_date, tr.start_date + 14), 'YYYY-MM-DD') AS finished,
      COALESCE(NULLIF(lt.result, 'unknown'), NULLIF(tr.result, ''), 'unknown') AS result,
      CASE WHEN tr.watch_time_share <> '{}'::jsonb OR report.shares IS NOT NULL THEN tr.options END AS options,
      tr.watch_time_share AS shares, report.shares AS report_shares
    FROM test_runs tr
    LEFT JOIN logical_tests lt ON lt.test_id = tr.test_id
    LEFT JOIN LATERAL (
      SELECT payload->'reportShares' AS shares FROM finish_events
      WHERE test_id = tr.test_id AND processing_status = 'matched' AND payload->'reportShares' IS NOT NULL
      ORDER BY observed_at DESC LIMIT 1
    ) report ON true
    WHERE tr.source_kind IN ('title', 'thumbnail') AND tr.status <> 'source_removed'
      AND (tr.status IN ('sheet_marked_done', 'result_logged', 'winner_found', 'no_clear')
        OR lt.result IN ('winner', 'performed_same', 'inconclusive'))
    ORDER BY COALESCE(tr.test_id, tr.test_run_id), (tr.watch_time_share->>'A' IS NOT NULL) DESC, tr.updated_at DESC
  `;
  return rows.map(row => {
    const options = fromJson(row.options, {});
    const sheet = Object.fromEntries(Object.entries(fromJson(row.shares, {})).filter(([, share]) => Number.isFinite(share)));
    return {
      id: row.id, videoId: row.video_id, channel: row.channel, testType: row.test_type, finished: row.finished || "", result: row.result, options,
      shares: Object.keys(sheet).length ? sheet
        : sharesByOption(fromJson(row.report_shares, null), { options, testType: row.test_type }) || {}
    };
  });
}
