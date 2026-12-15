import { NextResponse } from "next/server";
import { clearSessionCookie } from "@/lib/auth.js";
import { revokeAdmin } from "@/lib/sensitive-admin.js";

export const runtime = "nodejs";

export async function POST() {
  const response = NextResponse.json({ ok: true });
  // Clear both browser cookies even if the database is temporarily unavailable.
  await revokeAdmin(response).catch(() => console.warn("Administrator session revocation unavailable."));
  clearSessionCookie(response);
  return response;
}
