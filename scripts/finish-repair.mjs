#!/usr/bin/env node
// snapshot DIR                    read-only capture, create private directory
// preview DIR [event-id ...]       offline; inspect the private preview.json
// rehearse DIR event-id ...        offline; verify restore, projection and rollback
// apply DIR apply:CHECKSUM event-id ...     re-runs rehearsal before writing
// rollback DIR rollback:CHECKSUM event-id ...
// Only snapshot/apply/rollback use FINISH_REPAIR_DATABASE_URL. Never load .env.
import { randomUUID } from "node:crypto";
import { constants, lstat, mkdir, open } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { snapshotFinishRepairs, previewFinishRepairs, rehearseFinishRepairs,
  applyFinishRepairs, rollbackFinishRepairs } from "../lib/finish-repair.js";
import { isolatedRepairCopy } from "./finish-repair-copy.mjs";

async function privateFile(dir, name, value) {
  const write = value !== undefined;
  const flags = write ? constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY : constants.O_RDONLY;
  const handle = await open(join(dir,name), flags | constants.O_NOFOLLOW, 0o600);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || (info.mode & 0o077)) {
      throw new Error("Not a private artifact");
    }
    if (!write) return JSON.parse(await handle.readFile("utf8"));
    await handle.writeFile(JSON.stringify(value,null,2));
    await handle.sync();
  } finally { await handle.close(); }
}

async function connection() {
  const url = process.env.FINISH_REPAIR_DATABASE_URL;
  if (!url) throw new Error("Dedicated repair connection required");
  const {neon} = await import("@neondatabase/serverless");
  return neon(url);
}

export async function repairCommand([mode,folder,...args], connect = connection) {
  if (!["snapshot","preview","rehearse","apply","rollback"].includes(mode) || !folder) {
    throw new Error("Expected snapshot|preview|rehearse|apply|rollback and private directory");
  }
  const dir = resolve(folder);
  if (mode === "snapshot") {
    if (args.length) throw new Error("Unexpected snapshot options");
    await mkdir(dir,{mode:0o700});
  }
  const info = await lstat(dir);
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077)) throw new Error("Private directory required");
  if (mode === "snapshot") {
    const backup = await snapshotFinishRepairs(await connect());
    await privateFile(dir,"backup.json",backup);
    const readback = await privateFile(dir,"backup.json");
    if (JSON.stringify(readback) !== JSON.stringify(backup)) throw new Error("Backup readback failed");
    return {checksum:backup.checksum};
  }
  const backup = await privateFile(dir,"backup.json");
  if (mode === "preview") {
    const plan = previewFinishRepairs(backup,randomUUID(),args.length ? args : undefined);
    await privateFile(dir,"preview.json",plan);
    return {repairId:plan.repairId,checksum:plan.checksum,cases:plan.cases.length};
  }
  const plan = await privateFile(dir,"preview.json");
  const confirm = mode === "rehearse" ? "" : args.shift();
  if (mode !== "rehearse" && confirm !== mode + ":" + plan.checksum) throw new Error("Confirmation required");
  const input = {plan,backup,approved:args,confirm};
  let report;
  if (mode !== "rollback") {
    const copy = await isolatedRepairCopy(backup);
    try {
      input.rehearsal = await rehearseFinishRepairs(copy.sql,input);
    } finally { await copy.close(); }
    report = input.rehearsal;
  }
  if (mode === "apply") report = await applyFinishRepairs(await connect(),input);
  if (mode === "rollback") report = await rollbackFinishRepairs(await connect(),input);
  const file = mode + "-" + randomUUID() + ".json";
  await privateFile(dir,file,{repairId:plan.repairId,approved:args,report});
  const counts = {};
  if (Array.isArray(report)) for (const {status} of report) counts[status] = (counts[status] || 0) + 1;
  return {file,counts};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await repairCommand(process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (["busy","conflict","stale","not_applied"].some(key => result.counts?.[key])) process.exitCode = 2;
  } catch {
    // Driver errors can contain complete SQL parameters, notes or credentials.
    console.error("Repair command failed. Check mode, private artifacts, approvals and connection.");
    process.exitCode = 1;
  }
}
