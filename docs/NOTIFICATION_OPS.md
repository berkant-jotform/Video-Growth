# Scheduled scan and digest

The checked-in `vercel.json` entry is `0 6 * * *` for `GET /api/cron/scan`.
This is a fixed UTC schedule. On [Vercel Hobby](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing)
the invocation can arrive during 06:00-06:59 UTC (09:00-09:59 Europe/Istanbul
under current timezone rules). This is a start window, not a delivery deadline.
The digest follows the full scan. The old `DAILY_DIGEST_TIME_LOCAL` preference
is informational only. Changing a stored preference cannot reschedule Vercel.
A deployment schedule change must also update the window in
`app/api/cron/scan/schedule.mjs` and its contract test.

## Status and failures

Notifications reads authenticated `GET /api/notifications/status`. Before 07:00 UTC
the last fully elapsed window is yesterday's; today's receipt takes precedence
when present. A missing secret, missed invocation, scan-only historical record,
stalled claim, failed scan, provider failure, partial acceptance, no destinations,
no matches and provider acceptance are different conditions. This is an on-read
health check, not an independent uptime alert. It does not prove inbox delivery.

- Check the deployed cron expression, invocation logs, and presence of the same
  nonempty `CRON_SECRET` for the scheduler and handler. Do not log the token.
  A missing secret returns 503; an incorrect bearer returns 401.
- A single reserved `app_settings` key, `ops:daily-cron-receipt`, is atomically
  claimed for the UTC day before scanning. Requests before 06:00 UTC skip;
  late same-day calls after 06:00 can claim an unclaimed day. A second
  invocation cannot resend or overwrite a later day's receipt. Only the latest
  receipt is kept. No schema change is needed.
- Cancelled, failed and scoped scans do not send. A running receipt older than
  12 minutes is interrupted. Provider rejection or a partial send returns 502.
  A timeout may happen after acceptance. Check provider records before any
  manual recovery; never clear the claim or blindly retry a partial send.
- An administrator's Send Digest Now is an independent batch, not a retry of
  failed targets. It can duplicate a scheduled message. Validate delivery only
  in an isolated environment with explicitly approved test destinations.

## Recipients

Each enabled profile filters the same queue snapshot by channel, type and
status. Each destination receives the union of its own profile matches once per
batch. Empty matches skip delivery. Emails use separate envelopes. Disabled
profiles do not trigger shared delivery. Only an empty profile table uses the
legacy shared email/Slack settings and their respective filters; deleting the
last profile can therefore restore legacy delivery. Review those settings first.
SMTP acceptance requires accepted recipients with no rejection or pending
recipients. Slack requires HTTP success and an `ok` acknowledgement.

Local tests: `node --test test/notification*.test.mjs` (fake providers and claim
store, no real scan or delivery).
