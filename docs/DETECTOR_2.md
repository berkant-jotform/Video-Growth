# Test Finish Detector 2.0

Dashboard release 7.1.2 and Studio extension 2.1.4. These are separate version numbers.
Verify deployment through the app status version and the actual extension download, not the source version alone.

## Daily use

Auto checks the primary channel selected for this browser plus configured channels that already have Studio tabs open. Manual selection overrides Auto for the check. If an editor cannot be identified, select a channel explicitly or restore the sleeping tab and retry. A truncated notification list is partial even if some finishes were delivered.

The check result counts newly confirmed logical tests in the checked scope after both reads. Activity reports the earlier all-channel queue snapshot separately. When a source is unavailable, only fresh rows can receive new automatic matches and missing rows are not retired.

1. In Manage > Extension, configure each channel with the Studio channel URL for that account. Do not use a video page as a channel ID. Add new channels here; renaming a sheet is not a channel configuration change.
2. Keep Chrome signed in to Studio. Select channels and leave Test type on All to include notifications that do not specify a type. Check now coordinates the extension and the data refresh. Closing the popup does not cancel the worker. Stop check cancels outstanding work, not already committed evidence.
3. Expand Studio coverage. A verified read requires the right channel, a readable notification surface and delivery confirmation. Online only means the extension checked in. Partial, pending or missing is not a zero-result scan. 'Check open tabs only' will not open a fallback. Normal scans may recover a missing Studio channel in the background when enabled.
4. Open Ready to review or Studio only. The latter overlaps Ready; do not add the counters. A valid Studio finish can be reviewed without any sheet entry. Type unknown means Studio did not say which test it was. Check Studio before deciding; the reviewer decision is not a measured winner. Review session carries the selected channel.
5. A sheet row may appear later. Only a compatible, unique link can carry the decision across. If multiple tests could have finished, the notification remains separate. A later retry must not close both. Use History for corrections and the immediate Undo for the last save.
6. Open Activity for recent Studio jobs, background receipts and source refreshes. Issues only includes incomplete and interrupted checks. Copy summary includes the reference, not provider output. Older scans may lack scope and legacy browsers cannot verify coverage. A logged receipt describes the read at that time, not current coverage.
7. With browser permission, checks initiated from the dashboard can notify you on completion while the dashboard remains open in the background. Closing the page ends those alerts, not the worker. Scheduled scan and digest status is separate under Notifications.

## 21-day verification

Studio's inbox can contain only news and creator updates. Visible rows under All are positive read evidence even when none of the rows is an A/B finish. A tab alone, a hidden inbox, a loading panel or a filtered category is not. Both new and already-read A/B notifications are eligible, and ordinary notification text is not sent as a test result.

Open Activity > 21-day verification. The first readable all-type sample starts one shared window. Installation, login and heartbeat alone do not start it. Leave Chrome running, signed in, with passive checks enabled. The popup and dashboard can close. Missing accounts, sleeping computers and unreadable panels can leave gaps. The final two hours after the window are for retries.

An independent reader samples known English finish sentences from the same visible Studio surfaces, including accessibility labels and scroll passes. Only the channel receipt, bounded title, outcome and age are kept in the audit. This does not verify tests YouTube never surfaced, unrecognized wording, or the accuracy of a reported winner. It measures the delivery and linking of visible evidence, not all tests in existence. The observer cannot create a finish, change reviewer decisions or write to YouTube or Sheets.

Each distinct channel, full title, outcome and overlapping time range is counted once. An ambiguous time or conflicting test link is uncertain. A missed delivery has two hours to arrive. The report separates recovered late arrivals and previously stored events from newly stored matches. An hourly slot is only verified with a complete independent sample and committed receipt. Coverage begins with a channel's first qualifying attempt; new channels have separate histories. Missing hours are unknown, not zero finishes. A removed watcher can remain in the historical report.

The read-only local report runs with `node --env-file=.env.production.local scripts/studio-audit-status.mjs`. It never initializes schema or prints titles, raw notifications or credentials. Codex checks this report independently of team email, Slack and Vercel cron. Do not turn on team digests to run verification.

## Evidence boundaries

- Studio bell notifications and verified status elements are the primary source. No YouTube or Google Sheet writes. The public metadata API does not expose private Test & Compare results.
- Observed B/C changes are not finishes. A 14-day age only creates a manual check, never a winner, confirmation or normal actionable alert. A sheet's explicit result can close its own test.
- A successful read covers the visible notification surface, not every historical YouTube test. The browser, account access and a notification or readable test status are still required. Missing or expired notifications with no row cannot be reconstructed reliably. Keep the Studio-only inbox visible; there is no guarantee of instant detection.
- Duplicate handling distinguishes native notification IDs, test type and occurrence evidence. Relative ages are approximate; capture time is not finish time. Contradictory outcomes are disputed, not selected by recency.
- A new tab needs identifiable A/B headers and source identity. Preserve the exact Google tab name, including spaces. Gids are preferable to names; a rename without a stable ID may require review. Treat a replay of a different tab, an unreadable sheet or an unrecognized layout as incomplete. The Manuel Podo old/new comparison format needs confirmation of its meaning; do not derive separate tests or a channel from that tab name.
- Missing source rows are proposed for review after a full refresh, not automatically deleted. Review scan counts and tab health before any historical retirement. An inaccessible linked workbook still needs upstream access.
- Use smaller active-tab XLSX snapshots in Uploads for image-heavy sheets. The workbook size limit remains. Blob access is required for hosted previews. Rebuild legacy previews to use verified image identities. Do not reuse images by row number alone.

## Rollout and rollback

1. Snapshot Postgres and retain the previous server build and unpacked extension folder. Use a separate database branch, separate connector identity and no real notification destinations for rehearsal. Test the schema initialization on the clone before serving traffic. The schema revision gate batches DDL in a transaction, including preview assets and per-scan receipts. Do not point a local dev server or migration script at production.
2. Decide team access before rollout. See [TEAM_ACCESS.md](TEAM_ACCESS.md). Without APP_TEAM_ALLOWLIST the compatibility default still permits the legacy sign-in and management model. Verify reviewer/admin roles and session invalidation on staging. Configure the authenticated cron and inspect provider status per [NOTIFICATION_OPS.md](NOTIFICATION_OPS.md).
3. With a test copy, compare active counts, dispositions, actions, logical IDs, retirement preview, analytical scopes and conflicting evidence. Rehearse a renamed tab, trailing spaces, changed row order, missing tab, late sheet entry, overlapping types and a genuine retest. Do not apply historical changes based on a count difference alone.
4. Deploy server first. After verifying the API, update the existing unpacked folder in place using the verified package and reload it in Chrome once. Do not remove the extension or reset local storage; check for pending older outbox entries. Reload the dashboard. An old heartbeat cannot supply v2 verification.
5. On Jotform, AI Agents Podcast, AI Agents and Apps compare the bell with per-channel receipts. Verify a known title finish, thumbnail finish, a case without a sheet entry, empty list, wrong account, duplicate tabs, scoped then all-channel scan, popup close, late job, one delivery interruption with retry, Stop and restart. Compare the event disposition with the actual Studio page. Confirm one scheduled scan and delivery only with approved destinations.
6. On regressions pause scans, deliveries and reviewer writes before restoring the previous release and matching extension package. Preserve unsent evidence. Leave additive tables intact. Code rollback does not reverse data changes. Reconcile any writes made since snapshot before attempting data restore. Do not resume legacy reviewer writes until protecting the new priorVersions metadata: legacy resolution updates can replace it.

## Local verification, December 15, 2026

- 407 tests passed with the optional local Chromium popup and options checks enabled. The isolated production build passed. The extension updater dry run verified the package without changing the installed extension.
- An encrypted snapshot restored to isolated PostgreSQL. The upgrade left existing table contents unchanged. Concurrent schema startup and a long but recently active scan were also exercised. The live migration does not retire or resolve historical tests.
- Browser fixtures covered the Board at 1440, 1280, 1190, 900 and 390 px without document overflow. Also checked Classic, coverage, dialogs, dark/light mode, Review, History, Extension, Settings, Notifications and Uploads at 1440 px. No uncaught page errors. Simulated checks are not live account acceptance.
- The visible inbox checks a lightweight revision every minute and on return. It can pick up a colleague's work without starting another Studio scan. A focus test picked up a changed revision. With two distinct reviewers only the requesting reviewer saw Stop. Use team access for verified reviewer identities.
- Review distinguishes recorded sheet dates, estimated Studio timing and detector observation time. Selecting a variant is a draft until Save decision.

## Baseline comparison, December 14, 2026

- 350 automated tests, including isolated PostgreSQL (PGlite) repository and concurrency tests, worker harnesses and mock providers. Isolated Next production build and git diff whitespace check passed. Both extension ZIPs matched all 15 source files.
- Synthetic Chromium check at 1440, 1200, 900 and 390 px. Classic, Board, Studio only, coverage details and a channel-scoped Review submission were exercised without live API calls.
- Read-only queue replay on one shared snapshot with no simulated coverage: 313 to 328 logical cards, 9 confirmed unchanged, no IDs duplicated or removed. Added 14 missing-data rows and 1 observed change. 263 manual checks are not confirmations. New queue SELECT execution about 100 ms on that replay, not an end-to-end speed claim.
- History dry run retained 1,760 tests in Everything. The narrower completed scope changed from 1,118 to 1,067. Review the 51 exclusions and changes to source, share and conflict attribution before publishing revised historical numbers. No live history repair performed.
- This QA does not establish live Studio capture, cloud migrations, permission changes, production cron invocation, inbox receipt, signed-in end-to-end latency or automatic recovery of all old signals.
