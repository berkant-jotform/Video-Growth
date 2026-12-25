import { requireSession } from "@/lib/auth.js";
import { listNotLive } from "@/lib/not-live.js";
import { revisionRead } from "@/lib/revision-read.mjs";
import { errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

// Every page asks for this count, and titles change only with a scan.
const readNotLive = revisionRead(listNotLive, { ttlMs: 10 * 60000 });

export async function GET() {
  try {
    await requireSession();
    return json({ ok: true, actionIds: await readNotLive("current") }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorJson(error);
  }
}
