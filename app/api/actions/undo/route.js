import { requireSession } from "@/lib/auth.js";
import { undoReviewResolution, undoTestAction } from "@/lib/repository.js";
import { badRequest, errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const session = await requireSession();
    const body = await request.json().catch(() => null);
    if (!body || typeof body !== "object") throw badRequest("Invalid undo request.");
    const actionId = String(body.actionId || "").trim();
    const resolutionId = String(body.resolutionId || "").trim();
    if (Boolean(actionId) === Boolean(resolutionId)) throw badRequest("Specify one actionId or resolutionId.");
    const undoToken = typeof body.undoToken === "string" ? body.undoToken : "";
    if (!undoToken) throw badRequest("Missing undo token.");
    if (resolutionId.startsWith("case:")) {
      const { undoCase } = await import("@/lib/case-actions.js");
      return json({ok:true,...await undoCase({resolutionId,undoToken,actorName:session.actorName})});
    }
    const result = resolutionId
      ? await undoReviewResolution({ resolutionId, actorName: session.actorName, undoToken })
      : await undoTestAction({ actionId, actorName: session.actorName, undoToken });
    return json({
      ok: true, ...result,
      testRunId: result.targetType === "finish_event" ? `finish_event:${result.targetId}` : result.testRunId || result.targetId
    });
  } catch (error) {
    return errorJson(error);
  }
}
