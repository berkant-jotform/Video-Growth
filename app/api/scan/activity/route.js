import { requireSession } from "@/lib/auth.js";
import { scanActivity } from "@/lib/repository.js";
import { scanEntry, studioEntry } from "@/lib/check-activity.mjs";
import { JOB_LEASE_MINUTES, JOB_MAX_QUEUE_MINUTES } from "@/lib/connector-control.js";
import { json } from "@/lib/http.js";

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
    return json({ok:true,events}, {headers});
  } catch (error) {
    const status = error.status === 401 ? 401 : 503;
    return json({ok:false,error:status === 401 ? "Sign in again." : "Activity is temporarily unavailable."}, {status,headers});
  }
}
