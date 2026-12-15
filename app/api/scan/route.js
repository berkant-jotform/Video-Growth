import { requireSession } from "@/lib/auth.js";
import { runScan } from "@/lib/scanner.js";
import { dispatchAlerts } from "@/lib/dispatch-alerts.js";
import { badRequest, errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const session = await requireSession();
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Invalid scan request.");
    if (body.scanId && !/^[A-Za-z0-9_-]{8,80}$/.test(body.scanId)) throw badRequest("Invalid scan ID.");
    if (body.testType && !["all", "title", "thumbnail"].includes(body.testType)) throw badRequest("Invalid test type.");
    if (body.channels != null && (!Array.isArray(body.channels) ||
        body.channels.some(channel => typeof channel !== "string" || !channel.trim()))) throw badRequest("Invalid channel scope.");
    if ("refreshThumbnails" in body && typeof body.refreshThumbnails !== "boolean") throw badRequest("Invalid refresh option.");
    const result = await runScan({
      actorName: session.actorName,
      scanId: body.scanId || "",
      channel: body.channel || "all",
      channels: Array.isArray(body.channels) ? body.channels : [],
      testType: body.testType || "all",
      refreshThumbnails: Boolean(body.refreshThumbnails)
    });
    dispatchAlerts();
    return json(result);
  } catch (error) {
    return errorJson(error);
  }
}
