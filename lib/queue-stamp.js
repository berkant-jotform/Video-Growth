import { ensureSchema, getSql } from "./db.js";

// An equality token, not a timestamp. Read BEFORE assembling the queue so a
// concurrent commit can cause an extra refresh but cannot be skipped forever.
export async function queueStamp() {
  await ensureSchema();
  const sql = getSql();
  const [row] = await sql`
    SELECT md5(jsonb_build_array(
      (SELECT max(completed_at) FROM scan_runs),
      (SELECT max(updated_at) FROM test_runs),
      (SELECT max(updated_at) FROM logical_tests),
      (SELECT max(updated_at) FROM channel_registry),
      (SELECT max(created_at) FROM connector_scan_receipts),
      (SELECT max(updated_at) FROM finish_events),
      (SELECT max(recorded_at) FROM finish_repair_audit),
      (SELECT jsonb_build_array(count(*), max(created_at), max(undone_at)) FROM finish_case_actions),
      (SELECT jsonb_build_array(max(started_at),max(completed_at)) FROM finish_verifications),
      (SELECT jsonb_build_array(count(*), max(created_at), max(undone_at)) FROM test_actions),
      (SELECT jsonb_build_array(count(*), max(created_at), max(undone_at)) FROM review_resolutions),
      (SELECT max(updated_at) FROM app_settings),
      (SELECT count(*) FROM connector_heartbeats WHERE last_seen_at > NOW() - INTERVAL '3 hours')
    )::text) AS stamp
  `;
  return row.stamp;
}
