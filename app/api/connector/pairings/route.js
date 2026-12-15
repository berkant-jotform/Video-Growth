import { requireSensitiveAdmin, auditAdmin, adminError, adminJson } from "@/lib/sensitive-admin.js";
import { createConnectorPairing, pairingStatus } from "@/lib/connector-control.js";
import { badRequest } from "@/lib/http.js";

export const runtime = "nodejs";

export async function GET(request) {
  try {
    await requireSensitiveAdmin(request);
    const pairingId = new URL(request.url).searchParams.get("pairingId") || "";
    if (!pairingId) throw badRequest("Missing pairing ID.");
    const pairing = await pairingStatus(pairingId);
    return pairing
      ? adminJson({ ok: true, pairing })
      : adminJson({ ok: false, error: "Pairing request was not found." }, { status: 404 });
  } catch (error) {
    return adminError(error);
  }
}

export async function POST(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    const body = await request.json().catch(() => ({}));
    const label = String(body.label || "").trim();
    if (!label) throw badRequest("Name this browser, for example BG work Chrome.");
    const pairing = await createConnectorPairing({ label, actorName: session.actorName });
    auditAdmin(session, "pairing.created");
    return adminJson({ ok: true, pairing });
  } catch (error) {
    return adminError(error);
  }
}
