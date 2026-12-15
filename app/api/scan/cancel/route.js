import { requireSession } from "@/lib/auth.js";
import { getSql } from "@/lib/db.js";
import { requestScanCancellation } from "@/lib/repository.js";
import { badRequest, errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const session = await requireSession();
    const body = await request.json().catch(() => ({}));
    const scanId = String(body.scanId || "").trim();
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(scanId)) throw badRequest("A current scan ID is required to stop a scan safely.");
    // Scan IDs and their initiating actor are immutable; never cancel the shared latest scan.
    const sql = getSql();
    const [owner] = await sql`SELECT actor_name FROM scan_runs WHERE scan_id = ${scanId}`;
    if (!owner) return json({ ok: false, error: "Scan not found." }, { status: 404 });
    if (owner.actor_name !== session.actorName) {
      return json({ ok: false, error: "Only the initiating reviewer can stop this scan." }, { status: 403 });
    }
    const result = await requestScanCancellation({
      scanId,
      actorName: session.actorName
    });
    return json({ ok: true, ...result });
  } catch (error) {
    return errorJson(error);
  }
}
