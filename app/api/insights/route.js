import { requireSession } from "@/lib/auth.js";
import { listFinishedTests } from "@/lib/insights-data.js";
import { revisionRead } from "@/lib/revision-read.mjs";
import { errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

// Past results change slowly, and every read counts against the Neon transfer limit.
const readTests = revisionRead(listFinishedTests, { ttlMs: 60 * 60000 });

export async function GET() {
  try {
    await requireSession();
    return json({ ok: true, tests: await readTests("finished") }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorJson(error);
  }
}
