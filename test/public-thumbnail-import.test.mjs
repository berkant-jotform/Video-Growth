import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import sharp from "sharp";
import { parseSheetRecords } from "../lib/domain.mjs";
import { planPublicThumbnailTab } from "../lib/public-thumbnail-grid.js";
import { collectPublicThumbnailAssets } from "../lib/public-thumbnail-import.js";
import { createPreviewStore, previewHash } from "../lib/preview-cache.js";
import { ScanCancelledError } from "../lib/scan-cancellation.mjs";

// No real SDK, repository, Google requests or app configuration in this suite.
const inline = (source) => ({ shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) });
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@/lib/blob.js") return inline('export async function putPreviewBlob(path) { return { url: "mock:" + path }; }');
    if (specifier === "@/lib/repository.js") return inline(
      "export const listThumbnailPreviewTargets = null, previewKey = null, saveUpload = null, saveThumbnailPreviews = null;");
    if (specifier === "@/lib/sheets.js") return inline("export const worksheetToValues = null;");
    if (specifier.startsWith("@/lib/")) {
      return { shortCircuit: true, url: new URL("../" + specifier.slice(2), import.meta.url).href };
    }
    return next(specifier, context);
  }
});
const { importPublicThumbnailPreviews } = await import("../lib/uploads.js");
hooks.deregister();

const today = "2026-12-15";
const sheetName = "Jotform -  A/B";
const root = "https://docs.google.com/spreadsheets/d/";
const imageRoot = "https://docs.google.com/sheets-images-rt/";
const cdn = "https://lh7-rt.googleusercontent.com/rd-sheets-images-rt/";
const headers = ["Test Start / Published Date", "Video URL", "Thumbnail B", "Thumbnail A", "Thumbnail C", "Done"];
const video = "https://youtu.be/vTgIhkm1QJ0";
const values = [headers, ["January 21", video, "", "", "", "TRUE"]];
function fresh(spreadsheetId = "book", externalTabId = "") {
  return parseSheetRecords({ spreadsheetId, externalTabId, sheetName, sourceKind: "thumbnail", values, today })[0];
}

function manifest(book = "book", gid = "0") {
  const page = (root + book + "/htmlview/sheet?headers=true&gid=" + gid).replaceAll("/", "\\/").replaceAll("=", "\\x3d");
  return 'items.push({name: "Jotform -  A\\/B ", pageUrl: "' + page + '", gid: "' + gid + '",initialSheet: false});';
}
const img = (key) => '<div><img src="' + imageRoot + key + '=w200-h109"></div>';
const tr = (n, cols) => '<tr><th id="0R' + (n - 1) + '">' + n + "</th>" +
  cols.map((col) => "<td>" + col + "</td>").join("") + "</tr>";
const body = ["January 21", '<a href="https://www.google.com/url?q=' + video + '">' + video + "</a>",
  img("B"), img("A"), img("C"), ""];
const grid = (row = body) => '<table class="waffle grid-minimized">' + tr(1, headers) +
  '<tr><th class="freezebar-cell"></th></tr>' + tr(2, row) + "</table>";
const html = (text) => new Response(text, { headers: { "content-type": "text/html; charset=utf-8" } });
const png = (buffer, headers) => new Response(buffer, { headers: { "content-type": "image/png", ...headers } });
const images = {};
for (const [key, background] of Object.entries({ A: "red", B: "green", C: "blue" })) {
  images[key] = await sharp({ create: { width: 194, height: 109, channels: 3, background } }).png().toBuffer();
}
const store = async ({ imageSha256 }) => imageSha256;

function mockGoogle(t, overrides = {}) {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    urls.push(url);
    assert.equal(options.redirect, "manual");
    assert.equal(options.credentials, "omit");
    assert.ok(options.signal);
    if (url.endsWith("/htmlview")) return html(overrides.manifest ?? manifest());
    if (url.endsWith("/htmlview/sheet?headers=true&gid=0")) return html(overrides.grid ?? grid());
    if (url.startsWith(imageRoot)) {
      const key = url.slice(imageRoot.length, imageRoot.length + 1);
      return overrides[key]?.() ?? Response.redirect(cdn + key + "=w200-h109", 302);
    }
    if (url.startsWith(cdn)) return png(images[url[cdn.length]]);
    throw new Error("Unexpected request");
  });
  return urls;
}

test("stages reordered A/B/C with original record references, no DB writes or leaked Google URLs", async (t) => {
  const urls = mockGoogle(t);
  const record = fresh();
  const result = await importPublicThumbnailPreviews({
    records: [record], today, blobToken: "fake", uploadId: "scan-1"
  });
  assert.deepEqual(result.warnings, []);
  assert.equal(result.importedCount, 3);
  assert.deepEqual(result.importedSheets, [sheetName]);
  assert.equal(urls[1], root + "book/htmlview/sheet?headers=true&gid=0");
  assert.equal(urls.length, 8);
  assert.equal(record.testId, undefined);
  record.testId = "assigned-at-upsert";
  for (const asset of result.assets) {
    assert.equal(asset.record, record);
    assert.equal(asset.record.testId, "assigned-at-upsert");
    assert.equal(asset.testRunId, record.testRunId);
    assert.equal(asset.rowNumber, 2);
    assert.equal(asset.externalTabId, "");
    assert.equal(asset.contentHash, record.contentHash);
    assert.equal(asset.uploadId, "scan-1");
    assert.match(asset.url, /^mock:thumbnail-previews\/scan-1\/[a-f0-9]{64}\.png$/);
    const digest = await crypto.subtle.digest("SHA-256", images[asset.option]);
    assert.equal(asset.imageSha256, Buffer.from(digest).toString("hex"));
  }
  assert.doesNotMatch(JSON.stringify(result), /googleusercontent|sheets-images-rt|"buffer"/);
});

test("a verified attempt cannot borrow a changed A/B mapping, stale GID, or duplicate image cell", () => {
  const record = fresh("book", "0");
  const plan = (html, target = record) => planPublicThumbnailTab({ html, gid: "0", records: [target], today });
  const swap = grid().replace("Thumbnail B", "Placeholder").replace("Thumbnail A", "Thumbnail B")
    .replace("Placeholder", "Thumbnail A");
  assert.deepEqual(plan(swap), []);
  assert.deepEqual(plan(grid(), { ...record, externalTabId: "9" }), []);
  assert.deepEqual(plan(grid(), { ...record, testRunId: "" }), []);
  assert.deepEqual(plan(grid(), { ...record, sourcePayload: { ...record.sourcePayload, spreadsheetId: "other" } }), []);
  assert.deepEqual(plan(grid().replace(img("B"), img("A"))), []);
  assert.deepEqual(plan(grid().replace(img("C"), ""), { ...record, configuredVariantCount: 3 }), []);
  assert.deepEqual(plan(grid().replace("?q=" + video, "?url=https%3A%2F%2Fyoutu.be%2FOTHER_VIDEO")), []);
  assert.throws(() => plan(grid().replace("</table>", "")), /Incomplete/);
});

test("hidden unused Thumbnail C and count columns do not suppress verified A/B pairs", () => {
  const common = ["Test Start / Published Date", "Test Finish Date", "Test Duration", "Video URL",
    "Video Title", "Thumbnail A", "Thumbnail B"];
  const shares = ["A - Watch-Time Share", "B - Watch-Time Share"];
  const csvHeaders = [...common, "Thumbnail C", "A - Character Count", "B - Character Count",
    "C - Character Count", ...shares, "C - Watch-Time Share", "Done"];
  const data = ["January 21", "", "", video, "Example"];
  const [record] = parseSheetRecords({ spreadsheetId: "book", externalTabId: "0", sourceKind: "thumbnail",
    sheetName, today, values: [csvHeaders, [...data, "", "", "", "", "", "", "55%", "45%", "", "TRUE"]] });
  const html = '<table class="waffle">' + tr(1, [...common, ...shares, "Done"]) +
    tr(2, [...data, img("A"), img("B"), "55%", "45%", "TRUE"]) + "</table>";
  const plan = target => planPublicThumbnailTab({ html, gid: "0", records: [target], today });
  assert.deepEqual(plan(record)[0].variants.map(v => v.option), ["A", "B"]);
  for (const change of [{ configuredVariantCount: 3 }, { options: { C: "Third" } },
    { watchTimeShare: { ...record.watchTimeShare, C: 0 } }]) {
    assert.deepEqual(plan({ ...record, ...change }), []);
  }
});

test("direct images can stage a complete private fallback without a Blob token or DB writes", async t => {
  mockGoogle(t);
  const cache = createPreviewStore();
  const record = fresh("book", "0");
  const { assets, warnings } = await collectPublicThumbnailAssets({
    records: [record], today, store: image => cache.store(image)
  });
  assert.deepEqual(warnings, []);
  assert.deepEqual(assets.map(asset => asset.option).sort(), ["A", "B", "C"]);
  for (const asset of assets) {
    assert.equal(asset.testRunId, record.testRunId);
    assert.equal(previewHash(asset.url), asset.imageSha256);
  }
});

test("owner enrichment cannot change the source tab used to verify a thumbnail pair", () => {
  const parsed = fresh();
  const record = { ...parsed, sheetChannel: parsed.channel, channel: "Jotform Español" };
  const plan = (row) => planPublicThumbnailTab({ html: grid(), gid: "0", records: [row], today });
  assert.equal(plan(record)[0].record, record);
  assert.deepEqual(plan({ ...record, sheetChannel: "Other" }), []);
  assert.deepEqual(plan({ ...record, videoId: "OTHER_VIDEO" }), []);
});

test("ambiguous, moved, stale or conflicting identities never produce an image plan", () => {
  const record = fresh();
  const plan = (html, records = [record]) => planPublicThumbnailTab({ html, gid: "0", records, today });
  for (const field of ["videoId", "channel", "testRunId", "startDate", "contentHash", "rowNumber"]) {
    assert.deepEqual(plan(grid(), [{ ...record, [field]: "different" }]), []);
  }
  assert.deepEqual(plan(grid(), [record, record]), []);
  assert.deepEqual(plan(grid().replace("</table>", tr(3, body) + "</table>")), []);
  assert.deepEqual(plan(grid().replace("January 21", "")), []);
  assert.deepEqual(plan(grid().replace("vTgIhkm1QJ0", "OTHER_VIDEO")), []);
  assert.deepEqual(plan(grid().replace(img("A"), img("A") + img("B"))), []);
  assert.deepEqual(plan(grid().replace(img("B"), "")), []);
  assert.deepEqual(plan(grid().replace(imageRoot, "https://example.org/")), []);
  assert.throws(() => plan(grid().replace("0R1", "9R1")), /Unverified/);
  assert.throws(() => plan(grid().replace("Thumbnail C", "Thumbnail B")), /Ambiguous/);
  assert.throws(() => plan(grid().replace("<td>", '<td rowspan="2">')), /Unsupported/);
  const pair = grid().replace(img("C"), "");
  assert.equal(plan(pair)[0].variants.length, 2);
  assert.deepEqual(plan(pair, [{ ...record, watchTimeShare: { C: 0.2 } }]), []);
});

test("active workbook can proceed independently; no same-gid reuse for other workbooks, policies or stale reads", async (t) => {
  const urls = mockGoogle(t);
  const record = fresh("book", "0");
  const result = await collectPublicThumbnailAssets({
    records: [fresh("linked", "0"), record, fresh("ignored", "0"), { ...fresh("old"), readStatus: "partial" },
      { ...fresh("wrong"), testType: "title" }, { ...fresh("failed"), identityVerified: false }],
    excludedTabs: [{ ...fresh("ignored", "0"), mode: "archive" }], today, store
  });
  assert.equal(result.assets.length, 3);
  assert.ok(result.assets.every((a) => a.spreadsheetId === "book" && a.externalTabId === "0"));
  assert.equal(result.warnings.length, 1);
  assert.equal(urls.filter((url) => url.includes("/htmlview/sheet")).length, 1);
  assert.deepEqual(urls.filter((url) => url.endsWith("/htmlview")), [root + "linked/htmlview", root + "book/htmlview"]);
});

test("duplicate metadata, gid mismatch or a renamed tab fails closed before requesting grid", async (t) => {
  for (const data of [manifest() + manifest(), manifest("book", "9"), manifest().replace("Jotform", "Apps")]) {
    const urls = mockGoogle(t, { manifest: data });
    const result = await collectPublicThumbnailAssets({ records: [fresh("book", "0")], today, store });
    assert.equal(result.assets.length, 0);
    assert.equal(urls.length, 1);
    t.mock.restoreAll();
  }
});

test("failed variant blocks the row before storage, even for chunked responses and manual redirects", async (t) => {
  for (const B of [
    () => Response.redirect("https://example.org/image.png"),
    () => Response.redirect(cdn.replace(".com/", ".com.example.org/") + "B"),
    () => png("invalid png"),
    () => png(images.B, { "content-length": "9000000" }),
    () => png(Buffer.alloc(2 * 1024 * 1024 + 1)),
    () => png(images.B, { "content-type": "image/svg+xml" }),
    () => png(images.B, { "content-range": "bytes 0-10/200" })
  ]) {
    const urls = mockGoogle(t, { B });
    const spy = t.mock.fn(store);
    const result = await collectPublicThumbnailAssets({ records: [fresh()], today, store: spy });
    assert.equal(spy.mock.callCount(), 0);
    assert.equal(result.skippedImages, 3);
    assert.equal(result.assets.length, 0);
    assert.ok(urls.every((url) => !url.includes("example.org")));
    assert.doesNotMatch(result.warnings.join(" "), /sheets-images-rt/);
    t.mock.restoreAll();
  }
});

test("no partial asset sets after blob failure or final scan cancellation", async (t) => {
  mockGoogle(t);
  const result = await collectPublicThumbnailAssets({
    records: [fresh()], today, store: async (image) => {
      if (image.buffer.equals(images.C)) throw new Error("failed");
      return store(image);
    }
  });
  assert.equal(result.assets.length, 0);
  assert.equal(result.skippedImages, 3);
  await assert.rejects(importPublicThumbnailPreviews({
    records: [fresh()], today, blobToken: "fake",
    checkpoint(force) { if (force) throw new ScanCancelledError(); }
  }), ScanCancelledError);
});
