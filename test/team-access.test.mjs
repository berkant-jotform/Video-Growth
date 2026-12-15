import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const source = async (file) => readFile(new URL("../" + file, import.meta.url), "utf8");
const sessionSource = await source("lib/session-token.mjs");
const authSource = await source("lib/auth.js");
const sensitiveSource = await source("lib/sensitive-admin.js");
const loginSource = await source("app/api/access/login/route.js");
const hash = (value) => crypto.createHash("sha256").update(value).digest("hex");
const adminKey = "A".repeat(43);
const reviewerKey = "R".repeat(43);
const admin = { actorName: "Team Lead", role: "admin", keyHash: hash(adminKey) };
const reviewer = { actorName: "Writer", role: "reviewer", keyHash: hash(reviewerKey) };
const config = (users = [admin, reviewer]) => ({
  APP_TEAM_ALLOWLIST: JSON.stringify(users), SESSION_SECRET: "test-only-signing-secret-for-fixtures",
  APP_SHARED_PASSWORD_HASH: hash("legacy")
});

// Load the real modules in an isolated process facade. No environment or network access.
function fixture(env) {
  const context = vm.createContext({
    process: { env }, crypto, Buffer, cookie: "", MaxAge: 0,
    cookies: async () => ({ get: () => ({ value: context.cookie }) }),
    NextResponse: { json: (body, init) => ({
      body, status: init?.status || 200, cookies: { set: (_, value, options) => {
        context.cookie = value;
        context.MaxAge = options.maxAge;
      } }
    }) },
    badRequest: (message) => Object.assign(new Error(message), { status: 400 }),
    errorJson: (error) => ({ status: error.status || 500, error: error.message })
  });
  function evaluate(code) {
    return vm.runInContext(code.replace(/^import [^;]+;/gm, "").replace(/^export \{[^;]+;/gm, "").replace(/^export /gm, ""), context);
  }
  function loadModule(code, names) {
    const exports = evaluate("(() => {\n" + code + "\n return {" + names + "}; })()");
    Object.assign(context, exports);
  }
  loadModule(sessionSource, "createSessionToken, parseSessionToken, loginMode, verifyPassword, TEAM_SESSION_SECONDS");
  context.json = context.NextResponse.json;
  loadModule(authSource, "requireSession, requireAdmin, setSessionCookie");
  loadModule(sensitiveSource, "requireSensitiveAdmin, adminError, adminJson");
  loadModule(loginSource, "POST");
  return {
    context, evaluate,
    login: (actorName, password, extra = {}) => context.POST({ json: async () => ({ actorName, password, ...extra }) })
  };
}

test("team credentials bind canonical identity, ignore claimed roles and never use the shared password", async () => {
  const { context, login } = fixture(config());
  const unknown = await login("unknown", reviewerKey);
  const wrong = await login("Writer", adminKey);
  assert.equal(wrong.status, 401);
  assert.equal(unknown.error, wrong.error);
  assert.equal((await login("Team Lead", "legacy")).status, 401);
  assert.equal((await login("Writer", "")).status, 401);
  const response = await login(" writer ", reviewerKey, { verified: true, role: "admin" });
  assert.equal(response.status, 200);
  assert.equal(response.body.actorName, "Writer");
  const session = await context.requireSession();
  assert.equal(session.role, "reviewer");
  assert.equal(session.verified, true);
  assert.equal(context.MaxAge, 43200);
  await assert.rejects(context.requireAdmin(), { status: 403 });
  const raw = Buffer.from(context.cookie.split(".")[0], "base64url").toString();
  for (const value of [raw, JSON.stringify(response.body), JSON.stringify(session)]) {
    assert.ok(!value.includes(reviewerKey) && !value.includes(reviewer.keyHash));
  }
  await login("Team Lead", adminKey);
  assert.equal((await context.requireAdmin()).role, "admin");
});

test("team roles are revalidated, and legacy, edited, revoked and rotated sessions fail", async () => {
  const env = config();
  const { context, login } = fixture(env);
  await login("Writer", reviewerKey);
  const token = context.cookie;
  const [body, mac] = token.split(".");
  const payload = JSON.parse(Buffer.from(body, "base64url"));
  const edited = Buffer.from(JSON.stringify({ ...payload, actorName: "Team Lead", role: "admin" })).toString("base64url");
  assert.equal(context.parseSessionToken(edited + "." + mac), null);
  for (const users of [
    [admin], [admin, { ...reviewer, role: "admin" }], [admin, { ...reviewer, keyHash: hash("rotated") }]
  ]) {
    env.APP_TEAM_ALLOWLIST = JSON.stringify(users);
    assert.equal(context.parseSessionToken(token), null);
  }
  delete env.APP_TEAM_ALLOWLIST;
  assert.equal(context.parseSessionToken(token), null);
  const signed = context.createSessionToken({ actorName: "Team Lead" });
  Object.assign(env, config());
  assert.equal(context.parseSessionToken(signed), null);
  const unsigned = fixture({}).context.createSessionToken({ actorName: "Team Lead" });
  assert.equal(context.parseSessionToken(unsigned), null);
  env.SESSION_SECRET += "-changed";
  assert.equal(context.parseSessionToken(token), null);
});

test("invalid team settings never downgrade to legacy login", async () => {
  for (const env of [
    { ...config(), APP_TEAM_ALLOWLIST: "not-json" }, { ...config(), SESSION_SECRET: "" },
    { ...config(), SESSION_SECRET: "short" }, config([]), config([reviewer]),
    config([admin, { ...reviewer, role: "owner" }]),
    config([admin, { ...reviewer, actorName: "TEAM LEAD" }]),
    config([admin, { ...reviewer, keyHash: admin.keyHash }]),
    config([admin, { ...reviewer, keyHash: "plain" }])
  ]) {
    const { context, login } = fixture(env);
    assert.equal(context.loginMode(), "invalid");
    assert.equal((await login("Team Lead", "legacy")).status, 503);
    assert.equal(context.cookie, "");
  }
});

test("existing initials-only and shared-password deployments retain access without verified privileges", async () => {
  for (const env of [{}, { SESSION_SECRET: "legacy" }, { APP_SHARED_PASSWORD_HASH: hash("legacy") }]) {
    const { context, login } = fixture(env);
    if (env.APP_SHARED_PASSWORD_HASH) assert.equal((await login("Writer", "wrong")).status, 401);
    assert.equal((await login("Writer", "legacy", { role: "admin" })).status, 200);
    const session = await context.requireAdmin();
    assert.equal(session.verified, false);
    assert.equal(session.role, null);
    assert.equal(session.accessMode, env.APP_SHARED_PASSWORD_HASH ? "shared" : "initials");
    assert.equal(context.MaxAge, 2592000);
  }
});

test("every management handler checks the role before parsing input or touching storage", async () => {
  for (const [path, methods] of [
    ["config", ["GET", "POST"]], ["connector/pairings", ["GET", "POST"]],
    ["connector/tokens", ["GET", "POST", "DELETE"]]
  ]) {
    const { context, evaluate, login } = fixture(config());
    const code = await source("app/api/" + path + "/route.js");
    const handlers = evaluate("(() => {\n" + code + "\n return {" + methods.join(",") + "}; })()");
    for (const method of methods) {
      context.cookie = "";
      assert.equal((await handlers[method]()).status, 401, method + " " + path);
      await login("Writer", reviewerKey);
      assert.equal((await handlers[method]()).status, 403, method + " " + path);
    }
  }
});
