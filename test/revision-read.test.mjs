import test from "node:test";
import assert from "node:assert/strict";
import { revisionRead } from "../lib/revision-read.mjs";
import { DATABASE_QUOTA_MESSAGE, isDatabaseQuotaError } from "../lib/database-availability.mjs";

test("revision reads share work but expire and never serve a failed or different revision", async () => {
  let now = 1;
  let calls = 0;
  const read = revisionRead(async (value) => {
    calls++;
    if (!value) throw new Error("database offline");
    return value;
  }, { ttlMs: 50, now: () => now });
  const active = read("a", "first");
  assert.equal(active, read("a", "second"));
  assert.equal(await active, "first");
  assert.equal(await read("a", "second"), "first");
  assert.equal(calls, 1);
  now += 50;
  assert.equal(await read("a", "second"), "second");
  await assert.rejects(read("b", ""), /database offline/);
  assert.equal(await read("b", "retry"), "retry");
  assert.equal(await read("a", "new"), "new");
  assert.equal(calls, 5);
});

test("identifies the provider quota without exposing its raw response", () => {
  assert.ok(isDatabaseQuotaError(new Error('Server error (HTTP status 402): {"message":"Your account or project has exceeded the quota."}')));
  assert.equal(isDatabaseQuotaError(new Error("HTTP 402 unrelated")), false);
  assert.doesNotMatch(DATABASE_QUOTA_MESSAGE, /https?:|\{|neon:|quota.*JSON/i);
});
