const receiptKey = "ops:daily-cron-receipt";
const hour = 3600000;
const timeZone = "Europe/Istanbul";
const localTime = new Intl.DateTimeFormat("en-GB", {
  timeZone, hourCycle: "h23", hour: "2-digit", minute: "2-digit"
});

export function scheduleWindow(now) {
  const start = new Date(now);
  start.setUTCHours(6, 0, 0, 0);
  const end = new Date(start.getTime() + hour);
  return {
    day: start.toISOString().slice(0, 10), timeZone,
    utc: "06:00-06:59 UTC",
    local: localTime.format(start) + "-" + localTime.format(end.getTime() - 1),
    start: start.toISOString(), end: end.toISOString()
  };
}

export function scheduleStatus({ now = new Date(), configured, receipt, lastScan, preference, backlog }) {
  const window = scheduleWindow(now);
  const time = now.getTime();
  const due = time >= Date.parse(window.end);
  const expected = due ? window.day : scheduleWindow(time - 24 * hour).day;
  const lastStart = lastScan?.started_at ? new Date(lastScan.started_at).toISOString() : "";
  const latest = receipt?.day >= expected ? receipt : null;
  const scanObserved = lastStart.slice(0, 10) >= expected;
  const missed = !latest && !scanObserved;
  let state = latest?.status || (scanObserved ? "delivery_unknown" : "missed");
  if (latest?.status === "running" && time - Date.parse(latest.startedAt) > 12 * 60000) state = "interrupted";
  if (!configured) state = "not_configured";
  return {
    ...window, configured, expected, missed, state,
    lastStartedAt: receipt?.startedAt || lastStart,
    lastCompletedAt: receipt?.completedAt || "",
    lastScanStatus: lastScan?.status || "",
    delivery: receipt?.delivery || null,
    backlog: backlog || null,
    legacyPreference: preference && preference !== window.local.slice(0, 5) ? preference : ""
  };
}

export async function readScheduleStatus(sql, config) {
  const [row] = await sql`
    SELECT (SELECT value::jsonb FROM app_settings WHERE key = ${receiptKey}) AS receipt,
      (SELECT json_build_object(
        'waiting', count(*) FILTER (WHERE status IN ('pending','checking','sending')),
        'oldest', min(created_at) FILTER (WHERE status IN ('pending','checking','sending')),
        'uncertain', count(*) FILTER (WHERE status = 'uncertain'),
        'failed', count(*) FILTER (WHERE status = 'failed'))
        FROM alert_outbox WHERE status IN ('pending','checking','sending','uncertain','failed')) AS backlog,
      (SELECT json_build_object('started_at', started_at, 'status', status)
       FROM scan_runs WHERE actor_name = 'vercel-cron' ORDER BY started_at DESC LIMIT 1) AS scan
  `;
  return scheduleStatus({
    configured: Boolean(process.env.CRON_SECRET?.trim()), receipt: row.receipt, backlog: row.backlog,
    lastScan: row.scan, preference: config.dailyDigestTimeLocal
  });
}

// One bounded key, owned by the cron route. Never retry an ambiguous external
// delivery automatically: the provider might have accepted it before a timeout.
export async function scheduledDigest({ sql, runScan, sendDigestBatch, drainAlerts, now = new Date() }) {
  const window = scheduleWindow(now);
  if (now.getTime() < Date.parse(window.start)) return { ok: true, skipped: "before_window" };
  const claim = { day: window.day, startedAt: now.toISOString(), status: "running" };
  const acquired = await sql`
    INSERT INTO app_settings (key, value, updated_at) VALUES (${receiptKey}, ${JSON.stringify(claim)}, NOW())
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
    WHERE (app_settings.value::jsonb->>'day') < ${window.day}
    RETURNING key
  `;
  if (!acquired.length) return { ok: true, skipped: "already_claimed" };
  let scan;
  let notifications;
  // Existing delivery work must not depend on the outcome of the next sheet scan.
  if (drainAlerts) await drainAlerts().catch(() => {});
  try {
    scan = await runScan({ actorName: "vercel-cron" });
    if (scan.ok && !scan.partialScan) notifications = await sendDigestBatch();
  } catch {
    // Provider and upstream exceptions may contain destination credentials.
  }
  const delivery = notifications && {
    sent: notifications.sent, failed: notifications.failed, skipped: notifications.skipped
  };
  const status = notifications?.status ||
    (scan?.ok && !scan.partialScan ? "delivery_failed" : "scan_failed");
  const receipt = {
    ...claim, status, scanId: scan?.scanId, completedAt: new Date().toISOString(), delivery
  };
  await sql`
    UPDATE app_settings SET value = ${JSON.stringify(receipt)}, updated_at = NOW()
    WHERE key = ${receiptKey} AND value = ${JSON.stringify(claim)}
  `;
  return { ok: Boolean(notifications?.ok), status, scanId: scan?.scanId, notifications };
}
