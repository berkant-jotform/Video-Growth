import { requireSession } from "@/lib/auth.js";
import { queueStamp } from "@/lib/queue-stamp.js";
import { errorJson, json } from "@/lib/http.js";

export async function GET() {
  try {
    await requireSession();
    return json({ ok:true, stamp:await queueStamp() }, { headers: { "Cache-Control":"private, no-store" } });
  } catch (error) {
    return errorJson(error);
  }
}
