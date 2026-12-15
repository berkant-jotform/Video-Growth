import { requireSensitiveAdmin, auditAdmin, adminError, adminJson } from "@/lib/sensitive-admin.js";
import { sendDigestBatch } from "@/lib/notifications.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    auditAdmin(session, "digest.requested");
    const result = await sendDigestBatch();
    if (!result.ok) return adminJson({
      ...result, error: `Accepted: ${result.sent}. Failed: ${result.failed}. Check sender and destination settings before retrying.`
    }, { status: 502 });
    if (result.status === "no_destinations") {
      return adminJson({ ...result, ok: false, error: "No enabled email or Slack destinations." }, { status: 409 });
    }
    return adminJson(result);
  } catch (error) {
    return adminError(error);
  }
}
