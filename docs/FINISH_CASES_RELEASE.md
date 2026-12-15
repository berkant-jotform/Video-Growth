# Finish cases: 8.0.0 / Studio Watcher 2.2.0

Baseline: aec9a6d (7.1.4), 2026-12-15. The app and watcher use separate versions.
Package SHA-256: 39a25d9b31d501f2512f969afa6dfe905348a92cf184c3da8832ff603924e989.

## Release rehearsal

- Isolated PostgreSQL with read-only copies of test, source and action rows. No source edits,
  external deliveries, Vercel Blob writes or historical repairs. Live Studio was not simulated
  as independent proof of a successful signed-in background read.
- Previous release: 328 tracked tests plus two unlinked bell events. The old dashboard counted
  both as confirmed. Candidate: identical tracked IDs and 330 total, 9 confirmed and 2 possible
  (Chatbot and PDF Editor, Jotform), 11 reviewable, no new confirmations. Same case IDs in
  Review and unfiltered notification inputs. Actual recipients still depend on profiles.
- Synthetic fresh notifications for 47 older Jotform titles with no finish date: all 47
  surfaced as possible retests instead of inheriting Done. No claim that these are real misses.
- Full public source read with private preview fallback: 972 title and 147 thumbnail rows,
  300 asset references, 288 files, zero broken references, 2/2 eligible comparisons.
  No added or removed active IDs, no change in 345 action records including one undo.
  Kept 28 missing source records for review and one ambiguous yearless record unchanged.
- Historical preview: no proven automatic redirect or detach. No production repair IDs.
  Isolated repair tests exercise restore, stale plan, conflicting late edits and reversal.
- Upgrade check: an existing finish-cases marker did not guarantee the release audit table
  existed. Cold startup now verifies the table and repairs it even with a current marker.
- npm test with Chrome fixtures: 620 passed, zero skipped. npm run build and git diff --check passed.
  Mocked Chrome checks: 1024/1280/1440/1920 widths, Classic and Board, long titles,
  Activity, correction drawer, scoped review, full refresh request, History search.
- These counts describe a snapshot. They are never product constants.

## Operations

- Daily use: Check now. Possible finishes appear immediately. A targeted read requires
  a supported extension, an open watched channel, provable video identity and a valid
  lease. A page that cannot distinguish attempts leaves the case open. Check Activity
  for current state, History for decisions. Use Everything for the supplemental Possible
  Finishes sheet; those signals aren't additional measured test outcomes.
- Settings: see TEAM_ACCESS.md. Provision only from a private owner terminal. Do not
  put a private key in chat. Existing profiles retain their schedule. Never enable a real
  delivery or change a recipient as part of QA. Review uncertain deliveries before retry.
- Targeted verification and delivery use authenticated activity, not an always-running
  process. Cron requires CRON_SECRET. The independent 21-day comparison window starts
  on the first readable witness from a compatible watcher. Check Activity on days
  1, 7 and 21. Missing verified hours are coverage gaps, not evidence of no finishes.
- Historical repair is opt-in operational work, not part of a GET or scanner refresh.
  Use scripts/finish-repair.mjs with a private snapshot, rehearsal, explicit evidence IDs
  and checksum. Never restore an old database over later decisions.
- Recovery: set DISABLE_TARGETED_CHECKS=1 and DISABLE_FINISH_ALERTS=1 and redeploy
  to suspend new targeted work and outbox processing. Let outstanding leases expire.
  Keep the case tables, inbox reader and action history when reverting presentation
  changes. Do not roll back to a reader that ignores reviewer corrections. Check the
  case IDs, protected decisions, queue count and delivery ledger again after recovery.
