import { createHmac } from "node:crypto";
import { istanbulDay } from "./manual-checks.mjs";
import { digestRows, digestSnapshot, formatDigest, planTargets, sendAlert } from "./notifications.js";

// Only the server sees the HMAC key. No address, webhook or message body is queued.
export function alertSchema(sql) {
  sql`CREATE TABLE IF NOT EXISTS alert_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    secret text NOT NULL DEFAULT gen_random_uuid()::text,
    activated_at timestamptz NOT NULL DEFAULT now(),
    legacy_enabled boolean NOT NULL DEFAULT true
  )`;
  sql`INSERT INTO alert_settings (singleton) VALUES (true) ON CONFLICT DO NOTHING`;
  sql`CREATE TABLE IF NOT EXISTS alert_cases (
    case_id text PRIMARY KEY, revision bigint NOT NULL,
    observed_at timestamptz NOT NULL, expanded boolean NOT NULL DEFAULT false,
    next_check timestamptz NOT NULL DEFAULT now()
  )`;
  sql`CREATE INDEX IF NOT EXISTS alert_cases_pending ON alert_cases(observed_at) WHERE NOT expanded`;
  sql`CREATE TABLE IF NOT EXISTS alert_outbox (
    kind text NOT NULL, item_key text NOT NULL, method text NOT NULL, destination text NOT NULL,
    status text NOT NULL DEFAULT 'pending', attempts integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now(), due_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(), claim uuid,
    PRIMARY KEY (kind, item_key, method, destination)
  )`;
  sql`CREATE INDEX IF NOT EXISTS alert_outbox_due ON alert_outbox(due_at)
    WHERE status IN ('pending','checking','sending')`;
  sql`CREATE INDEX IF NOT EXISTS alert_outbox_claim ON alert_outbox(claim) WHERE status IN ('checking','sending')`;
}

// Include this query in the transaction that records the live decision. Never
// reset first observation or the delivery ledger when verification relinks it.
export function enqueueAlert(sql, { caseId, caseRevision, firstObservedAt, repair, backfill, alertEligible }) {
  if (!caseId || !firstObservedAt || repair || backfill || alertEligible === false) return sql`SELECT 1 WHERE false`;
  return sql`INSERT INTO alert_cases(case_id, revision, observed_at)
    SELECT ${caseId}, ${caseRevision ?? 0}, ${firstObservedAt}::timestamptz
    FROM alert_settings WHERE ${firstObservedAt}::timestamptz >= activated_at
    ON CONFLICT (case_id) DO UPDATE SET revision = excluded.revision, expanded = false, next_check = now()
    WHERE alert_cases.revision IS DISTINCT FROM excluded.revision`;
}

const methods = ["email", "slack"];
const finish = row => ["confirmed_finished", "possible_finish"].includes(row.queueStatus);
const fingerprint = (key, method, address) => createHmac("sha256", key)
  .update(JSON.stringify([method, address])).digest("hex");

function targets(snapshot, method, kind, settings, observedAt) {
  const queue = digestRows(snapshot).filter(row => {
    if (kind === "immediate" && (!finish(row) || !row.caseId)) return false;
    if (!finish(row) || !row.caseId) return true;
    return new Date(row.firstObservedAt).getTime() >= new Date(settings.activated_at).getTime();
  });
  const profiles = snapshot.profiles.filter(profile => !observedAt ||
    !profile.updatedAt || new Date(profile.updatedAt) <= new Date(observedAt));
  return planTargets({ ...snapshot, profiles, queue,
    legacyEnabled: settings.legacy_enabled && snapshot.profiles.length === 0 }, method, kind);
}

async function expand(sql, settings, cases, snapshot, day) {
  const entries = [];
  const done = [];
  const live = new Map(digestRows(snapshot).map(row => [row.caseId, row]));
  const verifying = snapshot.queue.filter(row => row.verificationStatus === "pending").map(row => row.caseId);
  for (const candidate of cases) {
    const row = live.get(candidate.case_id);
    if (!row || !finish(row)) continue;
    done.push(candidate);
    for (const method of methods) {
      const recipients = targets({ ...snapshot, queue: [row] }, method, "immediate", settings, candidate.observed_at);
      for (const target of recipients) {
        if (target.rows.has(row.caseId)) entries.push({ kind: "immediate", item_key: row.caseId, method,
          destination: fingerprint(settings.secret, method, target.address) });
      }
    }
  }
  let destinations = 0;
  if (day) {
    for (const method of methods) {
      for (const target of targets(snapshot, method, "daily", settings)) {
        destinations++;
        if (target.rows.size) entries.push({ kind: "daily", item_key: day, method,
          destination: fingerprint(settings.secret, method, target.address) });
      }
    }
  }
  await sql`WITH staged AS (
    INSERT INTO alert_outbox (kind, item_key, method, destination)
    SELECT * FROM jsonb_to_recordset(${JSON.stringify(entries)}::jsonb)
      AS x(kind text, item_key text, method text, destination text)
    ON CONFLICT DO NOTHING
  )
  UPDATE alert_cases a SET expanded = a.case_id = ANY(${done.map(row => row.case_id)}::text[]),
    next_check = CASE WHEN a.case_id = ANY(${verifying}::text[]) THEN now() ELSE now() + interval '5 minutes' END
    FROM jsonb_to_recordset(${JSON.stringify(cases)}::jsonb)
    AS c(case_id text, revision bigint)
  WHERE a.case_id = c.case_id AND a.revision = c.revision AND NOT a.expanded`;
  return destinations;
}

async function claimNext(sql) {
  const [claim] = await sql`WITH picked AS (
    SELECT * FROM alert_outbox WHERE status IN ('pending', 'checking') AND due_at <= now()
    ORDER BY kind DESC, due_at, item_key, method, destination LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE alert_outbox o SET status = 'checking', updated_at = now(), claim = gen_random_uuid(),
    due_at = now() + interval '2 minutes'
  FROM picked p WHERE (o.kind,o.item_key,o.method,o.destination)=(p.kind,p.item_key,p.method,p.destination)
  RETURNING o.*`;
  return claim;
}

async function prepare(sql, claim, settings, snapshot, today) {
  const { method, destination, item_key: key } = claim;
  const immediate = claim.kind === "immediate";
  let observedAt;
  if (immediate) {
    const [source] = await sql`SELECT * FROM alert_cases WHERE case_id = ${key}
      AND observed_at > now() - interval '24 hours'`;
    if (!source) return;
    observedAt = source.observed_at;
    const row = snapshot.queue.find(item => item.caseId === key);
    if (!row) return;
    snapshot = { ...snapshot, queue: [row] };
  } else if (key !== today) return;
  const target = targets(snapshot, method, claim.kind, settings, observedAt)
    .find(item => fingerprint(settings.secret, method, item.address) === destination);
  if (!target?.rows.size) return;

  let alreadyAlerted = 0;
  if (!immediate) {
    if (!snapshot.profiles.length) {
      const [current] = await sql`SELECT legacy_enabled FROM alert_settings WHERE singleton`;
      if (!current.legacy_enabled) return;
    }
    const prior = await sql`SELECT item_key, status FROM alert_outbox
      WHERE kind = 'immediate' AND destination = ${destination} AND method = ${method}
        AND item_key = ANY(${[...target.rows.keys()]}::text[])`;
    for (const item of prior) {
      if (item.status === "sent") alreadyAlerted++;
      if (!["cancelled", "failed"].includes(item.status)) target.rows.delete(item.item_key);
    }
    if (!alreadyAlerted && !target.rows.size) return;
  }
  const profile = target.profiles.length === 1 ? target.profiles[0] : null;
  return { address: target.address, digest: formatDigest(method, profile?.rules || { combined: true },
    profile, [...target.rows.values()], snapshot.summarizeQueue, { alreadyAlerted, immediate }) };
}

function deliveryError(error, attempt) {
  const smtp = Number(error?.responseCode);
  if (error?.retryable || ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(error?.code) ||
      (smtp >= 400 && smtp < 500)) return attempt < 4 ? "pending" : "failed";
  if (smtp >= 500 && smtp < 600) return "failed";
  return "uncertain";
}

async function dispatch(sql, claim, settings, read, send, today) {
  // Re-read the actionable inbox and current destinations after claiming. A
  // worker dying during checking is safe to reclaim; after sending it isn't.
  const snapshot = await read();
  const payload = await prepare(sql, claim, settings, snapshot, today);
  if (!payload) {
    await sql`UPDATE alert_outbox SET status='cancelled', updated_at=now()
      WHERE claim=${claim.claim} AND status='checking'`;
    return "cancelled";
  }
  const [locked] = await sql`UPDATE alert_outbox SET status='sending', attempts=attempts+1,
    updated_at=now(), due_at=now() + interval '3 minutes'
    WHERE claim=${claim.claim} AND status='checking' AND due_at > now() RETURNING attempts`;
  if (!locked) return "cancelled";
  let status;
  try {
    const accepted = await send(snapshot.config, claim.method, payload.address, payload.digest);
    status = accepted === true ? "sent" : "failed";
  } catch (error) {
    status = deliveryError(error, locked.attempts);
  }
  const delay = [60, 300, 1800][locked.attempts - 1] || 0;
  await sql`UPDATE alert_outbox SET status=${status}, updated_at=now(),
    due_at=now() + ${delay} * interval '1 second'
    WHERE claim=${claim.claim} AND status='sending'`;
  return status;
}

export async function drainAlerts({ daily = false, sql, read = digestSnapshot, send = sendAlert,
  limit = daily ? 20 : 4, now = new Date() } = {}) {
  if (process.env.DISABLE_FINISH_ALERTS === "1") return {
    ok:true,status:"paused",sent:0,failed:0,skipped:0,smtp:{sent:0},slack:{sent:0}
  };
  if (!sql) {
    const db = await import("./db.js");
    await db.ensureSchema();
    sql = db.getSql();
  }
  const today = istanbulDay(now);
  const deadline = Date.now() + (daily ? 45000 : 10000);
  const [settings] = await sql`WITH stale AS (
    UPDATE alert_outbox SET status='uncertain', updated_at=now() WHERE status='sending' AND due_at <= now()
  )
  SELECT *, EXISTS (SELECT 1 FROM alert_outbox WHERE status IN ('pending','checking') AND due_at <= now()) AS due
    FROM alert_settings WHERE singleton`;
  const cases = await sql`SELECT case_id, revision, observed_at FROM alert_cases
    WHERE NOT expanded AND next_check <= now() AND observed_at > now() - interval '24 hours'
    ORDER BY next_check, observed_at LIMIT 200`;
  let destinations = 0;
  if (daily || cases.length) destinations = await expand(sql, settings, cases, await read(), daily && today);
  const result = { sent: 0, failed: 0, skipped: 0, smtp: { sent: 0 }, slack: { sent: 0 } };
  if (daily || cases.length || settings.due) {
    for (let i = 0; i < limit && Date.now() < deadline; i++) {
      const claim = await claimNext(sql);
      if (!claim) break;
      const status = await dispatch(sql, claim, settings, read, send, today);
      if (status === "sent") {
        result.sent++;
        result[claim.method === "email" ? "smtp" : "slack"].sent++;
      } else if (status === "cancelled") result.skipped++;
      else result.failed++;
    }
  }
  result.ok = !result.failed;
  result.status = result.failed ? (result.sent ? "partial" : "failed") : result.sent ?
    "sent" : destinations ? "no_matches" : "no_destinations";
  return result;
}
