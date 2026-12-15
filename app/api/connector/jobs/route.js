import { requireSession } from "@/lib/auth.js";
import { getAppConfig } from "@/lib/config.js";
import {
  createConnectorScanJob,
  getConnectorScanJob,
  listConnectorScanJobs,
  requestConnectorScanJobCancellation
} from "@/lib/connector-control.js";
import { badRequest, errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function GET(request) {
  try {
    await requireSession();
    const params = new URL(request.url).searchParams;
    const jobId = params.get("jobId") || "";
    if (jobId) {
      const job = await getConnectorScanJob(jobId);
      return job
        ? json({ ok: true, job }, { headers: { "Cache-Control": "private, no-store" } })
        : json({ ok: false, error: "Extension check was not found." }, { status: 404 });
    }
    const jobs = await listConnectorScanJobs({ limit: params.get("limit") || 20 });
    return json({ ok: true, jobs }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorJson(error);
  }
}

export async function POST(request) {
  try {
    const session = await requireSession();
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Invalid browser check.");
    const channels = Array.isArray(body.channels) ? body.channels : String(body.channels || "").split(/[\n,]/);
    const selected = channels.map(value => String(value).trim()).filter(Boolean);
    if (selected.length > 30 || selected.some(channel => channel.length > 120)) throw badRequest("Invalid channel scope.");
    if (body.testType && !["title", "thumbnail", "all"].includes(body.testType)) throw badRequest("Invalid test type.");
    const scope = selected.length ? selected : (await getAppConfig()).connectorChannels || [];
    if (scope.length > 30) throw badRequest("Select at most 30 channels per check.");
    const job = await createConnectorScanJob({
      actorName: session.actorName,
      targetConnectorId: body.targetConnectorId || "",
      channels: scope,
      testType: body.testType || "all",
      mode: body.mode || "notifications"
    });
    return json({ ok: true, job });
  } catch (error) {
    return errorJson(error);
  }
}

export async function DELETE(request) {
  try {
    const session = await requireSession();
    const body = await request.json().catch(() => ({}));
    if (!body.jobId) throw badRequest("Missing extension check ID.");
    const job = await requestConnectorScanJobCancellation(body.jobId, session.actorName);
    return job
      ? json({ ok: true, job })
      : json({ ok: false, error: "Extension check was not found." }, { status: 404 });
  } catch (error) {
    return errorJson(error);
  }
}
