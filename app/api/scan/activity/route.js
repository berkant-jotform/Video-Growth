import { requireSession } from "@/lib/auth.js";
import { scanActivity } from "@/lib/repository.js";
import { scanEntry, studioEntry } from "@/lib/check-activity.mjs";
import { JOB_LEASE_MINUTES, JOB_MAX_QUEUE_MINUTES } from "@/lib/connector-control.js";
import { json } from "@/lib/http.js";
import { getSql } from "@/lib/db.js";

export async function GET() {
  const headers = { "Cache-Control": "private, no-store" };
  try {
    await requireSession();
    const now = Date.now();
    const events = (await scanActivity()).map(row => {
      if (row.scanId) return scanEntry(row, now);
      const expiry = row.status === "queued"
        ? Date.parse(row.attemptCount ? row.updatedAt : row.requestedAt) + JOB_MAX_QUEUE_MINUTES * 60000
        : Date.parse(row.leaseExpiresAt) || Date.parse(row.updatedAt) + JOB_LEASE_MINUTES * 60000;
      const event = studioEntry(row);
      if (!row.completedAt && expiry <= now) {
        event.state = "interrupted";
        event.issues.push({ title:"Browser stopped reporting", fix:"Check the extension connection before starting another scan.", href:"/extension" });
      }
      return event;
    }).sort((a,b)=>Date.parse(b.at)-Date.parse(a.at));
    const sql = getSql();
    const [cases] = await sql`SELECT
      (SELECT count(*)::int FROM finish_verifications WHERE started_at>now()-interval '24 hours' AND status='verified') AS verified,
      (SELECT count(*)::int FROM finish_verifications WHERE status='pending' AND expires_at>now()) AS verifying,
      (SELECT count(*)::int FROM finish_case_actions WHERE created_at>now()-interval '24 hours' AND undone_at IS NULL
        AND action IN ('already_handled','still_running')) AS dismissed,
      (SELECT count(*)::int FROM alert_outbox WHERE status IN ('checking','pending','sending')) AS queued,
      (SELECT count(*)::int FROM alert_outbox WHERE status IN ('uncertain','failed') AND updated_at>now()-interval '24 hours') AS attention`;
    return json({ok:true,events,cases}, {headers});
  } catch (error) {
    const status = error.status === 401 ? 401 : 503;
    return json({ok:false,error:status === 401 ? "Sign in again." : "Activity is temporarily unavailable."}, {status,headers});
  }
}
