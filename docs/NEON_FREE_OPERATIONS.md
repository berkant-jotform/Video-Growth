# Neon Free transfer incident

On December 18, 2026, the production Neon console reported 5.63 GB of
network transfer against its 5 GB monthly allowance. The next reset shown
was January 1, 2027 at 00:00 UTC. A read-only SQL probe returned HTTP 402.
No billing, connection, database, or extension settings were changed.

## What we measured

We replayed production-shaped reads against the existing encrypted
December 15 backup in isolated PGlite. Approximate decoded row JSON sizes
were 2.59 MB for a full inbox, 2.07 MB for the complete matching candidate
set, 1.04 MB for History, and 0.12 MB for Activity. These are not billed
wire bytes, and the backup cannot attribute the actual December usage to
individual routes. The largest inbox cost was reading candidates for
unlinked notifications, not storing the videos or images.

The client was fetching that inbox every 15 seconds while a case was
pending, even without changes. Connector retries loaded all candidates
before checking for an existing receipt. Audit refreshes repeatedly
transferred historical evidence.

## The cause, found December 25

Extension 2.2.0 (December 15) polls for a verification job every minute.
Each poll also called `GET /api/connector/config`, which read every active
test and every device record, whether or not a job was waiting. With 330
active tests that is about 302 KB per minute for each connected browser:
3.4 GB a month at nine hours a workday, or 9.2 GB when the computer never
sleeps, against the 5 GB allowance. The December 18 changes did not touch
this route, so the limit would have been reached again.

The server now keeps the active test list for an hour, returns it only to
a deep scan, and no longer sends device records. Extension 2.2.6 also
reuses its saved settings for 30 minutes. The server change alone covers
extensions that are not updated yet. The same replay now reads about 7 KB
per idle minute: 0.08 GB a month per browser at nine hours a workday, 0.2
GB when the computer never sleeps.

An inbox with an unlinked signal now reads only the tests it could match
(same video, or the same letters and digits in a title). A replay with
1,430 finished and running tests went from about 1.6 MB to 0.4 MB.

`test/database-transfer.test.mjs` fails when either read grows back.

## Keep the same data and features

- Review checks a small revision token first and rebuilds only on a
  change or when the verification wait expires. Detector also honors
  that deadline without forcing a rebuild on every poll. A short,
  process-local cache shares identical authenticated inbox reads; edits
  and export paths do not use that cache.
- Duplicate deliveries check receipts before loading candidates. Fresh
  matches still consider every eligible test, but use a narrower row
  projection (1.63 MB in the replay). Empty rematch and revalidation
  passes skip the candidate read.
- Automatic verification reads unresolved cases without the sheet
  inbox. Audit reads only evidence channels with actual observations;
  coverage and reconciliation rules are unchanged. Manual audit
  refresh and the read-only command remain available.
- History, notification settings, saved decisions, full exports, and
  stored evidence are retained. There is no schema or data migration.

## Restore and verify

The [Neon plan documentation](https://neon.com/docs/introduction/plans#public-network-transfer)
does not list a no-upgrade resumption path for a project suspended for
transfer. Do not switch production to the December 15 backup: it cannot
preserve newer decisions. Use Studio directly until access returns.

After reset, run a single read-only SQL probe, then the existing audit
command and a clean authenticated inbox read. Compare the last saved
decisions and confirm connector deliveries are arriving before relying
on freshness. Check the Neon console transfer delta after 24 and 48
hours, excluding any unusual manual export. Aim below roughly 130 MB
per day on average, leaving headroom for one-off work. If usage remains
high, compare route and connector request counts with the replay sizes;
do not treat SQL execution time or row estimates as metered egress.
