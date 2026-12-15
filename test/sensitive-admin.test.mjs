import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { normalizeReviewDecision } from "../lib/review-outcomes.mjs";

const key = "K".repeat(43);
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const request = (body, origin = "https://fixture.invalid") => new Request("https://fixture.invalid/api", {
  method: "POST", headers: { "Content-Type": "application/json", origin }, body: JSON.stringify(body)
});

// Real session parsing, handlers and grant SQL. No host environment or network.
async function fixture(env = {}, db) {
  const jar = new Map();
  const audit = [];
  const json = (body, options = {}) => ({
    body, status: options.status || 200, headers: options.headers,
    cookies: { set: (name, value, opts) => {
      if (name === "ytab_admin" && value) {
        assert.ok(opts.httpOnly && opts.secure && opts.sameSite === "strict");
        assert.equal(opts.maxAge, 900);
      }
      jar.set(name, value);
    } }
  });
  const sandbox = vm.createContext({
    Buffer, crypto, URL, process: { env: { NODE_ENV: "production", ...env } },
    cookies: async () => ({ get: name => ({ value: jar.get(name) }) }),
    databaseConfigured: () => Boolean(db), ensureSchema: async () => {},
    getSql: () => async (parts, ...args) => (await db.query(
      parts.reduce((str, part, i) => str + "$" + i + part), args
    )).rows,
    json, NextResponse: { json }, normalizeReviewDecision,
    console: { info: event => audit.push(event) },
    errorJson: error => json({ error: error.message }, { status: error.status || 500 })
  });
  async function load(path) {
    const source = await readFile(new URL("../" + path, import.meta.url), "utf8");
    const names = [...source.matchAll(/^export (?:async )?(?:function|const) (\w+)/gm)].map(match => match[1]);
    const code = source.replace(/^import [^;]+;|^export \{[^;]+;/gm, "").replace(/^export /gm, "");
    return vm.runInContext("(() => {" + code + "\nreturn {" + names + "};})()", sandbox);
  }
  for (const path of ["lib/session-token.mjs", "lib/auth.js", "lib/sensitive-admin.js"]) {
    Object.assign(sandbox, await load(path));
  }
  function login(actorName = "Reviewer", password = "") {
    jar.set("ytab_session", sandbox.createSessionToken({ actorName, password }));
  }
  const route = name => load("app/api/" + name + "/route.js");
  return { sandbox, jar, audit, login, route, admin: await route("access/admin") };
}

const protectedRoutes = {
  config: ["GET", "POST"], "connector/tokens": ["GET", "POST", "DELETE"],
  "connector/pairings": ["GET", "POST"], "notification-profiles": ["POST"],
  "notifications/test": ["POST"], "notifications/digest": ["POST"],
  "uploads/thumbnail-xlsx": ["GET", "POST"], "uploads/thumbnail-xlsx/token": ["POST"]
};

async function rejected(f, status) {
  for (const [path, methods] of Object.entries(protectedRoutes)) {
    const handlers = await f.route(path);
    for (const method of methods) {
      const response = await handlers[method]({
        headers: new Headers({ authorization: "Bearer device", "x-connector-token": "device" }),
        json: () => assert.fail("must not read request")
      });
      assert.equal(response.status, status, method + " " + path);
      assert.match(response.headers["Cache-Control"], /no-store/);
    }
  }
}

test("device tokens, forged roles, expired cookies, initials and shared sign-in cannot administer", async () => {
  const f = await fixture();
  await rejected(f, 401);
  const now = Math.floor(Date.now() / 1000);
  for (const fields of [{ verified: true, role: "admin" }, { exp: now - 1 }]) {
    const data = JSON.stringify({ actorName: "Admin", iat: now - 100, ...fields });
    f.jar.set("ytab_session", Buffer.from(data).toString("base64url") + ".initials-v1");
    await rejected(f, 401);
  }
  for (const settings of [{}, { APP_SHARED_PASSWORD_HASH: hash(key), APP_ADMIN_KEY_HASH: hash(key) }]) {
    Object.assign(f.sandbox.process.env, settings);
    f.login("Admin");
    assert.equal((await f.admin.GET()).body.configured, false);
    assert.equal((await f.admin.POST(request({ key }))).status, 503);
    await rejected(f, 403);
  }
  f.sandbox.completeTestRun = async test => ({ test });
  const review = await f.route("actions/complete");
  const answer = await review.POST(request({ action: "B", testRunId: "local" }));
  assert.equal(answer.body.test.action, "B");
});

test("team roles revalidate and only administrators get sensitive outputs or provider calls", async () => {
  const f = await fixture({ SESSION_SECRET: "S".repeat(40), APP_TEAM_ALLOWLIST: JSON.stringify([
    { actorName: "Owner", role: "admin", keyHash: hash(key) },
    { actorName: "Reviewer", role: "reviewer", keyHash: hash("R".repeat(43)) }
  ]) });
  let sends = 0;
  f.sandbox.sendDigestBatch = async () => { sends++; return { ok: true, sent: 1 }; };
  f.sandbox.listNotificationProfiles = async () => [{
    displayName: "Reviewer", enabled: true, emailRecipients: "private@example.invalid",
    slackWebhookUrl: "https://private.invalid", rules: { channels: ["Test"], extra: "private" }
  }];
  f.login("Reviewer", "R".repeat(43));
  await rejected(f, 403);
  assert.equal(sends, 0);
  const profiles = await f.route("notification-profiles");
  const masked = (await profiles.GET()).body;
  assert.equal(masked.locked, true);
  assert.doesNotMatch(JSON.stringify(masked), /private|emailRecipients|slackWebhookUrl/);
  assert.equal(masked.profiles[0].rules.channels[0], "Test");
  f.login("Owner", key);
  assert.equal((await f.admin.GET()).body.teamAdmin, true);
  assert.equal((await profiles.GET()).body.profiles[0].slackWebhookUrl, "********");
  const digest = await f.route("notifications/digest");
  assert.equal((await digest.POST(request({}, "https://other.invalid"))).status, 403);
  assert.equal((await digest.POST(request({}))).status, 200);
  assert.equal(sends, 1);
  f.sandbox.process.env.SESSION_SECRET += "rotated";
  await rejected(f, 401);
});

test("config saves and errors never echo submitted secrets, including in audit events", async () => {
  const f = await fixture({ SESSION_SECRET: "S".repeat(40), APP_TEAM_ALLOWLIST: JSON.stringify([
    { actorName: "Owner", role: "admin", keyHash: hash(key) }
  ]) });
  f.login("Owner", key);
  Object.assign(f.sandbox, {
    getAppConfig: async () => ({}), publicConfig: () => ({ configured: {}, values: { SMTP_PASSWORD: "********" } }),
    saveAppConfig: async body => body, resolveWatcherTabsFromRuns: () => []
  });
  const config = await f.route("config");
  const body = { SMTP_PASSWORD: "private-value" };
  const saved = await config.POST(request(body));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.config.values.SMTP_PASSWORD, "********");
  f.sandbox.saveAppConfig = async () => { throw Error("SQL failed: private-value"); };
  const failed = await config.POST(request(body));
  assert.equal(failed.status, 500);
  assert.match(f.audit[0], /settings.saved/);
  assert.doesNotMatch(JSON.stringify([saved, failed, f.audit]), /private-value/);
});

test("a database owner can provision an unlock without changing initials access", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec("CREATE TABLE app_settings (key text primary key, value text not null, updated_at timestamptz not null)");
  const f = await fixture({},db);
  f.login();
  assert.equal((await f.admin.GET()).body.configured,false);
  await db.query("INSERT INTO app_settings VALUES ('admin:owner-key:v1',$1,now())",[hash(key)]);
  assert.equal((await f.admin.POST(request({key}))).status,200);
  assert.equal(await f.sandbox.hasSensitiveAdmin(),true);
  await db.exec("DELETE FROM app_settings WHERE key='admin:owner-key:v1'");
  assert.equal(await f.sandbox.hasSensitiveAdmin(),false);
});

test("database grants bind to a single sign-in, rotate, expire, revoke and throttle across workers", async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.exec("CREATE TABLE app_settings (key text primary key, value text not null, updated_at timestamptz not null)");
  const settings = { APP_ADMIN_KEY_HASH: hash(key) };
  const f = await fixture(settings, db);
  f.login();
  const unlock = () => f.admin.POST(request({ key }));
  const response = await unlock();
  assert.equal(response.status, 200);
  assert.equal(await f.sandbox.hasSensitiveAdmin(), true);
  const initial = new Map(f.jar);
  const serialized = JSON.stringify([response.body, f.audit, (await db.query("SELECT * FROM app_settings")).rows]);
  for (const secret of [key, hash(key), ...initial.values()]) assert.ok(!serialized.includes(secret));
  f.login();
  await rejected(f, 403);
  f.jar.set("ytab_session", initial.get("ytab_session"));
  f.sandbox.process.env.APP_ADMIN_KEY_HASH = hash("Z".repeat(43));
  await rejected(f, 403);
  Object.assign(f.sandbox.process.env, settings);
  await db.exec("UPDATE app_settings SET updated_at = NOW() - interval '16 minutes' WHERE key LIKE 'admin:grant:%'");
  await rejected(f, 403);
  assert.equal((await unlock()).status, 200);
  const replay = new Map(f.jar);
  await (await f.route("access/logout")).POST();
  assert.equal(f.jar.get("ytab_admin"), "");
  for (const [name, value] of replay) f.jar.set(name, value);
  await rejected(f, 403);
  const worker = await fixture(settings, db);
  worker.login("Other");
  const attempts = await Promise.all(Array.from({ length: 10 }, (_, i) =>
    (i % 2 ? f : worker).admin.POST(request({ key: "W".repeat(43) }))));
  assert.equal(attempts.filter(item => item.status === 429).length, 2);
  assert.equal(attempts.filter(item => item.status === 403).length, 8);
  await db.exec("UPDATE app_settings SET updated_at = NOW() - interval '2 minutes'");
  assert.equal((await unlock()).status, 200);
  const oldGrant = f.jar.get("ytab_admin");
  f.jar.delete("ytab_admin");
  assert.equal((await unlock()).status, 200);
  const replacement = f.jar.get("ytab_admin");
  f.jar.set("ytab_admin", oldGrant);
  assert.equal(await f.sandbox.hasSensitiveAdmin(), false);
  f.jar.set("ytab_admin", replacement);
  assert.equal(await f.sandbox.hasSensitiveAdmin(), true);
  assert.equal((await f.admin.DELETE(request({}))).status, 200);
  assert.equal(await f.sandbox.hasSensitiveAdmin(), false);
});
