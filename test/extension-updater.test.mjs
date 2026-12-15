import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import JSZip from "jszip";
import { updateExtension, verifyPackage } from "../scripts/update_chrome_extension.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ytab-updater-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, "source");
  const target = path.join(root, "installed");
  const zipPath = path.join(root, "extension.zip");
  await fs.mkdir(sourceDir);
  await fs.mkdir(target);
  const manifest = { name: "YouTube A/B Tests Connector", manifest_version: 3, version: "1.1.0", permissions: ["storage"] };
  const zip = new JSZip();
  for (const [name, value] of Object.entries({ "manifest.json": JSON.stringify(manifest), "background.js": "new worker" })) {
    await fs.writeFile(path.join(sourceDir, name), value);
    zip.file(name, value);
  }
  await fs.writeFile(zipPath, await zip.generateAsync({ type: "nodebuffer" }));
  await fs.writeFile(path.join(target, "manifest.json"), JSON.stringify({ ...manifest, version: "0.3.4" }));
  await fs.writeFile(path.join(target, "background.js"), "old worker");
  return { root, sourceDir, target, zipPath };
}

test("updater verifies a package without changing the installed folder", async (t) => {
  const setup = await fixture(t);
  const result = await updateExtension({ ...setup, dryRun: true });
  assert.equal(result.version, "1.1.0");
  assert.equal(result.previousVersion, "0.3.4");
  assert.equal(await fs.readFile(path.join(setup.target, "background.js"), "utf8"), "old worker");
});

test("updater preserves the loaded path and backs up old files; repeated updates are no-ops", async (t) => {
  const setup = await fixture(t);
  const result = await updateExtension(setup);
  assert.equal(result.target, await fs.realpath(setup.target));
  assert.equal(await fs.readFile(path.join(setup.target, "background.js"), "utf8"), "new worker");
  assert.equal(await fs.readFile(path.join(result.backup, "background.js"), "utf8"), "old worker");
  const repeated = await updateExtension(setup);
  assert.equal(repeated.changed, false);
  assert.equal(repeated.backup, "");
});

test("updater refuses source mismatches and unrelated target folders before writing", async (t) => {
  const setup = await fixture(t);
  await fs.writeFile(path.join(setup.sourceDir, "background.js"), "unpackaged change");
  await assert.rejects(verifyPackage(setup), /ZIP\/source mismatch/);
  await fs.writeFile(path.join(setup.target, "manifest.json"), JSON.stringify({ name: "Another extension", manifest_version: 3, version: "1" }));
  await assert.rejects(updateExtension(setup), /not the YouTube/);
});

test("personal channel survives in-place updates without modifying the shared package",async t=>{
  const setup=await fixture(t);
  const defaults='{"primaryId":""}\n';
  const zip=await JSZip.loadAsync(await fs.readFile(setup.zipPath));
  zip.file("monitoring.json",defaults);
  await fs.writeFile(setup.zipPath,await zip.generateAsync({type:"nodebuffer"}));
  await fs.writeFile(path.join(setup.sourceDir,"monitoring.json"),defaults);
  const primaryId="UC1234567890123456789012";
  await assert.rejects(updateExtension({...setup,primaryId:"Apps"}),/Invalid primary/);
  await updateExtension({...setup,primaryId});
  assert.equal((await updateExtension(setup)).changed,false);
  assert.equal(JSON.parse(await fs.readFile(path.join(setup.target,"monitoring.json"))).primaryId,primaryId);
  assert.equal((await verifyPackage(setup)).contents.get("monitoring.json").toString(),defaults);
});

test("updater refuses newly requested permissions before changing files", async (t) => {
  const setup = await fixture(t);
  await fs.writeFile(path.join(setup.target, "manifest.json"), JSON.stringify({ name: "YouTube A/B Tests Connector", manifest_version: 3, version: "0.3.4", permissions: [] }));
  await assert.rejects(updateExtension(setup), /new permissions/);
  assert.equal(await fs.readFile(path.join(setup.target, "background.js"), "utf8"), "old worker");
});

test("updater restores the original folder if installing the staged copy fails", async (t) => {
  const setup = await fixture(t);
  const canonicalTarget = await fs.realpath(setup.target);
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, "rename", async (from, to) => {
    if (path.basename(from).startsWith(".youtube-ab-update-") && to === canonicalTarget) throw new Error("simulated install failure");
    return rename(from, to);
  });
  await assert.rejects(updateExtension(setup), /simulated install failure/);
  assert.equal(await fs.readFile(path.join(setup.target, "background.js"), "utf8"), "old worker");
  assert.equal(JSON.parse(await fs.readFile(path.join(setup.target, "manifest.json"), "utf8")).version, "0.3.4");
});

test("updater refuses downgrades and extension identity changes", async (t) => {
  const setup = await fixture(t);
  const manifest = JSON.parse(await fs.readFile(path.join(setup.target, "manifest.json"), "utf8"));
  await fs.writeFile(path.join(setup.target, "manifest.json"), JSON.stringify({ ...manifest, version: "1.2.0" }));
  await assert.rejects(updateExtension(setup), /downgrade/);
  await fs.writeFile(path.join(setup.target, "manifest.json"), JSON.stringify({ ...manifest, key: "another-identity" }));
  await assert.rejects(updateExtension(setup), /identity key/);
});
