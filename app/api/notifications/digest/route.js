import { requireAdmin } from "@/lib/auth.js";
import { sendDigestBatch } from "@/lib/notifications.js";
import { errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function POST() {
  try {
    await requireAdmin();
    const result = await sendDigestBatch();
    if (!result.ok) return json({
      ...result, error: `Accepted: ${result.sent}. Failed: ${result.failed}. Check sender and destination settings before retrying.`
    }, { status: 502 });
    if (result.status === "no_destinations") {
      return json({ ...result, ok: false, error: "No enabled email or Slack destinations." }, { status: 409 });
    }
    return json(result);
  } catch (error) {
    return errorJson(error);
  }
}
