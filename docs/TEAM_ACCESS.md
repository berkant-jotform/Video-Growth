# Optional team access

Detector, scanning, review and history keep the existing sign-in flow. With
`APP_TEAM_ALLOWLIST` absent or empty this means initials or a shared password.
Neither grants administrative access. **Before rollout**, verify that an owner
has a working team administrator account or configure a separate unlock key.
Without either, sensitive controls stay locked; saved delivery settings are not reset.

## Separate administrator key

For an initials-only installation with no environment key, the database owner can
run `node --env-file=.env.production.local scripts/provision-owner.mjs` in a private
terminal instead. Store the key in a password manager, then enter it in Settings.
Only its digest is stored. The command refuses to overwrite an existing owner key.
For rotation, set an environment key and remove the old database entry. Team
mode never uses the database fallback. There is no web endpoint to provision it.

1. Keep the existing login configuration and `DATABASE_URL`. Generate a fresh
   32-byte random key using the private terminal command in step 2 below.
   Do not reuse a team key, shared password, session secret or device token.
2. Keep the 43-character private key in the owner's password manager. Put only
   its 64-character lowercase SHA-256 hex digest in the **server** environment
   as `APP_ADMIN_KEY_HASH`. Never use a public environment variable or dashboard
   setting. Restart the app with the updated environment on every instance.
3. Sign in normally. Open Settings and enter the private key for a 15-minute
   unlock. **Lock settings** or sign out to end it earlier. The key route
   permits ten attempts per minute across the deployment. Verified team
   administrators use their existing session without entering this key.
4. To recover a lost key, provision a new one and replace the hash across all
   instances. Removing the hash disables key unlocks. Existing grants are bound
   to both the login cookie and the configured hash. Do not restore an old hash.

Server logs contain action names and pseudonymous actor references, not keys,
addresses or submitted settings. A legacy actor name is not a verified identity.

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
- Configuration, connector tokens and pairing management, workbook uploads
  (including client token generation), recipient changes, test previews and
  manual digests require administrator access. Missing sessions return 401;
  locked sessions receive 403. Extension pairing claim still requires the
  single-use code, not a browser session. Detector can read its matching
  browser rules without receiving delivery credentials or recipients.
- Team cookies last 12 hours. Removing an account, changing its role or rotating
  its key invalidates its previous session against the updated configuration.
  Rotate the signing secret to invalidate all sessions. Do not reuse old keys.
- Test a wrong key and a removed account before rollout. Keep a recovery path
  through the environment manager. To repair a broken allowlist, restore a
  known-good configuration and restart. Removing the allowlist deliberately
  restores legacy sign-in; first verify upstream restrictions, the legacy
  password gate and session-secret rotation. Never use an empty allowlist as
  an emergency access deny switch.

Local checks: `node --test test/session-token.test.mjs test/team-access.test.mjs test/sensitive-admin.test.mjs`.
The tests use fixtures, not a deployed account or database.
