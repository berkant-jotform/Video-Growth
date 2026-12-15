import { requireSession } from "@/lib/auth.js";
import { getSql } from "@/lib/db.js";
import { badRequest, errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function GET(request) {
  try {
    await requireSession();
    const scanId = new URL(request.url).searchParams.get("scanId") || "";
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(scanId)) throw badRequest("Invalid scan ID.");
    // Poll only the requested row. Do not run schema recovery or load device diagnostics.
    const sql = getSql();
    const [row] = await sql`
      SELECT scan_id, started_at, completed_at, status, progress
      FROM scan_runs WHERE scan_id = ${scanId}
    `;
    const headers = { "Cache-Control": "private, no-store" };
    if (!row) return json({ ok: false, error: "Scan not found." }, { status: 404, headers });
    const { stage, label, detail, percent, steps, updatedAt } = row.progress || {};
    const numeric = (values) => Object.fromEntries(Object.entries(values || {}).filter(([, value]) => Number.isFinite(value)));
    const counts = numeric(row.progress?.counts);
    if (row.progress?.counts?.timings) counts.timings = numeric(row.progress.counts.timings);
    return json({
      ok: true,
      revision: row.completed_at || updatedAt || row.started_at,
      scan: {
        scanId: row.scan_id,
        status: row.status,
        startedAt: row.started_at,
        completedAt: row.completed_at,
        progress: { stage, label, detail, percent, counts, steps, updatedAt }
      }
    }, { headers });
  } catch (error) {
    return errorJson(error);
  }
}
