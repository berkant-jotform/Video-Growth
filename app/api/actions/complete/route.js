import { requireSession } from "@/lib/auth.js";
import { completeTestRun, resolveReviewItem } from "@/lib/repository.js";
import { normalizeReviewDecision } from "@/lib/review-outcomes.mjs";
import { badRequest, errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

const ALLOWED_ACTIONS = new Set(["A", "B", "C", "NO_CLEAR", "KEPT_CURRENT", "RETEST_LATER", "SKIP"]);

export async function POST(request) {
  try {
    const session = await requireSession();
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw badRequest("Invalid decision.");
    for (const key of ["retestConfirmed", "replacePrevious"]) {
      if (key in body && typeof body[key] !== "boolean") throw badRequest(`Invalid ${key}.`);
    }
    for (const key of ["expectedActionId", "operationId", "note"]) {
      if (key in body && typeof body[key] !== "string") throw badRequest(`Invalid ${key}.`);
    }
    const options = {
      expectedActionId: body.expectedActionId?.trim() || "",
      operationId: body.operationId?.trim() || "",
      replacePrevious: body.replacePrevious === true,
      retestConfirmed: body.retestConfirmed === true
    };
    const testRunId = String(body.testRunId || "").trim();
    const { action, note } = normalizeReviewDecision(body.action, body.note);
    if (!testRunId) throw badRequest("Missing testRunId.");
    if (!ALLOWED_ACTIONS.has(action)) throw badRequest("Unsupported action.");
    if (testRunId.startsWith("finish_event:")) {
      const eventId = testRunId.slice("finish_event:".length);
      if (!eventId) throw badRequest("Missing finish event id.");
      const resolution = await resolveReviewItem({
        targetType: "finish_event",
        targetId: eventId,
        action,
        actorName: session.actorName,
        note,
        metadata: { source: "unregistered_finish_signal", testRunId },
        ...options
      });
      const { undoToken, ...summary } = resolution;
      return json({
        ok: true, ...summary, undoToken, actionId: "",
        test: {
          testRunId, finishEventId: eventId, unregistered: true, latestAction: action,
          latestActionId: summary.currentActionId, resolution: summary,
          queueStatus: summary.conflict ? "action_conflict" : "done"
        }
      });
    }
    const result = await completeTestRun({
      testRunId,
      action,
      actorName: session.actorName,
      note,
      ...options
    });
    return json({
      ok: true,
      test: result.test,
      actionId: result.actionId,
      resolutionId: "",
      duplicate: result.duplicate,
      corrected: result.corrected,
      undoToken: result.undoToken,
      conflict: result.conflict,
      currentActionId: result.currentActionId
    });
  } catch (error) {
    return errorJson(error);
  }
}
