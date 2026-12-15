import crypto from "node:crypto";
import { cookies } from "next/headers";
import { readSession, requireSession, SESSION_COOKIE } from "./auth.js";
import { databaseConfigured, ensureSchema, getSql } from "./db.js";
import { json } from "./http.js";

const COOKIE = "ytab_admin";
const TTL = 15 * 60;
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const denied = (status, message) => Object.assign(new Error(message), { status });

async function keyHash() {
  let value = process.env.APP_ADMIN_KEY_HASH || "";
  // Only a database owner can provision this entry. Never permit a fallback
  // for team deployments or an invalid, explicitly configured environment key.
  if (!value && !process.env.APP_TEAM_ALLOWLIST && databaseConfigured()) {
    await ensureSchema();
    const [owner] = await getSql()`SELECT value FROM app_settings WHERE key='admin:owner-key:v1'`;
    value = owner?.value || "";
  }
  if (!/^[a-f0-9]{64}$/.test(value) || value === process.env.APP_SHARED_PASSWORD_HASH ||
      process.env.APP_TEAM_ALLOWLIST?.includes(value)) return "";
  return value;
}

function teamAdmin(session) {
  return session?.accessMode === "team" && session.verified === true && session.role === "admin";
}

// One current grant per sign-in, including when two tabs unlock concurrently.
function grantId(store) {
  return "admin:grant:" + hash(store.get(SESSION_COOKIE)?.value || "");
}

function binding(token, expected) {
  return hash(JSON.stringify(["admin-v1", expected, process.env.APP_SHARED_PASSWORD_HASH, token]));
}

async function grantExpiry() {
  const store = await cookies();
  const token = store.get(COOKIE)?.value;
  if (!token || !/^[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const expected = await keyHash();
  if (!expected || !databaseConfigured()) return null;
  const sql = getSql();
  const [row] = await sql`
    SELECT updated_at + interval '15 minutes' AS expires
    FROM app_settings WHERE key = ${grantId(store)} AND value = ${binding(token,expected)}
      AND updated_at > NOW() - interval '15 minutes'
  `;
  return row ? new Date(row.expires).toISOString() : null;
}

// Never trust a role, actor name or session argument supplied by a caller.
export async function hasSensitiveAdmin() {
  const session = await readSession();
  return Boolean(session && (teamAdmin(session) || await grantExpiry()));
}

export function checkAdminOrigin(request) {
  const site = request?.headers?.get("sec-fetch-site");
  const origin = request?.headers?.get("origin");
  if ((site && site !== "same-origin" && site !== "none") ||
      (origin && origin !== new URL(request.url).origin)) {
    throw denied(403, "Same-origin request required.");
  }
}

export async function requireSensitiveAdmin(request) {
  const session = await requireSession();
  checkAdminOrigin(request);
  if (!teamAdmin(session) && !await grantExpiry()) {
    throw denied(403, "Administrator access required. Unlock in Settings.");
  }
  return session;
}

export async function adminStatus() {
  const session = await requireSession();
  const verified = teamAdmin(session);
  const expiresAt = verified ? null : await grantExpiry();
  return { ok: true, teamAdmin: verified, configured: verified || Boolean(await keyHash() && databaseConfigured()),
    unlocked: verified || Boolean(expiresAt), expiresAt };
}

export function adminJson(body, init = {}) {
  return json(body, { ...init, headers: { ...init.headers, "Cache-Control": "private, no-store" } });
}

// Provider, validation and SQL exceptions can contain credentials and recipients.
export function adminError(error) {
  const status = [400, 401, 403, 404, 409, 413, 429, 503].includes(error?.status) ? error.status : 500;
  const message = {
    400: "Check the submitted values and try again.", 401: "Sign in again.",
    403: "Administrator access required. Check your key or unlock in Settings.",
    404: "The requested item was not found.", 409: "The settings changed. Reload and try again.",
    413: "The upload is too large.", 429: "Too many attempts. Try again in one minute.",
    503: "Administrator service unavailable. Check the server configuration."
  }[status] || "The administrator request could not be completed.";
  return adminJson({ ok: false, error: message }, { status });
}

// Only constant event names and pseudonymous actor references go to server logs.
export function auditAdmin(session, event) {
  console.info(JSON.stringify({ category: "sensitive-admin", event, at: new Date().toISOString(),
    via: teamAdmin(session) ? "team" : "key", actor: hash(session.actorName).slice(0, 16) }));
}

function setGrant(response, token) {
  response.cookies.set(COOKIE, token, { httpOnly: true, sameSite: "strict",
    secure: process.env.NODE_ENV === "production", path: "/", maxAge: token ? TTL : 0 });
  return response;
}

export async function revokeAdmin(response) {
  const store = await cookies();
  const token = store.get(COOKIE)?.value;
  const id = grantId(store);
  setGrant(response, "");
  if (token && databaseConfigured()) {
    const sql = getSql();
    await sql`DELETE FROM app_settings WHERE key = ${id}`;
  }
  return response;
}

export async function unlockAdmin(request) {
  const session = await requireSession();
  checkAdminOrigin(request);
  if (teamAdmin(session)) return adminJson(await adminStatus());
  const expected = await keyHash();
  if (!expected || !databaseConfigured()) throw denied(503, "Not configured");
  if (!request.headers.get("content-type")?.startsWith("application/json")) throw denied(400, "JSON required");
  await ensureSchema();
  const sql = getSql();
  // One atomic, bounded bucket across instances. Changing initials cannot reset it.
  const attempts = await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES ('admin:attempts', '1', NOW())
    ON CONFLICT (key) DO UPDATE SET
      value = CASE WHEN app_settings.updated_at <= NOW() - interval '1 minute' THEN '1'
                   ELSE (app_settings.value::integer + 1)::text END,
      updated_at = CASE WHEN app_settings.updated_at <= NOW() - interval '1 minute'
                        THEN NOW() ELSE app_settings.updated_at END
    WHERE app_settings.updated_at <= NOW() - interval '1 minute' OR app_settings.value::integer < 10
    RETURNING key
  `;
  if (!attempts.length) throw denied(429, "Too many attempts");
  const body = await request.json().catch(() => null);
  const key = typeof body?.key === "string" ? body.key : "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(key) ||
      !crypto.timingSafeEqual(Buffer.from(hash(key)), Buffer.from(expected))) {
    auditAdmin(session, "unlock.denied");
    throw denied(403, "Invalid key");
  }
  const store = await cookies();
  const token = crypto.randomBytes(32).toString("base64url");
  await sql`DELETE FROM app_settings WHERE key LIKE 'admin:grant:%'
    AND updated_at <= NOW() - interval '15 minutes'`;
  const [grant] = await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES (${grantId(store)}, ${binding(token,expected)}, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    RETURNING updated_at + interval '15 minutes' AS expires
  `;
  auditAdmin(session, "unlock.granted");
  return setGrant(adminJson({ ok: true, unlocked: true, teamAdmin: false, configured: true,
    expiresAt: new Date(grant.expires).toISOString() }), token);
}
