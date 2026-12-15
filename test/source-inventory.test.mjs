import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import ExcelJS from "exceljs";
import { testContentHash } from "../lib/test-identity.mjs";
import { inspectWorkbookSheets } from "../lib/domain.mjs";

// Resolve the application alias locally; never load the real DB or credentials.
const db = "data:text/javascript," + encodeURIComponent(`
  export const sql = {};
  export const getSql = () => sql;
  export const ensureSchema = async () => {};
  export const databaseConfigured = () => false;
  export const fromJson = JSON.parse, toJson = JSON.stringify;
`);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@/lib/db.js") return { shortCircuit: true, url: db };
    if (specifier.startsWith("@/lib/")) {
      return { shortCircuit: true, url: new URL("../" + specifier.slice(2), import.meta.url).href };
    }
    return next(specifier, context);
  }
});
const { sql } = await import(db);
const { syncSourceInventory, reconcileMissingRuns, previewKey, saveThumbnailPreviews, summarizeQueue,
  verifiedThumbnailMap } = await import("../lib/repository.js");
const { compareScanThumbnails } = await import("../lib/scanner.js");
const { compareThumbnailOptions } = await import("../lib/thumbnail-match.js");
const { planThumbnailSnapshot } = await import("../lib/uploads.js");
hooks.deregister();

const tab = {
  title: "A", providerTitle: "A ", spreadsheetId: "W", externalTabId: "",
  readStatus: "fresh", identityVerified: true, recognized: true, mode: "active", testRows: 2
};
const prior = {
  source_tab_key: "title|W|name:a", current_title: "A ", read_status: "fresh",
  recognized: true, mode: "active", last_seen_scan_id: "old"
};

async function inventory(tabs, status = "fresh") {
  const calls = [];
  sql.query = async (query, params) => {
    calls.push({ query, params });
    if (query.includes("SELECT * FROM source_tabs")) return [prior];
    if (query.includes("SELECT tr.test_run_id")) return [{ test_run_id: "candidate" }];
    return [];
  };
  const scopes = await syncSourceInventory({
    sourceKind: "title", scanId: "scan", workbookReports: [{ spreadsheetId: "W", status }], tabs
  });
  return { scopes, calls };
}

test("fresh snapshot previews only; current-scan and actioned runs are excluded", async () => {
  const { scopes, calls } = await inventory([tab]);
  assert.equal(scopes[0].hasBaseline, true);
  const result = await reconcileMissingRuns({ scanId: "scan", scopes });
  assert.deepEqual(result, { dryRun: true, runIds: ["candidate"] });
  const { query } = calls.at(-1);
  assert.doesNotMatch(query, /UPDATE|DELETE/);
  assert.match(query, /tr.last_seen_scan_id IS DISTINCT FROM \$2/);
  assert.match(query, /NOT EXISTS \(\s*SELECT 1 FROM test_actions/);
  assert.match(query, /tab.external_tab_id = tr.external_tab_id/);
  assert.deepEqual(await reconcileMissingRuns({ scanId: "other", scopes }), { dryRun: true, runIds: [] });
  await assert.rejects(reconcileMissingRuns({
    scanId: "scan", scopes, approvedRunIds: Array.from({ length: 11 }, (_, i) => String(i))
  }), /at most ten/);
});

test("ID upgrades, renamed and missing tabs never emit a removed scope", async () => {
  for (const tabs of [[], [{ ...tab, externalTabId: "0" }], [{ ...tab, title: "B", providerTitle: "B" }]]) {
    const { scopes, calls } = await inventory(tabs);
    assert.ok(scopes.every((scope) => !scope.removed && !scope.hasBaseline));
    assert.ok(calls.every(({ query }) => !query.includes("SET read_status = 'missing'")));
  }
});

test("failed, partial, empty, excluded, unrecognized and unverified reads preserve rows", async () => {
  for (const change of [
    { readStatus: "failed" }, { readStatus: "unknown" }, { testRows: 0 },
    { mode: "archive" }, { recognized: false }, { identityVerified: false }, { readError: "timeout" }
  ]) {
    assert.deepEqual((await inventory([{ ...tab, ...change }])).scopes, []);
  }
  assert.deepEqual((await inventory([tab], "partial")).scopes, []);
  const inspected = inspectWorkbookSheets({ sourceKind: "title",
    sheets: [{ ...tab, readStatus: "failed", readError: "timeout", values: [] }] });
  const { calls } = await inventory(inspected);
  const [stored] = JSON.parse(calls.find(({ query }) => query.includes("INSERT INTO source_tabs")).params[0]);
  assert.equal(stored.current_title, "A ");
  assert.equal(stored.read_status, "failed");
  assert.equal(stored.last_error, "timeout");
});

test("scan summary counts a new confirmation, not the same test moving to a new run", () => {
  const previous = [{ testId: "prior", testRunId: "one", queueStatus: "confirmed_finished" }];
  const current = [{ ...previous[0], testRunId: "two" }, { testId: "new", queueStatus: "confirmed_finished" }];
  assert.equal(summarizeQueue(current, previous).newlyFinished, 1);
  assert.equal(summarizeQueue(current, current).newlyFinished, 0);
});

test("an incomplete set or visually tied thumbnails cannot suggest a changed option", async () => {
  const record = {testType:"thumbnail",currentYoutubeThumbnailUrl:"https://fixture/live",thumbnailPreviews:{B:"https://fixture/b"}};
  const original = globalThis.fetch;
  const sharp = (await import("sharp")).default;
  const image = await sharp({create:{width:90,height:60,channels:3,background:"blue"}}).png().toBuffer();
  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    return new Response(image,{headers:{"content-type":"image/png"}});
  };
  try {
    assert.equal(await compareThumbnailOptions(record,{}),null);
    record.thumbnailPreviews.A = "https://fixture/a";
    assert.equal(await compareThumbnailOptions({...record, watchTimeShare:{C:0}},{}),null);
    assert.equal(reads,0);
    assert.equal(await compareThumbnailOptions(record,{}),null);
    assert.equal(reads,3);
  } finally {
    globalThis.fetch = original;
  }
});

test("thumbnail counts distinguish missing previews, comparison failures, nonmatches and matches", async () => {
  const ready = { testType: "thumbnail", currentYoutubeThumbnailUrl: "current", thumbnailPreviews: { A: "a", B: "b" } };
  const rows = [...Array(10).fill(ready), { ...ready, thumbnailPreviews: {} },
    { ...ready, status: "sheet_marked_done" }, { testType: "title" }];
  const counts = await compareScanThumbnails(rows, {}, async (batch) =>
    batch.length === 8 ? { warnings: Array(8).fill("failed"), matched: 0 } : { warnings: [], matched: 1 });
  assert.deepEqual([counts.eligible, counts.compared, counts.skipped, counts.matched], [10, 2, 9, 1]);
});

async function snapshot({ duplicate = false } = {}) {
  const original = new ExcelJS.Workbook();
  const sheet = original.addWorksheet("Tests A_B");
  sheet.addRow(["Video URL", "Start Date", "Thumbnail A", "Thumbnail B"]);
  sheet.addRow([]);
  sheet.addRow(["https://youtu.be/ABCDEFGHIJK", "2026-12-01", "", ""]);
  const image = original.addImage({ buffer: Buffer.from("fixture"), extension: "png" });
  sheet.addImage(image, "D3:D3");
  if (duplicate) sheet.addImage(image, "D3:D3");
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(await original.xlsx.writeBuffer());
  return workbook;
}

const target = {
  spreadsheetId: "book", sourceKind: "thumbnail", sheetName: "Tests A/B ", externalTabId: "0",
  testId: "test_existing", videoId: "ABCDEFGHIJK", startDate: "2026-12-01", testType: "thumbnail"
};
target.contentHash = testContentHash(target);

test("newer invalid variants and other owners never resurrect an earlier snapshot", () => {
  const asset = {
    source_kind: "thumbnail", spreadsheet_id: "book", external_tab_id: "0", test_id: target.testId,
    content_hash: target.contentHash, image_sha256: "a".repeat(64), upload_id: "old",
    url: "https://example.invalid/b", option_key: "B"
  };
  const changed = { ...asset, option_key: "A", upload_id: "new" };
  for (const first of [{ ...changed, url: "data:foo" }, { ...changed, image_sha256: "" },
    { ...changed, test_id: "other" }]) {
    assert.equal(verifiedThumbnailMap([target], [first, asset]).size, 0);
  }
  const map = verifiedThumbnailMap([target], [changed, asset]);
  assert.equal(map.size, 1);
  assert.ok(map.has(previewKey({ ...target, externalTabId: 0 }, "A")));
  assert.equal(verifiedThumbnailMap([{ ...target, externalTabId: "4" }], [asset]).size, 0);
});

test("requested refresh rejects old images even on failure, without blocking another workbook", () => {
  const asset = { source_kind: "thumbnail", spreadsheet_id: "book", external_tab_id: "0",
    test_id: target.testId, content_hash: target.contentHash, image_sha256: "a".repeat(64),
    upload_id: "old", option_key: "B", url: "https://example.invalid/b" };
  for (const uploadId of ["", "different"]) {
    assert.equal(verifiedThumbnailMap([target], [asset], { refreshWorkbook: "book", uploadId }).size, 0);
  }
  assert.equal(verifiedThumbnailMap([target], [asset], { refreshWorkbook: "other" }).size, 1);
  const automaticSnapshots = new Map();
  verifiedThumbnailMap([target], [asset], { automaticSnapshots });
  assert.equal(automaticSnapshots.size, 0);
  verifiedThumbnailMap([target], [{...asset,upload_id:"scan-old"}], { automaticSnapshots });
  assert.equal(automaticSnapshots.has(previewKey(target,"")), true);
});

test("thumbnail comparisons stop at a checkpoint, before another batch", async () => {
  const records = Array(12).fill({ testType: "thumbnail", currentYoutubeThumbnailUrl: "current", thumbnailPreviews: { A: "a", B: "b" } });
  let calls = 0;
  await assert.rejects(compareScanThumbnails(records, {}, async () => {
    calls++;
    return { matched: 0, warnings: [] };
  }, () => { if (calls) throw new Error("stop"); }), /stop/);
  assert.equal(calls, 1);
});

test("XLSX image follows verified material, workbook and gid instead of row or worksheet ID", async () => {
  const workbook = await snapshot();
  const targets = [target, { ...target, spreadsheetId: "other" }];
  assert.equal(planThumbnailSnapshot({ workbook, targets }).images.length, 0);
  const plan = planThumbnailSnapshot({ workbook, targets, spreadsheetId: "book" });
  assert.equal(plan.images.length, 1);
  const [asset] = plan.images;
  assert.equal(asset.externalTabId, "0");
  assert.equal(asset.rowNumber, 3);
  assert.equal(asset.option, "B");
  assert.match(asset.imageSha256, /^[0-9a-f]{64}$/);
  const key = previewKey(asset, "B");
  assert.equal(key, previewKey({ ...asset, sheetName: "Renamed", rowNumber: 55 }, "B"));
  assert.notEqual(key, previewKey({ ...asset, spreadsheetId: "other" }, "B"));
  assert.notEqual(key, previewKey({ ...asset, contentHash: "other" }, "B"));
  let saved;
  sql.query = async (_, [rows]) => { saved = JSON.parse(rows); };
  await saveThumbnailPreviews([{ ...asset, url: "https://example.invalid/b", uploadId: "snapshot" }]);
  assert.equal(saved[0].test_id, target.testId);
  assert.equal(saved[0].image_sha256, asset.imageSha256);
});

test("snapshot skips date drift, excluded tabs and conflicting image anchors", async () => {
  const workbook = await snapshot();
  const targets = [target];
  assert.equal(planThumbnailSnapshot({ workbook, targets: [{ ...target, startDate: "2026-11-01" }] }).images.length, 0);
  assert.equal(planThumbnailSnapshot({ workbook, targets, excludedTabs: [{ ...target, mode: "archive" }] }).images.length, 0);
  const duplicate = await snapshot({ duplicate: true });
  assert.equal(planThumbnailSnapshot({ workbook: duplicate, targets }).images.length, 0);
});
