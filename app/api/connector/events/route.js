import { requireConnector } from "@/lib/connector-auth.js";
import { dispatchAlerts } from "@/lib/dispatch-alerts.js";
import { badRequest, json, errorJson } from "@/lib/http.js";
import { recordConnectorEvents, recordDiagnosticLog } from "@/lib/repository.js";
import { expandConnectorEventInputs } from "@/lib/finish-events.mjs";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request) {
  const started = Date.now();
  try {
    const connectorConfig = await requireConnector(request);
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw badRequest("Invalid event batch.");
    if (body.testTypeScope && !["title", "thumbnail", "all"].includes(body.testTypeScope)) throw badRequest("Invalid event type scope.");
    if (body.channelScope != null && (!Array.isArray(body.channelScope) ||
        body.channelScope.some(c => typeof c !== "string" || !c.trim()))) throw badRequest("Invalid event channel scope.");
    const connectorId = connectorConfig.connectorDevice?.connectorId || body.connectorId || "";
    const rawEvents = Array.isArray(body.events) ? body.events : body.event ? [body.event] : [];
    if (rawEvents.some(event => !event || typeof event !== "object" || Array.isArray(event))) throw badRequest("Invalid connector event.");
    // Preserve transport order even when one DOM node contains multiple messages.
    const groups = rawEvents.map(input => expandConnectorEventInputs([input]));
    const events = groups.flat();
    if (!events.length) {
      const error = new Error("No connector events were provided.");
      error.status = 400;
      throw error;
    }
    const results = await recordConnectorEvents({
      events,
      actorName: body.actorName || body.reviewerInitials || "",
      connectorId,
      source: body.source || "studio_bell",
      youtubeApiKey: connectorConfig.youtubeApiKey,
      channelScope: body.channelScope || [],
      testTypeScope: body.testTypeScope || "all"
    });
    await recordDiagnosticLog({
      category: "connector_events",
      severity: results.some((item) => item.processingStatus === "matched") ? "info" : "warning",
      message: "Connector events received",
      actorName: body.actorName || body.reviewerInitials || "",
      context: {
        connectorId,
        startedAt: new Date(started).toISOString(),
        durationMs: Date.now() - started,
        source: body.source || "studio_bell",
        received: rawEvents.length,
        expanded: events.length,
        matched: results.filter((item) => item.processingStatus === "matched").length,
        unmatched: results.filter((item) => item.processingStatus === "unmatched").length,
        ignored: results.filter((item) => item.processingStatus === "ignored").length,
        youtubeResolved: results.filter((item) => item.youtubeResolved).length,
        previews: events.slice(0, 5).map((event) => ({
          videoId: event.videoId || "",
          channel: event.channel || "",
          videoTitle: event.videoTitle || "",
          rawText: String(event.rawText || "").slice(0, 240)
        }))
      }
    }).catch(() => {}); // An unavailable diagnostic sink must not undo delivery acknowledgements.
    let offset = 0;
    const acknowledgements = groups.map(group => {
      const replies = results.slice(offset, offset += group.length);
      if (results.length !== events.length || !replies.length || replies.some(r =>
        !["matched", "unmatched", "duplicate", "ignored"].includes(r?.processingStatus) ||
        (r.processingStatus !== "ignored" && !r.eventId))) {
        return { processingStatus: "deferred" };
      }
      // The worker caches a whole DOM node on success. Keep a scoped-out
      // sibling eligible for a later, wider capture without resending forever.
      return replies.find(r => r.processingStatus === "ignored" && r.matchedConfidence === "out_of_selected_scope") ||
        replies.find(r => r.processingStatus === "matched") ||
        replies.find(r => r.processingStatus === "unmatched") ||
        replies.find(r => r.processingStatus === "duplicate") || replies[0];
    });
    dispatchAlerts();
    return json({
      ok: true,
      received: events.length,
      rawReceived: rawEvents.length,
      matched: results.filter((item) => item.processingStatus === "matched").length,
      unmatched: results.filter((item) => item.processingStatus === "unmatched").length,
      ignored: results.filter((item) => item.processingStatus === "ignored").length,
      youtubeResolved: results.filter((item) => item.youtubeResolved).length,
      results: acknowledgements
    });
  } catch (error) {
    if (error.status !== 401) await recordDiagnosticLog({
      category: "connector_events",
      severity: "error",
      message: "Connector events failed",
      context: { error: error.message }
    }).catch(() => {});
    return errorJson(error);
  }
}
