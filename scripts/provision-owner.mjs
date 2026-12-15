import {randomBytes,createHash} from "node:crypto";
import {neon} from "@neondatabase/serverless";

if (!process.stdin.isTTY || !process.stdout.isTTY || !process.env.DATABASE_URL ||
    process.env.APP_TEAM_ALLOWLIST || process.env.APP_ADMIN_KEY_HASH) {
  throw new Error("Run from a private terminal with DATABASE_URL, without team or environment administrator keys.");
}
const secret = randomBytes(32).toString("base64url");
const digest = createHash("sha256").update(secret).digest("hex");
const sql = neon(process.env.DATABASE_URL);
const rows = await sql`INSERT INTO app_settings(key,value,updated_at)
  VALUES ('admin:owner-key:v1',${digest},NOW()) ON CONFLICT DO NOTHING RETURNING key`;
if (!rows.length) throw new Error("An owner key already exists. No changes made.");
console.log("Owner key (shown once, do not share):",secret);
