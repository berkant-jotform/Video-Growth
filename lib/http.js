import { NextResponse } from "next/server";
import { DATABASE_QUOTA_MESSAGE, isDatabaseQuotaError } from "./database-availability.mjs";

export function json(data, init = {}) {
  return NextResponse.json(data, init);
}

export function errorJson(error) {
  if (isDatabaseQuotaError(error)) {
    return json({ ok: false, error: DATABASE_QUOTA_MESSAGE, type: "database_quota_exceeded" }, {
      status: 503, headers: { "Cache-Control": "no-store" }
    });
  }
  const status = error?.status || 500;
  return json(
    {
      ok: false,
      error: error?.message || "Unexpected error",
      type: error?.name || "Error",
      ...(error?.activeScan ? { activeScan: error.activeScan } : {})
    },
    { status }
  );
}

export function badRequest(message) {
  const error = new Error(message);
  error.status = 400;
  return error;
}
