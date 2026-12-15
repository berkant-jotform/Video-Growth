import test, { before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { registerHooks } from "node:module";
import { alertSchema, drainAlerts, enqueueAlert } from "../lib/alert-outbox.js";
import { validSlackWebhook } from "../lib/notifications.js";
import { scheduledDigest } from "../app/api/cron/scan/schedule.mjs";

let db;
const sql = async (strings, ...values) => {
  const text = strings.reduce((q, part, i) => q + (i ? "$" + i : "") + part, "");
  return (await db.query(text, values)).rows;
};

before(async () => {
  db = new PGlite();
  const ddl = [];
  alertSchema((...args) => ddl.push(args));
  for (const args of ddl) await sql(...args);
  await sql`UPDATE alert_settings SET activated_at = now() - interval '1 day'`;
});
beforeEach(async () => { await sql`TRUNCATE alert_outbox, alert_cases`; });
after(async () => { await db.close(); });

function fixture(mode = "both") {
  const row = { caseId: "episode", caseRevision: 1, firstObservedAt: new Date().toISOString(),
    queueStatus: "possible_finish", verificationStatus: "inconclusive", channel: "Jotform",
    testType: "thumbnail", videoTitle: "Fixture video", testRunId: "old" };
  const profile = { profileId: "one", deliveryMode: mode, emailRecipients: "A@example.invalid",
    enabled: true, rules: { channels: ["Jotform"], testTypes: ["thumbnail"] } };
  const snapshot = { profiles: [profile], queue: [row], config: {},
    summarizeQueue: rows => ({ total: rows.length, pastDueCheck: 0, appliedChangeObserved: 0, possibleRetest: 0 }) };
  const sent = [];
  const drain = (options = {}) => drainAlerts({ sql, read: async () => snapshot,
    send: async (_, method, address, digest) => { sent.push({ method, address, digest }); return true; },
    ...options });
  return { profile, snapshot, row, sent, drain };
}

test("transactional enqueue rolls back and ignores pre-activation and repair cases", async () => {
  const { row, drain, sent } = fixture("immediate");
  await sql`BEGIN`;
  await enqueueAlert(sql, row);
  await sql`ROLLBACK`;
  await enqueueAlert(sql, { ...row, repair: true });
  await enqueueAlert(sql, { ...row, firstObservedAt: "2020-01-01T00:00Z" });
  await drain();
  assert.deepEqual(sent, []);
  assert.deepEqual(await sql`SELECT * FROM alert_cases`, []);
});

test("concurrent workers, overlapping profiles and relinks share a single immediate claim", async () => {
  const { profile, snapshot, row, drain, sent } = fixture("immediate");
  snapshot.profiles.push({ ...profile, profileId: "two", emailRecipients: "a@example.invalid" });
  await enqueueAlert(sql, row);
  await Promise.all([drain(), drain()]);
  assert.equal(sent.length, 1);
  assert.match(sent[0].digest.subject, /0 confirmed, 1 possible/);
  assert.match(sent[0].digest.html, /Possible finish/);
  Object.assign(row, { queueStatus: "confirmed_finished", caseRevision: 2, testRunId: "matched" });
  await enqueueAlert(sql, row);
  await drain({ daily: true });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(JSON.stringify(await sql`SELECT * FROM alert_outbox`), /@|Fixture video/);
});

test("Daily waits, Both summarizes without repeating details, daily claim is idempotent", async () => {
  const { snapshot, row, sent, drain } = fixture();
  snapshot.profiles.push({ enabled: true, emailRecipients: "b@example.invalid" });
  await enqueueAlert(sql, row);
  await drain();
  assert.equal(sent.length, 1);
  await drain({ daily: true });
  await drain({ daily: true });
  assert.equal(sent.length, 3);
  const summary = sent[1].address.startsWith("a") ? sent[1] : sent[2];
  assert.match(summary.digest.text, /Previously alerted: 1/);
  assert.doesNotMatch(summary.digest.text, /Fixture video/);
  assert.equal(summary.digest.summary.possibleFinishes, 0);
});

test("pending verification is silent and an intervening review or opt-out cancels a claim", async () => {
  for (const change of ["review", "opt-out", "scope", "destination", "unknown"]) {
    const { snapshot, profile, drain, sent, row } = fixture();
    row.caseId = change;
    row.verificationStatus = "pending";
    await enqueueAlert(sql, row);
    await drain();
    assert.equal(sent.length, 0);
    row.verificationStatus = "inconclusive";
    let reads = 0;
    await drain({ read: async () => {
      if (++reads === 2) {
        if (change === "review") snapshot.queue = [];
        if (change === "opt-out") profile.enabled = false;
        if (change === "scope") row.testType = "unknown";
        if (change === "destination") profile.emailRecipients = "other@example.invalid";
        if (change === "unknown") row.channel = "Unknown source";
      }
      return snapshot;
    } });
    assert.equal(reads, 2);
    assert.equal(sent.length, 0, change);
  }
});

test("definite temporary refusal backs off; timeout and abandoned sends are never replayed", async () => {
  const { row, drain, sent } = fixture("immediate");
  await enqueueAlert(sql, row);
  await drain({ send: async () => { throw Object.assign(Error("private"), { responseCode: 451 }); } });
  await drain();
  assert.equal(sent.length, 0);
  await sql`UPDATE alert_outbox SET due_at=now()`;
  await drain();
  assert.equal(sent.length, 1);
  row.caseId = "second";
  await enqueueAlert(sql, row);
  await drain({ send: async () => { throw Error("provider timeout"); } });
  await sql`UPDATE alert_outbox SET status='sending', due_at=now() WHERE item_key='episode'`;
  await drain();
  assert.equal(sent.length, 1);
  assert.deepEqual((await sql`SELECT status FROM alert_outbox`).map(x => x.status), ["uncertain","uncertain"]);
});

test("strict incoming webhook destinations and independent retry drain on partial scan", async () => {
  assert.equal(validSlackWebhook("https://hooks.slack.com/services/T1/B2/secret"), true);
  assert.equal(validSlackWebhook("https://hooks.slack.com.evil.invalid/services/T1/B2/secret"), false);
  assert.equal(validSlackWebhook("https://hooks.slack.com/services/T1/B2/secret?redirect=true"), false);
  const calls = [];
  await scheduledDigest({ now: new Date("2026-12-14T06:15Z"), sql: async () => [{}],
    runScan: async () => ({ ok: true, partialScan: true }),
    drainAlerts: async () => calls.push("retry"), sendDigestBatch: async () => calls.push("digest") });
  assert.deepEqual(calls, ["retry"]);
});

test("verification can finish on the next wake, only pre-existing opt-ins get an immediate alert", async () => {
  const { row, snapshot, profile, drain, sent } = fixture("immediate");
  snapshot.profiles.push({ ...profile, emailRecipients: "added@example.invalid",
    updatedAt: new Date(Date.now() + 100000).toISOString() });
  row.verificationStatus = "pending";
  row.caseRevision = 999;
  await enqueueAlert(sql, row);
  await drain();
  assert.equal(sent.length, 0);
  Object.assign(row, { verificationStatus: "verified", queueStatus: "confirmed_finished",
    unregistered: true, caseRevision: 1 });
  await drain();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].address, "a@example.invalid");
  assert.equal(sent[0].digest.summary.confirmedFinished, 1);
});

test("profile save preserves masked webhooks, keeps legacy timing and disables fallback after deletion", async () => {
  await db.exec(`CREATE TABLE notification_profiles (
    profile_id text PRIMARY KEY, display_name text, enabled boolean, email_recipients text,
    slack_webhook_url text, rules jsonb, created_at timestamptz DEFAULT now(), updated_at timestamptz)`);
  // Match Neon's deferred transaction statements without loading a live database client.
  const tag = (parts, ...args) => {
    const execute = client => client.query(parts.reduce((q, part, i) => q + "$" + i + part), args)
      .then(result => result.rows);
    execute.then = (ok, fail) => execute(db).then(ok, fail);
    return execute;
  };
  tag.transaction = statements => db.transaction(async tx => {
    for (const statement of statements) await statement(tx);
  });
  globalThis.alertSql = tag;
  const hook = registerHooks({ resolve(name, context, next) {
    if (name === "@/lib/db.js") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(
      "export const getSql=()=>globalThis.alertSql,ensureSchema=async()=>{},toJson=JSON.stringify,fromJson=x=>x;") };
    return next(name, context);
  } });
  try {
    const { listNotificationProfiles, saveNotificationProfiles } = await import("../lib/notification-profiles.js");
    const webhook = "https://hooks.slack.com/services/X/Y/secret";
    const [p] = await saveNotificationProfiles([{ profileId: "p", enabled: true, slackWebhookUrl: webhook }]);
    assert.equal(p.deliveryMode, "daily");
    assert.equal(p.slackWebhookUrl, "********");
    await saveNotificationProfiles([{ ...p, deliveryMode: "both" }]);
    const [saved] = await listNotificationProfiles({ forDelivery: true });
    assert.equal(saved.deliveryMode, "both");
    assert.equal(saved.slackWebhookUrl, webhook);
    await assert.rejects(saveNotificationProfiles([{ ...p, slackWebhookUrl: "https://unsafe.invalid" }]));
    await saveNotificationProfiles([]);
    assert.equal((await sql`SELECT legacy_enabled FROM alert_settings`)[0].legacy_enabled, false);
    assert.deepEqual(await listNotificationProfiles(), []);
  } finally {
    delete globalThis.alertSql;
    hook.deregister();
  }
});
