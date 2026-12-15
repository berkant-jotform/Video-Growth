import { requireSensitiveAdmin, auditAdmin, adminError, adminJson } from "@/lib/sensitive-admin.js";
import { browserDigest } from "@/lib/notifications.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    const body = await request.json().catch(() => ({}));
    auditAdmin(session, "notification.preview");
    const digest = await browserDigest(body?.profileId);
    return adminJson({
      ok: true,
      browserNotification: {
        title: digest.subject,
        body: `${digest.summary.total} matching tests. ${digest.summary.confirmedFinished} confirmed finished.`
      },
      digest: { summary: digest.summary }
    });
  } catch (error) {
    return adminError(error);
  }
}
