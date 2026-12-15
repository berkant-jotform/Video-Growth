import { requireSession } from "@/lib/auth.js";
import { getAppConfig } from "@/lib/config.js";
import { getSql } from "@/lib/db.js";
import { errorJson, json } from "@/lib/http.js";
import { readScheduleStatus } from "../../cron/scan/schedule.mjs";

export const runtime = "nodejs";

export async function GET() {
  try {
    await requireSession();
    const config = await getAppConfig();
    const schedule = await readScheduleStatus(getSql(), config);
    return json({ ok: true, schedule }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorJson(error);
  }
}
