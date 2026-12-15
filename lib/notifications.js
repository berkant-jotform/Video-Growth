import { emailSubject, filterQueue, verificationReady } from "./notification-rules.mjs";
import { istanbulDay, manualCheckView } from "./manual-checks.mjs";
import { canonicalChannelName } from "./channels.mjs";
import { buildUnregisteredRuns } from "./unmatched-studio-runs.mjs";
import { studioDestination } from "./studio-url.mjs";
import addressParser from "nodemailer/lib/addressparser/index.js";
import nodemailer from "nodemailer";
import { fetchWithTimeout } from "./fetch.js";
import { highestShareDescription, resultDisplayLabel } from "./result-semantics.mjs";

export async function digestSnapshot() {
  const { listInbox } = await import("./inbox.js");
  const { summarizeQueue } = await import("@/lib/repository.js");
  const { getAppConfig } = await import("@/lib/config.js");
  const { listNotificationProfiles } = await import("@/lib/notification-profiles.js");
  const [config, profiles, queue] = await Promise.all([
    getAppConfig(), listNotificationProfiles({ forDelivery: true }), listInbox()
  ]);
  return { config, profiles, queue, summarizeQueue };
}

export function digestRows({ queue, unmatchedEvents }) {
  return [...queue, ...buildUnregisteredRuns(unmatchedEvents)].filter(verificationReady).map((run) => ({
    ...run, studioUrl: studioDestination(run)
  }));
}

function matchingRows(queue, rule) {
  const channels = (rule.channels || []).map(canonicalChannelName);
  return filterQueue(queue.map((run) => ({
    ...run, channel: canonicalChannelName(run.channel) || run.channel
  })), { ...rule, channels });
}

export async function browserDigest(profileId) {
  const snapshot = await digestSnapshot();
  const { config, profiles, summarizeQueue } = snapshot;
  const profile = profiles.find((item) => item.profileId === profileId);
  if (!profile) throw Object.assign(new Error("Save this profile before previewing."), { status: 404 });
  const rule = profile.rules || config.notificationRules?.browser || {};
  return formatDigest("browser", rule, profile, matchingRows(digestRows(snapshot), rule), summarizeQueue);
}

export function formatDigest(method, rule, profile, filteredQueue, summarizeQueue, { alreadyAlerted = 0, immediate = false } = {}) {
  const sections = digestSections(filteredQueue);
  const summary = { ...summarizeQueue(filteredQueue), confirmedFinished: sections.confirmed.length,
    possibleFinishes: sections.possible.length, unregisteredSignals: sections.unmatched.length, alreadyAlerted };
  const subject = emailSubject(summary, profile);
  const lines = compactLines([
    immediate ? "YouTube A/B Tests alert" : "YouTube A/B Tests digest",
    "",
    `Confirmed finishes: ${summary.confirmedFinished}`,
    `Possible finishes: ${summary.possibleFinishes}`,
    alreadyAlerted ? `Previously alerted: ${alreadyAlerted}` : "",
    `Manual checks: ${summary.pastDueCheck}`,
    summary.historicalManual ? `Historical checks: ${summary.historicalManual}` : "",
    `Possible retests: ${summary.possibleRetest}`,
    "",
    profile?.displayName ? `Profile: ${profile.displayName}` : "",
    method !== "all" ? `Method: ${labelStatus(method)}` : "",
    ruleText(rule),
    "",
    ...textSection("Confirmed finished", sections.confirmed, 8),
    ...textSection("Possible finish: verify in Studio", sections.possible, 8),
    ...textSection("Studio notifications: no unique match", sections.unmatched, 8),
    ...textSection("Applied change observed", sections.observed, 6),
    ...textSection("Needs manual check", sections.pastDue, 4),
    ...textSection("Historical checks", sections.historical, 4),
    ...textSection("Other matching tests", sections.other, 4),
    sections.pastDue.length > 4 ? `+ ${sections.pastDue.length - 4} more manual checks in the dashboard` : ""
  ]);
  return {
    summary,
    subject,
    text: lines.join("\n"),
    html: buildDigestHtml({ summary, sections, profile, rule, immediate }),
    top: [...sections.confirmed, ...sections.possible, ...sections.unmatched, ...sections.observed, ...sections.pastDue, ...sections.historical].slice(0, 12)
  };
}

function emailSender(config) {
  const transporter = nodemailer.createTransport({
    host: config.smtpHost,
    port: Number(config.smtpPort || 587),
    secure: Number(config.smtpPort || 587) === 465,
    auth: {
      user: config.smtpUsername,
      pass: config.smtpPassword
    },
    connectionTimeout: 12_000,
    greetingTimeout: 12_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true
  });

  return async (to, digest) => {
    const info = await transporter.sendMail({
      from: config.smtpFrom || config.smtpUsername, to,
      subject: digest.subject, text: digest.text, html: digest.html
    });
    if (!smtpAccepted(info) && (info?.accepted?.length || info?.pending?.length)) {
      throw new Error("Uncertain email delivery");
    }
    return smtpAccepted(info);
  };
}

export function smtpAccepted(info) {
  return Boolean(info?.accepted?.length && !info.rejected?.length && !info.pending?.length);
}

function destinations(method, value) {
  const raw = String(value || "").trim();
  if (!raw) return [];
  if (method === "slack") return [raw];
  const addresses = addressParser(raw.replace(/[;\n]+/g, ","), { flatten: true });
  return addresses.length ? addresses.map((item) => item.address.trim().toLowerCase()) : [""];
}

export function planTargets({ config, profiles, queue, legacyEnabled = true }, method, mode = "daily") {
  const email = method === "email";
  const field = email ? "emailRecipients" : "slackWebhookUrl";
  // A disabled or empty profile must never fall through to a broader legacy list.
  const recipients = profiles.length || !legacyEnabled ? profiles : [{
    enabled: true, [field]: email ? config.digestEmailRecipients : config.slackWebhookUrl,
    rules: config.notificationRules?.[method] || {}
  }];
  const targets = new Map();
  for (const profile of recipients) {
    if (!profile.enabled || !profile[field]?.trim()) continue;
    const timing = profile.deliveryMode || profile.rules?.deliveryMode || "daily";
    if (timing !== mode && timing !== "both") continue;
    const matched = matchingRows(queue, profile.rules || {});
    for (const address of new Set(destinations(method, profile[field]))) {
      const target = targets.get(address) || { address, profiles: [], rows: new Map() };
      target.profiles.push(profile);
      for (const row of matched) target.rows.set(row.caseId || row.testId || row.testRunId, row);
      targets.set(address, target);
    }
  }
  return [...targets.values()];
}

async function deliver(snapshot, method, senders) {
  const { config, summarizeQueue } = snapshot;
  const targets = planTargets(snapshot, method);
  const email = method === "email";
  const configured = !email || Boolean(config.smtpHost && config.smtpUsername && config.smtpPassword);
  // Supplied snapshots are previews/fixtures only. Real delivery always uses the ledger.
  const send = senders[method];
  const results = [];
  // Bounded concurrency, one message per destination, never an exposed To list.
  let next = 0;
  async function worker() {
    while (next < targets.length) {
      const index = next++;
      const { address, profiles, rows } = targets[index];
      const item = { profileIds: profiles.map((p) => p.profileId).filter(Boolean), matched: rows.size };
      try {
        if (!configured || (email && !/^[^@\s]+@[^@\s]+$/.test(address))) {
          results[index] = { ...item, ok: false, reason: configured ? "invalid_recipient" : "sender_unconfigured" };
        } else if (!rows.size) {
          results[index] = { ...item, ok: true, skipped: true, reason: "no_matches" };
        } else {
          const profile = profiles.length === 1 ? profiles[0] : null;
          const digest = formatDigest(method, profile?.rules || { combined: true }, profile,
            [...rows.values()], summarizeQueue);
          const ok = await send(address, digest);
          results[index] = ok === true ? { ...item, ok: true } :
            { ...item, ok: false, reason: "delivery_rejected" };
        }
      } catch {
        results[index] = { ...item, ok: false, reason: "delivery_error" };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(targets.length, 4) }, worker));
  const failed = results.filter((item) => !item.ok).length;
  const sent = results.filter((item) => item.ok && !item.skipped).length;
  return { ok: !failed, channel: email ? "smtp" : "slack", sent, failed,
    skipped: targets.length - failed - sent, targets: targets.length, results };
}

export async function sendDigestBatch(snapshot, senders = {}) {
  if (!snapshot) {
    const { drainAlerts } = await import("./alert-outbox.js");
    return drainAlerts({ daily: true });
  }
  const source = snapshot;
  const data = { ...source, queue: digestRows(source) };
  const [slack, smtp] = await Promise.all(["slack", "email"].map(async (method) => {
    try {
      return await deliver(data, method, senders);
    } catch {
      return { ok: false, sent: 0, failed: 1, skipped: 0, targets: 0, reason: "channel_error" };
    }
  }));
  const sent = slack.sent + smtp.sent;
  const failed = slack.failed + smtp.failed;
  const skipped = slack.skipped + smtp.skipped;
  const status = failed ? (sent ? "partial" : "failed") : sent ? "sent" :
    skipped ? "no_matches" : "no_destinations";
  return { ok: !failed, status, sent, failed, skipped, slack, smtp };
}

export function validSlackWebhook(value) {
  return /^https:\/\/hooks\.slack(?:-gov)?\.com\/services\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+\/[A-Za-z0-9_-]+$/.test(value);
}

export async function sendAlert(config, method, address, digest) {
  if (method === "slack") return sendSlack(address, digest);
  if (!config.smtpHost || !config.smtpUsername || !config.smtpPassword ||
      !/^[^@\s]+@[^@\s]+$/.test(address)) return false;
  return emailSender(config)(address, digest);
}

async function sendSlack(webhookUrl, digest) {
  if (!validSlackWebhook(webhookUrl)) return false;
  const response = await fetchWithTimeout(webhookUrl, {
    method: "POST", redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: digest.text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;"),
      mrkdwn: false, unfurl_links: false, unfurl_media: false }),
    timeoutMs: 12_000
  });
  if (response.status === 429) throw Object.assign(new Error("Rate limited"), { retryable: true });
  if (response.status >= 500) throw new Error("Uncertain Slack delivery");
  if (!response.ok) return false;
  if ((await response.text()).trim() !== "ok") throw new Error("Uncertain Slack delivery");
  return true;
}

function ruleText(rule = {}) {
  if (rule.combined) return "Filters: combined matching profiles";
  const parts = [];
  if (rule.channels?.length) parts.push(`channels: ${rule.channels.join(", ")}`);
  if (rule.testTypes?.length) parts.push(`types: ${rule.testTypes.join(", ")}`);
  if (rule.statuses?.length) parts.push(`statuses: ${rule.statuses.join(", ")}`);
  return parts.length ? `Filters: ${parts.join(" | ")}` : "Filters: all shared queue items";
}

function labelStatus(status) {
  if (status === "unknown") return "Not specified by Studio";
  return String(status || "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function digestSections(queue) {
  const today = istanbulDay(new Date());
  return {
    confirmed: queue.filter((run) => run.queueStatus === "confirmed_finished" && (!run.unregistered || run.caseId)),
    possible: queue.filter((run) => run.queueStatus === "possible_finish"),
    unmatched: queue.filter((run) => run.unregistered && !run.caseId && run.queueStatus !== "possible_finish"),
    observed: queue.filter((run) => run.queueStatus === "applied_change_observed"),
    pastDue: queue.filter(run => manualCheckView(run, today) === "past_due_check"),
    historical: queue.filter(run => manualCheckView(run, today) === "historical_manual"),
    other: queue.filter((run) => !["possible_finish", "confirmed_finished", "applied_change_observed", "past_due_check"].includes(run.queueStatus))
  };
}

function textSection(title, runs, limit) {
  if (!runs.length) return [];
  return [
    `${title}:`,
    ...runs.slice(0, limit).map((run) => {
      const name = run.videoTitle || run.currentYoutubeTitle || run.videoId || "Untitled video";
      return `- ${run.channel || "Unknown channel"} | ${labelStatus(run.testType)} | ${digestRunStatus(run)} | ${name}${run.studioUrl ? ` | ${run.studioUrl}` : ""}`;
    }),
    ""
  ];
}

function buildDigestHtml({ summary, sections, profile, rule, immediate }) {
  const actionCount = summary.confirmedFinished + summary.appliedChangeObserved;
  const dashboardUrl = appBaseUrl();
  return `<!doctype html>
<html>
  <body style="margin:0;background:#f4f6f8;color:#162026;font-family:Inter,Arial,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f6f8;padding:28px 0;">
      <tr>
        <td align="center">
          <table role="presentation" width="680" cellspacing="0" cellpadding="0" style="width:680px;max-width:calc(100vw - 28px);background:#ffffff;border:1px solid #dfe6ec;border-radius:14px;overflow:hidden;">
            <tr>
              <td style="padding:24px 26px;background:#10161b;color:#f7fafc;">
                <div style="color:#ff4b5f;font-size:12px;font-weight:800;text-transform:uppercase;">YouTube A/B Tests</div>
                <h1 style="margin:6px 0 0;font-size:28px;line-height:1.1;">${escapeHtml(profile?.displayName || "Test finish")} ${immediate ? "alert" : "digest"}</h1>
                ${summary.alreadyAlerted ? `<p>Previously alerted: ${summary.alreadyAlerted}</p>` : ""}
                <p style="margin:10px 0 0;color:#aeb8c2;font-size:14px;">${escapeHtml(ruleText(rule))}</p>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 26px;">
                ${metricGrid([
                  ["Possible finishes", summary.possibleFinishes],
                  ["Confirmed tests", sections.confirmed.length],
                  ["Observed", summary.appliedChangeObserved],
                  ["Manual checks", summary.pastDueCheck]
                ])}
                ${dashboardUrl ? `<p style="margin:0 0 18px;"><a href="${escapeAttribute(dashboardUrl)}" style="display:inline-block;background:#10161b;color:#ffffff;text-decoration:none;border-radius:8px;padding:11px 14px;font-size:13px;font-weight:850;">Open dashboard</a></p>` : ""}
                ${htmlSection("Possible finish", sections.possible, "Verification was inconclusive. This may be a repeat.", 8, "#b7791f")}
                ${htmlSection("Ready to check in Studio", sections.confirmed, "These have a real finish signal.", 8, "#d92d3f")}
                ${htmlSection("Studio notifications: no unique match", sections.unmatched, "Only the notification is confirmed. No test run has been assigned.", 8, "#b7791f")}
                ${htmlSection("Applied change observed", sections.observed, "YouTube metadata changed; verify in Studio.", 6, "#1d6fd6")}
                ${htmlSection("Needs manual check", sections.pastDue, "Secondary queue. These are not confirmed finished; sample shown only.", 4, "#b7791f")}
                ${htmlSection("Historical checks", sections.historical, "Older tests without confirmed results.", 4, "#53616d")}
                ${htmlSection("Other matching tests", sections.other, "Additional statuses selected for this digest.", 4, "#53616d")}
                ${sections.pastDue.length > 4 ? `<div style="margin:14px 0 0;padding:12px 14px;border:1px solid #dfe6ec;border-radius:10px;background:#f8fafb;color:#53616d;font-size:13px;line-height:1.45;"><strong style="color:#162026;">${sections.pastDue.length - 4} more manual checks</strong><br>Use the dashboard filters for the full list instead of reviewing all manual checks from email.</div>` : ""}
                ${!actionCount && !summary.pastDueCheck && !summary.possibleFinishes && !summary.alreadyAlerted ? `<p style="margin:18px 0;color:#697783;font-size:15px;">No urgent finished tests matched this profile.</p>` : ""}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

function metricGrid(items) {
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:0 0 22px;">
    <tr>
      ${items.map(([label, value]) => `<td style="width:25%;padding:0 8px 0 0;">
        <div style="border:1px solid #dfe6ec;border-radius:10px;padding:12px;background:#f8fafb;">
          <div style="color:#6d7a86;font-size:11px;font-weight:800;text-transform:uppercase;">${escapeHtml(label)}</div>
          <div style="font-size:24px;font-weight:850;margin-top:4px;">${Number(value || 0)}</div>
        </div>
      </td>`).join("")}
    </tr>
  </table>`;
}

function htmlSection(title, runs, note, limit, accent) {
  if (!runs.length) return "";
  return `<div style="margin-top:22px;">
    <h2 style="margin:0;font-size:18px;line-height:1.2;">${escapeHtml(title)}</h2>
    <p style="margin:5px 0 12px;color:#697783;font-size:13px;">${escapeHtml(note)}</p>
    ${runs.slice(0, limit).map((run) => htmlRunCard(run, accent)).join("")}
  </div>`;
}

function htmlRunCard(run, accent) {
  const name = run.videoTitle || run.currentYoutubeTitle || run.videoId || "Untitled video";
  const status = digestRunStatus(run);
  const studio = run.studioUrl
    ? `<a href="${escapeAttribute(run.studioUrl)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;border-radius:8px;padding:8px 11px;font-size:12px;font-weight:800;">Open Studio</a>`
    : "";
  return `<div style="border:1px solid #dfe6ec;border-left:4px solid ${accent};border-radius:10px;padding:13px 14px;margin:10px 0;background:#ffffff;">
    <div style="color:#6d7a86;font-size:11px;font-weight:850;text-transform:uppercase;">${escapeHtml(run.channel || "Unknown channel")} · ${escapeHtml(labelStatus(run.testType))} · ${escapeHtml(status)}</div>
    <div style="font-size:15px;font-weight:820;line-height:1.3;margin:5px 0 10px;">${escapeHtml(name)}</div>
    <table role="presentation" cellspacing="0" cellpadding="0" style="width:100%;">
      <tr>
        <td style="width:1%;white-space:nowrap;padding:0 10px 0 0;">${studio}</td>
        <td style="color:#7b8792;font-size:12px;line-height:1.3;vertical-align:middle;">${escapeHtml(run.videoId || "")}</td>
      </tr>
    </table>
  </div>`;
}

function digestRunStatus(run) {
  if (run.queueStatus === "possible_finish") return "Possible finish; may be a repeat";
  if (run.unregistered && !run.caseId) return "Studio notification only: no unique match";
  if (run.queueStatus === "confirmed_finished") {
    if (run.result && run.result !== "unknown") {
      const winner = run.result === "winner" && run.explicitWinnerVariant
        ? ` ${run.explicitWinnerVariant}`
        : "";
      return `${resultDisplayLabel(run.result)}${winner}`;
    }
    return highestShareDescription(run.highestShareVariant) || "Confirmed finished · result unknown";
  }
  if (run.queueStatus === "applied_change_observed") return "Applied change observed";
  if (run.queueStatus === "past_due_check") {
    return manualCheckView(run, istanbulDay(Date.now())) === "historical_manual" ? "Historical check" : "Needs manual check";
  }
  return labelStatus(run.queueStatus || run.status);
}

function compactLines(lines) {
  return lines.filter((line, index, all) => line || all[index - 1]);
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function escapeAttribute(value) {
  return escapeHtml(value).replace(/'/g, "&#39;");
}

function appBaseUrl() {
  const explicit = process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || "";
  if (explicit) return explicit.replace(/\/+$/, "");
  const vercelUrl = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || "";
  return vercelUrl ? `https://${vercelUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "")}` : "";
}
