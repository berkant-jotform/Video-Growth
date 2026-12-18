import { getSql } from "./db.js";
import { AUDIT_DAYS, GRACE_MS, auditSamples, compareAudit } from "./studio-audit.mjs";

// The primary heartbeat commits first. A replay can repair a failed audit
// write, but a later heartbeat cannot refresh the time of an old sample.
export async function recordStudioAudit(connectorId,scan,version = "") {
  if (!connectorId || !Array.isArray(scan?.witnesses)) return;
  const samples = auditSamples(scan);
  if (!samples.length) return;
  const sql = getSql();
  const first = samples.filter(s=>s.readable).map(s=>s.at).sort()[0];
  // Separate statements in one transaction: a concurrent first scan waits
  // for the singleton and sees it before inserting its own channel reads.
  const targeted = /^(?:2\.(?:[2-9]|[1-9]\d+)\.|(?:[3-9]|[1-9]\d+)\.)/.test(version);
  const [, , , [window]] = await sql.transaction([
    sql`INSERT INTO studio_audit_window (started_at,ends_at)
      SELECT t, t + ${AUDIT_DAYS * 24}::integer * interval '1 hour'
      FROM (SELECT LEAST(NOW(),${first || null}::timestamptz) AS t) AS origin
      WHERE ${Boolean(first)} AND NOT EXISTS (SELECT 1 FROM studio_audit_window)
      ON CONFLICT DO NOTHING`,
    sql`INSERT INTO studio_audit_releases(release,started_at,ends_at)
      SELECT 'cases-v1',t,t+${AUDIT_DAYS * 24}::integer * interval '1 hour'
      FROM (SELECT LEAST(NOW(),${first || null}::timestamptz) AS t) AS origin
      WHERE ${Boolean(first && targeted)} AND t > NOW()-interval '3 hours'
      ON CONFLICT DO NOTHING`,
    sql`INSERT INTO studio_audit_reads (connector_id,scan_id,samples)
      SELECT ${connectorId},${scan.scanId},${JSON.stringify(samples)}::jsonb
      WHERE NOW() < COALESCE((SELECT ends_at FROM studio_audit_releases WHERE release='cases-v1'),
                             (SELECT ends_at FROM studio_audit_window))
      ON CONFLICT (connector_id,scan_id) DO NOTHING`,
    sql`SELECT COALESCE((SELECT ends_at FROM studio_audit_releases WHERE release='cases-v1'),
                        (SELECT ends_at FROM studio_audit_window)) AS ends_at`
  ]);
  return {scanId:scan.scanId,endsAt:window?.ends_at || null};
}

export async function getStudioAudit() {
  const sql = getSql();
  const [window] = await sql`SELECT started_at,ends_at,NOW()::text AS as_of,release FROM (
      SELECT started_at,ends_at,release FROM studio_audit_releases WHERE release='cases-v1'
      UNION ALL SELECT started_at,ends_at,NULL::text FROM studio_audit_window
    ) windows ORDER BY release NULLS LAST LIMIT 1`;
  if (!window) return compareAudit(null);
  const samples = [];
  // Bound each response even when many devices submit the full 200 items.
  let cursor = 0;
  const pageSize = 64;
  for (;;) {
    const rows = await sql`SELECT id,samples FROM studio_audit_reads
      WHERE id > ${cursor} AND received_at <= ${window.as_of} AND received_at >= ${window.started_at}
      ORDER BY id LIMIT ${pageSize}`;
    for (const row of rows) samples.push(...row.samples);
    if (rows.length < pageSize) break;
    cursor = rows.at(-1).id;
  }
  const observedChannels = [...new Set(samples.filter(sample => sample.items?.length).map(sample => sample.id))];
  const events = observedChannels.length ? await sql`SELECT channel_id,raw_text,notification_age,observed_at,occurred_at,
      processing_status,test_id,test_run_id,created_at FROM finish_events
    WHERE source IN ('studio_bell','studio_accessibility_label','notification_row','visible_text_block')
      AND channel_id = ANY(${observedChannels}::text[]) AND observed_at >= ${window.started_at}::timestamptz - interval '90 days'
      AND created_at <= LEAST(${window.as_of}::timestamptz,${window.ends_at}::timestamptz +
        ${GRACE_MS}::integer * interval '1 millisecond')` : [];
  const report = compareAudit(window,samples,events,+new Date(window.as_of));
  report.release = window.release || "legacy";
  report.checkpoints = [1,7,21].filter(day => report.day >= day);
  return report;
}
