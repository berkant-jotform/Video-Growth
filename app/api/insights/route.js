import { requireSession } from "@/lib/auth.js";
import { readFinishedTests } from "@/lib/insights-data.js";
import { errorJson, json } from "@/lib/http.js";

export const runtime = "nodejs";

export async function GET() {
  try {
    await requireSession();
    return json({ ok: true, tests: await readFinishedTests("finished") }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorJson(error);
  }
}
