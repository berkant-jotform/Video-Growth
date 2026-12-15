import { requireSession } from "@/lib/auth.js";
import { ensureSchema } from "@/lib/db.js";
import { json, errorJson } from "@/lib/http.js";
import { getStudioAudit } from "@/lib/studio-audit.js";

export const runtime = "nodejs";
export async function GET() {
  try {
    await requireSession();
  } catch (error) {
    return errorJson(error);
  }
  const headers = { "Cache-Control": "private, no-store" };
  try {
    await ensureSchema();
    return json({ok:true,...await getStudioAudit()},{headers});
  } catch {
    return json({ok:false,error:"Verification is unavailable. Try again shortly."},{status:503,headers});
  }
}
