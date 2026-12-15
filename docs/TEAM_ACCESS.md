# Optional team access

No configuration change is required for an existing deployment. With
`APP_TEAM_ALLOWLIST` absent or empty, access stays as before: initials only,
or the existing shared password if configured. Neither verifies an individual.
Signing an initials-only cookie alone does not verify a reviewer. In legacy mode
every signed-in user retains management access.

## Enable on an isolated deployment first

1. Set a private, random `SESSION_SECRET` (at least 32 characters). Use a
   separate secret from all personal keys and from the shared password.
2. Generate a different personal access key per person using a private local
   terminal, once per account. This example prints a secret; never paste its
   output into tickets, logs, chat or version control.

   ```sh
   node -e 'const c=require("node:crypto"), key=c.randomBytes(32).toString("base64url"); console.log("Private key:", key); console.log("keyHash:", c.createHash("sha256").update(key).digest("hex"))'
   ```

3. Give each person only their own 43-character key through your approved secret
   manager. These are high-entropy access keys, not human passwords. Only the
   lowercase SHA-256 hex digest goes in the allowlist.
4. Set the server-only environment variable `APP_TEAM_ALLOWLIST` to a JSON
   array. Replace both placeholders before enabling it:

   ```json
   [
     {"actorName":"Lead","role":"admin","keyHash":"<first 64-character hex digest>"},
     {"actorName":"QA","role":"reviewer","keyHash":"<second 64-character hex digest>"}
   ]
   ```

Use unique names (case-insensitive, normalized, max 80 characters), unique
keys and at least one administrator. Prefer a second administrator for recovery.
Use the same actor name as the person's notification profile. A nonempty
invalid configuration blocks login instead of falling back to initials.
Team mode ignores the legacy shared password and rejects old sessions.
The login page takes the account name and personal key. The stored account
name, not the submitted spelling, identifies the reviewer.

## Permissions and checks

- Verify a reviewer can open Detector and Review. Settings must show the
  administrator-only message. Verify a separate administrator can load Settings.
- In team mode all methods of `/api/config`, `/api/connector/pairings` and
  `/api/connector/tokens` require a verified admin. Missing sessions return 401;
  reviewers receive 403. Extension pairing claim still requires the pairing
  code, not a browser session.
- No other routes change permissions. Screens that also use these management
  endpoints (Extension and Notifications) may show an access error to reviewers.
  Notification, export and other existing session-only routes are not admin
  restricted by this change.
- Team cookies last 12 hours. Removing an account, changing its role or rotating
  its key invalidates its previous session against the updated configuration.
  Rotate the signing secret to invalidate all sessions. Do not reuse old keys.
- Test a wrong key and a removed account before rollout. Keep a recovery path
  through the environment manager. To repair a broken allowlist, restore a
  known-good configuration and restart. Removing the allowlist deliberately
  restores legacy permissions; first verify upstream restrictions, the legacy
  password gate and session-secret rotation. Never use an empty allowlist as
  an emergency access deny switch.

Local checks: `node --test test/session-token.test.mjs test/team-access.test.mjs`.
The tests use fixtures, not a deployed account or database.
