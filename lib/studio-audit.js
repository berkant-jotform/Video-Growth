import { getSql } from "./db.js";
import { AUDIT_DAYS, GRACE_MS, auditSamples, compareAudit } from "./studio-audit.mjs";

// The primary heartbeat commits first. A replay can repair a failed audit
// write, but a later heartbeat cannot refresh the time of an old sample.
export async function recordStudioAudit(connectorId,scan) {
  if (!connectorId || !Array.isArray(scan?.witnesses)) return;
  const samples = auditSamples(scan);
  if (!samples.length) return;
  const sql = getSql();
  const first = samples.filter(s=>s.readable).map(s=>s.at).sort()[0];
  // Separate statements in one transaction: a concurrent first scan waits
  // for the singleton and sees it before inserting its own channel reads.
  const [, , [window]] = await sql.transaction([
    sql`INSERT INTO studio_audit_window (started_at,ends_at)
      SELECT t, t + ${AUDIT_DAYS * 24}::integer * interval '1 hour'
      FROM (SELECT LEAST(NOW(),${first || null}::timestamptz) AS t) AS origin
      WHERE ${Boolean(first)} AND NOT EXISTS (SELECT 1 FROM studio_audit_window)
      ON CONFLICT DO NOTHING`,
    sql`INSERT INTO studio_audit_reads (connector_id,scan_id,samples)
      SELECT ${connectorId},${scan.scanId},${JSON.stringify(samples)}::jsonb
      WHERE NOW() < (SELECT ends_at FROM studio_audit_window)
      ON CONFLICT (connector_id,scan_id) DO NOTHING`,
    sql`SELECT ends_at FROM studio_audit_window`
  ]);
  return {scanId:scan.scanId,endsAt:window?.ends_at || null};
}

export async function getStudioAudit() {
  const sql = getSql();
  const [window] = await sql`SELECT started_at,ends_at,NOW()::text AS as_of FROM studio_audit_window`;
  if (!window) return compareAudit(null);
  const samples = [];
  // Bound each response even when many devices submit the full 200 items.
  let cursor = 0;
  const pageSize = 64;
  for (;;) {
    const rows = await sql`SELECT id,samples FROM studio_audit_reads
      WHERE id > ${cursor} AND received_at <= ${window.as_of}
      ORDER BY id LIMIT ${pageSize}`;
    for (const row of rows) samples.push(...row.samples);
    if (rows.length < pageSize) break;
    cursor = rows.at(-1).id;
  }
  const events = await sql`SELECT channel_id,raw_text,notification_age,observed_at,occurred_at,
      processing_status,test_id,test_run_id,created_at FROM finish_events
    WHERE source IN ('studio_bell','studio_accessibility_label','notification_row','visible_text_block')
      AND channel_id <> '' AND observed_at >= ${window.started_at}::timestamptz - interval '90 days'
      AND created_at <= LEAST(${window.as_of}::timestamptz,${window.ends_at}::timestamptz +
        ${GRACE_MS}::integer * interval '1 millisecond')`;
  return compareAudit(window,samples,events,+new Date(window.as_of));
}
