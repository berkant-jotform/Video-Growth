import { requireSensitiveAdmin, auditAdmin, adminError, adminJson } from "@/lib/sensitive-admin.js";
import {
  createConnectorDeviceToken,
  listConnectorDeviceTokens,
  revokeConnectorDeviceToken
} from "@/lib/connector-tokens.js";
import { badRequest } from "@/lib/http.js";

export const runtime = "nodejs";

export async function GET() {
  try {
    await requireSensitiveAdmin();
    return adminJson({ ok: true, tokens: await listConnectorDeviceTokens() });
  } catch (error) {
    return adminError(error);
  }
}

export async function POST(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    const body = await request.json().catch(() => ({}));
    const label = String(body.label || "").trim();
    if (!label) throw badRequest("Enter a browser or teammate name for this extension.");
    const created = await createConnectorDeviceToken({ label, actorName: session.actorName });
    auditAdmin(session, "device.issued");
    return adminJson({ ok: true, token: created });
  } catch (error) {
    return adminError(error);
  }
}

export async function DELETE(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    const body = await request.json().catch(() => ({}));
    const tokenId = String(body.tokenId || "").trim();
    if (!tokenId) throw badRequest("Missing extension token ID.");
    const revoked = await revokeConnectorDeviceToken(tokenId);
    if (!revoked) return adminJson({ ok: false, error: "Extension token was not found or is already revoked." }, { status: 404 });
    auditAdmin(session, "device.revoked");
    return adminJson({ ok: true });
  } catch (error) {
    return adminError(error);
  }
}
