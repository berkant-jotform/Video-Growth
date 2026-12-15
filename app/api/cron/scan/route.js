import { runScan } from "@/lib/scanner.js";
import { sendDigestBatch } from "@/lib/notifications.js";
import { drainAlerts } from "@/lib/alert-outbox.js";
import { ensureSchema, getSql } from "@/lib/db.js";
import { json } from "@/lib/http.js";
import { scheduledDigest } from "./schedule.mjs";

export const runtime = "nodejs";
export const maxDuration = 300;
export const dynamic = "force-dynamic";

export async function GET(request) {
  try {
    const secret = process.env.CRON_SECRET || "";
    if (!secret.trim()) {
      return json({ ok: false, error: "CRON_SECRET is not configured." }, { status: 503 });
    }
    const auth = request.headers.get("authorization") || "";
    if (auth !== `Bearer ${secret}`) {
      return json({ ok: false, error: "Unauthorized cron request." }, { status: 401 });
    }
    await ensureSchema();
    const result = await scheduledDigest({ sql: getSql(), runScan, sendDigestBatch, drainAlerts });
    return json(result, { status: result.ok ? 200 : 502, headers: { "Cache-Control": "no-store" } });
  } catch {
    return json({ ok: false, error: "Scheduled scan receipt unavailable." }, { status: 503 });
  }
}
