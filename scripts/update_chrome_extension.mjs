import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import JSZip from "jszip";

const repo = fileURLToPath(new URL("../", import.meta.url));
const bindingFile = path.join(repo, "data", "extension-installation.json");
const expectedName = "YouTube A/B Tests Connector";

async function filesIn(directory, prefix = "") {
  const result = [];
  for (const entry of await fs.readdir(path.join(directory, prefix), { withFileTypes: true })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.name === ".DS_Store") continue;
    if (entry.isSymbolicLink()) throw new Error(`Symlink refused: ${name}`);
    if (entry.isDirectory()) result.push(...await filesIn(directory, name));
    else if (entry.isFile()) result.push(name);
    else throw new Error(`Unsupported file: ${name}`);
  }
  return result.sort();
}

function validateManifest(manifest) {
  if (manifest.name !== expectedName || manifest.manifest_version !== 3 || !manifest.version) {
    throw new Error("This folder/package is not the YouTube A/B Tests Connector.");
  }
}

export async function verifyPackage({ zipPath, sourceDir }) {
  const archive = await JSZip.loadAsync(await fs.readFile(zipPath));
  const contents = new Map();
  for (const entry of Object.values(archive.files)) {
    const name = entry.unsafeOriginalName || entry.name;
    if (name.includes("\\") || name.startsWith("/") || name.split("/").includes("..") || name.includes("\0")) {
      throw new Error(`Unsafe package path: ${name}`);
    }
    if ((Number(entry.unixPermissions || 0) & 0o170000) === 0o120000) throw new Error("Package symlinks are not allowed.");
    if (!entry.dir) contents.set(entry.name, await entry.async("nodebuffer"));
  }
  const expected = await filesIn(sourceDir);
  if (JSON.stringify([...contents.keys()].sort()) !== JSON.stringify(expected)) throw new Error("ZIP file list does not match the checked-out extension source.");
  for (const name of expected) {
    if (!contents.get(name).equals(await fs.readFile(path.join(sourceDir, name)))) throw new Error(`ZIP/source mismatch: ${name}`);
  }
  const manifest = JSON.parse(contents.get("manifest.json").toString("utf8"));
  validateManifest(manifest);
  return { contents, manifest, sha256: crypto.createHash("sha256").update(await fs.readFile(zipPath)).digest("hex") };
}

export async function updateExtension({ target, zipPath = path.join(repo, "dist/youtube-ab-tests-connector.zip"), sourceDir = path.join(repo, "extension"), dryRun = false, primaryId }) {
  if (!target || !path.isAbsolute(target)) throw new Error("Supply the absolute Loaded from folder path shown by Chrome.");
  if ((await fs.lstat(target)).isSymbolicLink()) throw new Error("Use the actual folder, not a symlink.");
  target = await fs.realpath(target);
  if (/[/\\]Google[/\\]Chrome[/\\]/i.test(target)) throw new Error("Chrome-managed profile folders cannot be updated this way. Use an unpacked extension folder.");
  const installed = JSON.parse(await fs.readFile(path.join(target, "manifest.json"), "utf8"));
  validateManifest(installed);
  const verified = await verifyPackage({ zipPath, sourceDir });
  const oldVersion = installed.version.split(".").map(Number);
  const newVersion = verified.manifest.version.split(".").map(Number);
  const firstDifference = Array.from({ length: Math.max(oldVersion.length, newVersion.length) }, (_, index) => (newVersion[index] || 0) - (oldVersion[index] || 0)).find((difference) => difference !== 0);
  if (firstDifference < 0) throw new Error("Refusing to downgrade the installed extension. Update the checkout/package first.");
  if ((installed.key || "") !== (verified.manifest.key || "")) throw new Error("The package changes the extension identity key. Keep the existing identity before updating.");
  const permissionFields = ["permissions", "host_permissions", "optional_permissions", "optional_host_permissions"];
  const addedPermissions = permissionFields.flatMap((field) => (verified.manifest[field] || []).filter((permission) => !(installed[field] || []).includes(permission)).map((permission) => `${field}: ${permission}`));
  if (addedPermissions.length) throw new Error(`Update requests new permissions; review these before continuing: ${addedPermissions.join(", ")}`);
  const currentFiles = await filesIn(target);
  // Only the data-only installation default is personal. Never copy scripts
  // from the old installation into the verified distribution.
  if (verified.contents.has("monitoring.json")) {
    if (primaryId === undefined && currentFiles.includes("monitoring.json")) {
      primaryId = JSON.parse(await fs.readFile(path.join(target, "monitoring.json"), "utf8")).primaryId;
    }
    if (primaryId !== undefined && (typeof primaryId !== "string" || (primaryId && !/^UC[\w-]{22}$/.test(primaryId)))) {
      throw new Error("Invalid primary YouTube channel ID.");
    }
    if (primaryId) verified.contents.set("monitoring.json", Buffer.from(JSON.stringify({ primaryId }) + "\n"));
  } else if (primaryId) throw new Error("This package does not support a personal channel.");
  const unchanged = currentFiles.length === verified.contents.size && (await Promise.all(currentFiles.map(async (name) => verified.contents.has(name) && verified.contents.get(name).equals(await fs.readFile(path.join(target, name)))))).every(Boolean);
  const result = { target, previousVersion: installed.version, version: verified.manifest.version, sha256: verified.sha256, primaryId, dryRun, changed: !unchanged, backup: "" };
  if (unchanged || dryRun) return result;
  if (target === await fs.realpath(sourceDir)) throw new Error("The source folder must already match the ZIP. Repackage it before updating.");

  const parent = path.dirname(target);
  const stage = await fs.mkdtemp(path.join(parent, ".youtube-ab-update-"));
  const backup = `${target}.backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${crypto.randomBytes(3).toString("hex")}`;
  let movedOriginal = false;
  try {
    for (const [name, content] of verified.contents) {
      const destination = path.join(stage, name);
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, content);
    }
    await fs.rename(target, backup);
    movedOriginal = true;
    try {
      await fs.rename(stage, target);
    } catch (error) {
      await fs.rename(backup, target);
      movedOriginal = false;
      throw error;
    }
    return { ...result, backup };
  } finally {
    if (!movedOriginal) await fs.rm(stage, { recursive: true, force: true });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const targetIndex = args.indexOf("--target");
  let previousBinding = null;
  try { previousBinding = JSON.parse(await fs.readFile(bindingFile, "utf8")); } catch {}
  let target = targetIndex >= 0 ? args[targetIndex + 1] : "";
  if (!target) target = previousBinding?.target || "";
  const primaryIndex = args.indexOf("--primary-channel");
  if (primaryIndex >= 0 && !args[primaryIndex + 1]) throw new Error("Supply the primary channel ID.");
  const result = await updateExtension({ target, dryRun: args.includes("--dry-run"),
    primaryId: primaryIndex < 0 ? undefined : args[primaryIndex + 1] });
  if (!result.dryRun) {
    await fs.mkdir(path.dirname(bindingFile), { recursive: true });
    const backup = result.backup || (previousBinding?.target === result.target ? previousBinding.backup || "" : "");
    await fs.writeFile(bindingFile, JSON.stringify({ target: result.target, version: result.version, verifiedAt: new Date().toISOString(), backup }, null, 2), { mode: 0o600 });
  }
  console.log(JSON.stringify(result, null, 2));
  console.log(result.dryRun ? "Verified only; no files were changed." : "Files verified. Click Reload for this extension in Chrome, then reload the dashboard and Studio pages.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
