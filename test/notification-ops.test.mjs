import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { sendDigestBatch, smtpAccepted } from "../lib/notifications.js";
import { scheduledDigest, scheduleStatus, scheduleWindow } from "../app/api/cron/scan/schedule.mjs";

const now = new Date("2026-12-14T06:23:00Z");
const yesterday = { day: "2026-12-13", status: "sent", startedAt: "2026-12-13T06:02:00Z" };

test("fixed Hobby trigger agrees with the deployed expression, irrespective of machine timezone", () => {
  const { crons } = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url)));
  assert.equal(crons.find((c) => c.path === "/api/cron/scan").schedule, "0 6 * * *");
  assert.equal(scheduleWindow(now).local, "09:00-09:59");
  const status = scheduleStatus({ configured: true, now, receipt: yesterday, preference: "13:45" });
  assert.equal(status.missed, false);
  assert.equal(status.timeZone, "Europe/Istanbul");
  assert.equal(status.legacyPreference, "13:45");
  assert.equal(status.expected, yesterday.day);
});

test("missed, unconfigured, pending and interrupted schedules are distinct from delivery", () => {
  const after = new Date("2026-12-14T07:00:00Z");
  const read = (options) => scheduleStatus({ now: after, configured: true, ...options });
  assert.equal(read({ receipt: yesterday }).state, "missed");
  assert.equal(read({ configured: false }).state, "not_configured");
  assert.equal(read({ lastScan: { started_at: now, status: "ok" } }).state, "delivery_unknown");
  const receipt = { status: "running", day: "2026-12-14", startedAt: now.toISOString() };
  assert.equal(read({ receipt, now }).state, "running");
  assert.equal(read({ receipt }).state, "interrupted");
  assert.equal(read({ receipt: { ...receipt, status: "partial" } }).state, "partial");
});

function scheduleFixture() {
  let receipt;
  const calls = { scans: 0, sends: 0 };
  const sql = async (parts, ...args) => {
    const query = parts.join("?");
    if (/INSERT INTO app_settings/.test(query)) {
      assert.match(query, /ON CONFLICT \(key\).*DO UPDATE/);
      assert.match(query, /WHERE .*->>'day'/);
      if (receipt && receipt.day >= args[2]) return [];
      receipt = JSON.parse(args[1]);
      return [{ key: args[0] }];
    }
    assert.match(query, /UPDATE app_settings/);
    assert.equal(JSON.stringify(receipt), args[2]);
    receipt = JSON.parse(args[0]);
    return [];
  };
  return { sql, now, calls, receipt: () => receipt,
    runScan: async () => { calls.scans++; return { ok: true, scanId: "s" }; },
    sendDigestBatch: async () => { calls.sends++; return { ok: true, status: "sent", sent: 1 }; }
  };
}

test("two invocations claim one scan and one digest; next UTC day is independent", async () => {
  const f = scheduleFixture();
  const early = await scheduledDigest({ ...f, now: new Date("2026-12-14T05:59Z") });
  assert.equal(early.skipped, "before_window");
  const results = await Promise.all([scheduledDigest(f), scheduledDigest(f)]);
  assert.equal(results.filter((r) => r.skipped === "already_claimed").length, 1);
  assert.deepEqual(f.calls, { scans: 1, sends: 1 });
  assert.equal(f.receipt().delivery.sent, 1);
  await scheduledDigest({ ...f, now: new Date("2026-12-15T06:15Z") });
  assert.deepEqual(f.calls, { scans: 2, sends: 2 });
});

test("cancelled or partial scans cannot send; ambiguous failure cannot replay or leak secrets", async () => {
  for (const scan of [{ ok: false }, { ok: true, partialScan: true }]) {
    const f = scheduleFixture();
    const result = await scheduledDigest({ ...f, runScan: async () => scan });
    assert.equal(result.ok, false);
    assert.equal(f.calls.sends, 0);
    assert.equal(f.receipt().status, "scan_failed");
  }
  const f = scheduleFixture();
  const result = await scheduledDigest({ ...f, sendDigestBatch: async () => { throw Error("secret"); } });
  assert.equal(result.status, "delivery_failed");
  assert.equal((await scheduledDigest(f)).skipped, "already_claimed");
  assert.doesNotMatch(JSON.stringify(f.receipt()), /secret/);
});

const data = () => ({
  config: { smtpHost: "smtp.invalid", smtpUsername: "sender", smtpPassword: "fake",
    digestEmailRecipients: "legacy@example.invalid", slackWebhookUrl: "legacy" },
  profiles: [{ enabled: true, profileId: "p", emailRecipients: "one@example.invalid", slackWebhookUrl: "test",
    rules: { channels: ["Jotform"], testTypes: ["title"], statuses: ["confirmed_finished"] } }],
  queue: [
    { testId: "one", channel: "Jotform - A/B", videoTitle: "Wanted", testType: "title", queueStatus: "confirmed_finished" },
    { testId: "two", channel: "Sign", videoTitle: "Other", testType: "title", queueStatus: "confirmed_finished" },
    { testId: "three", channel: "Jotform", videoTitle: "Excluded", testType: "thumbnail", queueStatus: "watching" }
  ],
  summarizeQueue: (queue) => ({ total: queue.length, confirmedFinished: queue.length,
    appliedChangeObserved: 0, pastDueCheck: 0, possibleRetest: 0 })
});

test("no disabled-profile fallback, no empty sends, no broadening of shared legacy filters", async () => {
  const s = data();
  const calls = [];
  const send = async (target) => { calls.push(target); return true; };
  const senders = { slack: send, email: send };
  s.profiles[0].enabled = false;
  assert.equal((await sendDigestBatch(s, senders)).status, "no_destinations");
  s.profiles[0].enabled = true;
  s.profiles[0].rules.channels = ["Apps"];
  assert.equal((await sendDigestBatch(s, senders)).status, "no_matches");
  assert.deepEqual(calls, []);
  s.profiles = [];
  s.config.notificationRules = { email: { channels: ["Apps"] } };
  await sendDigestBatch(s, senders);
  assert.deepEqual(calls, ["legacy"]);
});

test("matching rows are combined once per address; other recipients never see them", async () => {
  const s = data();
  s.profiles.push({ ...s.profiles[0], profileId: "p2", emailRecipients: "ONE@example.invalid, two@example.invalid",
    slackWebhookUrl: "", rules: { channels: ["Sign"] } });
  const sent = new Map();
  const send = async (target, digest) => { sent.set(target, digest.text); return true; };
  const result = await sendDigestBatch(s, { email: send, slack: send });
  assert.equal(result.sent, 3);
  assert.match(sent.get("test"), /Wanted/);
  assert.doesNotMatch(sent.get("test"), /Other|Excluded/);
  assert.match(sent.get("one@example.invalid"), /Wanted.*\n.*Other/);
  assert.doesNotMatch(sent.get("two@example.invalid"), /Wanted|Excluded/);
  assert.doesNotMatch(JSON.stringify(result), /example.invalid|Wanted/);
});

test("SMTP rejection, missing sender, provider errors and partial acceptance are not success", async () => {
  assert.equal(smtpAccepted({ accepted: ["a"], rejected: ["b"] }), false);
  assert.equal(smtpAccepted({ accepted: [], pending: ["a"] }), false);
  assert.equal(smtpAccepted({ accepted: ["a"], rejected: [] }), true);
  const s = data();
  s.profiles[0].emailRecipients += ", fail@example.invalid";
  const senders = {
    email: async (target) => { if (target.startsWith("fail")) throw Error("secret"); return true; },
    slack: async () => false
  };
  const result = await sendDigestBatch(s, senders);
  assert.equal(result.ok, false);
  assert.equal(result.status, "partial");
  assert.equal(result.sent, 1);
  assert.equal(result.failed, 2);
  assert.doesNotMatch(JSON.stringify(result), /secret/);
  s.config.smtpPassword = "";
  const failed = await sendDigestBatch(s, senders);
  assert.equal(failed.status, "failed");
  assert.equal(failed.smtp.results[0].reason, "sender_unconfigured");
});
