import { NextResponse } from "next/server";
import {
  createSessionToken,
  loginMode,
  parseSessionToken,
  setSessionCookie,
  verifyPassword
} from "@/lib/auth.js";
import { badRequest, errorJson } from "@/lib/http.js";

export const runtime = "nodejs";

export async function POST(request) {
  try {
    const body = await request.json().catch(() => null);
    const password = typeof body?.password === "string" ? body.password : "";
    const actorName = typeof body?.actorName === "string" ? body.actorName.trim() : "";
    if (!actorName) throw badRequest("Enter your name or initials.");
    const mode = loginMode();
    if (mode === "shared" && !verifyPassword(password)) {
      return NextResponse.json({ ok: false, error: "Wrong password." }, { status: 401 });
    }
    const token = createSessionToken({ actorName, password });
    const response = NextResponse.json({ ok: true, actorName: parseSessionToken(token).actorName, mode },
      { headers: { "Cache-Control": "no-store" } });
    setSessionCookie(response, token);
    return response;
  } catch (error) {
    return errorJson(error);
  }
}
