import { randomUUID } from "node:crypto";
import { ensureSchema, fromJson, getSql, toJson } from "@/lib/db.js";
import { deliveryModes } from "./notification-rules.mjs";
import { validSlackWebhook } from "./notifications.js";

export async function listNotificationProfiles({ forDelivery = false } = {}) {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    SELECT profile_id, display_name, enabled, email_recipients, slack_webhook_url, rules, created_at, updated_at
    FROM notification_profiles
    ORDER BY display_name ASC, created_at ASC
  `;
  return rows.map(row => profileRow(row, forDelivery));
}

export async function saveNotificationProfiles(profiles = []) {
  await ensureSchema();
  const sql = getSql();
  const existing = await listNotificationProfiles({ forDelivery: true });
  const normalized = profiles.map(profile => normalizeProfile(profile,
    existing.find(item => item.profileId === profile.profileId)));
  const ids = normalized.map(profile => profile.profileId);
  if (new Set(ids).size !== ids.length) throw invalid("Duplicate profile.");
  const queries = [sql`DELETE FROM notification_profiles WHERE NOT (profile_id = ANY(${ids}::text[]))`];
  if (existing.length || ids.length) queries.push(sql`UPDATE alert_settings SET legacy_enabled = false WHERE singleton`);
  for (const profile of normalized) {
    queries.push(sql`
      INSERT INTO notification_profiles (
        profile_id,
        display_name,
        enabled,
        email_recipients,
        slack_webhook_url,
        rules,
        updated_at
      )
      VALUES (
        ${profile.profileId},
        ${profile.displayName},
        ${profile.enabled},
        ${profile.emailRecipients},
        ${profile.slackWebhookUrl},
        ${toJson(profile.rules)},
        NOW()
      )
      ON CONFLICT (profile_id)
      DO UPDATE SET
        display_name = EXCLUDED.display_name,
        enabled = EXCLUDED.enabled,
        email_recipients = EXCLUDED.email_recipients,
        slack_webhook_url = EXCLUDED.slack_webhook_url,
        rules = EXCLUDED.rules,
        updated_at = NOW()
      WHERE (notification_profiles.enabled, notification_profiles.email_recipients,
        notification_profiles.slack_webhook_url, notification_profiles.rules, notification_profiles.display_name)
        IS DISTINCT FROM (EXCLUDED.enabled, EXCLUDED.email_recipients, EXCLUDED.slack_webhook_url,
          EXCLUDED.rules, EXCLUDED.display_name)
    `);
  }
  await sql.transaction(queries);
  return listNotificationProfiles();
}

function profileRow(row, forDelivery) {
  const rules = fromJson(row.rules, {});
  return {
    profileId: row.profile_id,
    displayName: row.display_name,
    enabled: Boolean(row.enabled),
    emailRecipients: row.email_recipients,
    slackWebhookUrl: !forDelivery && row.slack_webhook_url ? "********" : row.slack_webhook_url,
    deliveryMode: rules.deliveryMode || "daily",
    rules,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

function invalid(message) {
  return Object.assign(new Error(message), { status: 400 });
}

function normalizeProfile(profile = {}, previous) {
  const deliveryMode = profile.deliveryMode ?? profile.rules?.deliveryMode ?? previous?.deliveryMode ?? "daily";
  if (!deliveryModes.includes(deliveryMode)) throw invalid("Invalid delivery mode.");
  let webhook = String(profile.slackWebhookUrl ?? previous?.slackWebhookUrl ?? "").trim();
  if (webhook === "********") webhook = previous?.slackWebhookUrl || "";
  if (webhook === "__DELETE_SECRET__") webhook = "";
  if (webhook && !validSlackWebhook(webhook)) throw invalid("Use a Slack incoming webhook URL.");
  return {
    profileId: String(profile.profileId || randomUUID()),
    displayName: String(profile.displayName || "").trim() || "Reviewer",
    enabled: profile.enabled === true,
    emailRecipients: String(profile.emailRecipients || "").trim(),
    slackWebhookUrl: webhook,
    rules: { ...normalizeRules(profile.rules || {}), deliveryMode }
  };
}

function normalizeRules(rules = {}) {
  return {
    channels: normalizeList(rules.channels),
    testTypes: normalizeList(rules.testTypes),
    statuses: normalizeList(rules.statuses)
  };
}

function normalizeList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item).trim()).filter(Boolean);
  return String(value || "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}
