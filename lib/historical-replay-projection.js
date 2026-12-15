import { planHistoricalBellReplays } from "./historical-bell-replay.mjs";

// Read-only, so undoing a review or discovering a competing run immediately
// restores the unresolved card. No old result is copied onto a new video.
export async function historicalReplayIds(sql, candidates) {
  if (!candidates.length) return new Set();
  const ids = candidates.map(run => run.testRunId);
  const rows = await sql.query(`
    WITH originals AS MATERIALIZED (
      SELECT video_id, video_title FROM test_runs WHERE test_run_id = ANY($1::text[])
    ), related AS MATERIALIZED (
      SELECT r.* FROM test_runs r
      WHERE r.video_title <> '' AND r.video_title IN (SELECT video_title FROM originals)
    ), evidence AS (
      SELECT r.test_run_id, r.test_id, r.test_type, r.source_kind, r.video_id, r.possible_retest,
        r.video_title AS historical_title, r.first_seen_at AS first_seen,
        r.youtube_channel_id AS verified_channel_id, r.youtube_channel_id,
        a.action_id, a.created_at AS action_at, a.action_id IS NOT NULL AS has_decision,
        e.event_id, e.processing_status, e.video_id AS event_video_id,
        e.source, e.raw_text, e.channel_id, e.observed_at, e.occurred_at,
        e.notification_age, e.notification_url, e.matched_confidence,
        e.matched_confidence ILIKE '%manual%' AS manual,
        e.payload->>'explicitTestType' AS explicit_type, e.payload->>'notificationId' AS notification_id,
        e.payload->>'occurrencePrecision' AS precision_hint,
        e.payload->'youtubeResolution'->>'source' AS search_origin,
        e.payload->'youtubeResolution'->>'title' AS search_title,
        e.payload->>'evidenceVideoId' AS evidence_video_id,
        COUNT(e.event_id) OVER (PARTITION BY r.test_run_id) AS event_count
      FROM test_runs r
      LEFT JOIN test_actions a ON a.test_run_id=r.test_run_id AND a.test_id=r.test_id AND a.undone_at IS NULL
      LEFT JOIN finish_events e ON (
        (e.test_run_id=r.test_run_id AND e.test_id=r.test_id AND e.processing_status='matched' AND e.source<>'metadata')
        OR (a.action_id IS NOT NULL AND e.test_run_id='' AND e.test_id IS NULL
          AND e.channel_id=r.youtube_channel_id AND e.video_id=r.video_id AND e.source='studio_page_status'
          AND e.processing_status='ignored' AND e.matched_confidence='filtered_noise'
          AND e.notification_url='https://studio.youtube.com/video/' || r.video_id || '/edit'
          AND e.observed_at BETWEEN r.first_seen_at AND a.created_at
          AND NOT EXISTS (SELECT 1 FROM review_resolutions rr WHERE rr.target_type='finish_event'
            AND rr.target_id=e.event_id AND rr.undone_at IS NULL))
      )
      WHERE r.test_run_id IN (SELECT test_run_id FROM related)
         OR r.video_id IN (SELECT video_id FROM related WHERE video_id <> '')
    )
    SELECT * FROM evidence
  `, [ids]);
  const candidatesById = new Set(ids);
  return new Set(planHistoricalBellReplays(rows)
    .map(({ source }) => source.test_run_id).filter(id => candidatesById.has(id)));
}
