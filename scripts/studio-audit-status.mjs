import { getSql } from "../lib/db.js";
import { getStudioAudit } from "../lib/studio-audit.js";

// Read only. Don't initialize schema, trigger scans, emit raw notifications
// or print connection errors (which can include the database hostname).
try {
  const sql = getSql();
  const [health] = await sql`
    SELECT version, last_seen_at, last_seen_at < NOW() - interval '3 hours' AS offline,
      (SELECT MAX(completed_at) FROM scan_runs WHERE status='ok') AS last_successful_sheet_scan
    FROM connector_heartbeats ORDER BY last_seen_at DESC LIMIT 1`;
  const { examples, ...report } = await getStudioAudit();
  console.log(JSON.stringify({...report,device:health || null},null,2));
} catch {
  console.error("Verification unavailable. Check database access and the deployed audit schema. No result was inferred.");
  process.exitCode = 1;
}
