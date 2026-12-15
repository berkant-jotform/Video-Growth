import { requireSession } from "@/lib/auth.js";
import { browserDigest } from "@/lib/notifications.js";
import { errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    await requireSession();
    const body = await request.json().catch(() => ({}));
    const digest = await browserDigest(body?.profileId);
    return json({
      ok: true,
      browserNotification: {
        title: digest.subject,
        body: `${digest.summary.total} matching tests. ${digest.summary.confirmedFinished} confirmed finished.`
      },
      digest: { summary: digest.summary }
    });
  } catch (error) {
    return errorJson(error);
  }
}
