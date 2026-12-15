import { adminError, adminJson, adminStatus, checkAdminOrigin, revokeAdmin, unlockAdmin } from "@/lib/sensitive-admin.js";
import { requireSession } from "@/lib/auth.js";

export const runtime = "nodejs";

export async function GET() {
  try {
    return adminJson(await adminStatus());
  } catch (error) {
    return adminError(error);
  }
}

export async function POST(request) {
  try {
    return await unlockAdmin(request);
  } catch (error) {
    return adminError(error);
  }
}

export async function DELETE(request) {
  try {
    await requireSession();
    checkAdminOrigin(request);
    return await revokeAdmin(adminJson({ ok: true }));
  } catch (error) {
    return adminError(error);
  }
}
