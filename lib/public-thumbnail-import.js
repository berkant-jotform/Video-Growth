import crypto from "node:crypto";
import sharp from "sharp";
import { formatDateOnly } from "./date-only.mjs";
import { sourceTabPolicy } from "./source-tabs.mjs";
import { isScanCancelledError } from "./scan-cancellation.mjs";
import { planPublicThumbnailTab, publicThumbnailTabs } from "./public-thumbnail-grid.js";

const MAX_HTML = 4 * 1024 * 1024;
const MAX_IMAGE = 2 * 1024 * 1024;
const MAX_ROWS = 200;
const BATCH_ROWS = 4;

async function readBody(response, limit, budget) {
  if (response.status !== 200 || response.headers.has("content-range") ||
      Number(response.headers.get("content-length")) > Math.min(limit, budget.bytes)) {
    await response.body?.cancel();
    throw new Error("Invalid Google response");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    budget.bytes -= chunk.length;
    if (size > limit || budget.bytes < 0) throw new Error("Download limit exceeded");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function requestGoogle(url, budget, image = false) {
  const signal = AbortSignal.any([budget.signal, AbortSignal.timeout(12000)]);
  const options = { redirect: "manual", credentials: "omit", cache: "no-store", signal };
  let response = await fetch(url, options);
  if (image && [301, 302, 303, 307, 308].includes(response.status)) {
    const location = response.headers.get("location");
    await response.body?.cancel();
    if (!/^https:\/\/lh\d+-rt\.googleusercontent\.com\/rd-sheets-images-rt\/[\w-]+(?:=w\d+-h\d+)?$/.test(location)) {
      throw new Error("Unexpected Google image redirect");
    }
    response = await fetch(location, options);
  }
  const contentType = response.headers.get("content-type")?.split(";")[0].toLowerCase();
  if (image ? !["image/png", "image/jpeg", "image/webp"].includes(contentType) : contentType !== "text/html") {
    await response.body?.cancel();
    throw new Error("Unexpected Google media type");
  }
  const buffer = await readBody(response, image ? MAX_IMAGE : MAX_HTML, budget);
  if (!image) return buffer.toString("utf8");
  const decoder = sharp(buffer, { limitInputPixels: 4096 * 2160, failOn: "warning" });
  const { format, width, height, pages } = await decoder.metadata();
  if ("image/" + format !== contentType || width < 64 || height < 36 || pages > 1) {
    throw new Error("Invalid thumbnail");
  }
  await decoder.resize(16, 9).raw().toBuffer();
  return { buffer, contentType, imageSha256: crypto.createHash("sha256").update(buffer).digest("hex") };
}

function activeTabs(records, excludedTabs) {
  const books = new Map();
  for (const record of records) {
    const { sourceKind, testType, spreadsheetId, sheetName } = record;
    if (sourceKind !== "thumbnail" || testType !== "thumbnail" || !sheetName?.trim() ||
        !spreadsheetId || !/^[\w-]+$/.test(spreadsheetId) ||
        record.identityVerified === false || record.readError || record.skippedByPolicy ||
        (record.readStatus && record.readStatus !== "fresh") ||
        (record.sourceTabMode && record.sourceTabMode !== "active") ||
        record.troubles?.some((item) => item.code === "conflicting_video_ids") ||
        sourceTabPolicy(record, excludedTabs).mode !== "active") continue;
    if (!books.has(spreadsheetId)) books.set(spreadsheetId, new Map());
    const tabs = books.get(spreadsheetId);
    const name = sheetName.trim();
    if (!tabs.has(name)) tabs.set(name, []);
    tabs.get(name).push(record);
  }
  return books;
}

async function collectRows({ records, excludedTabs, today, checkpoint, budget, warnings, skippedSheets }) {
  const rows = [];
  let attempts = 0;
  for (const [id, tabs] of activeTabs(records, excludedTabs)) {
    const root = "https://docs.google.com/spreadsheets/d/" + id;
    let manifest;
    for (const [name, targets] of tabs) {
      await checkpoint?.();
      if (++attempts > 20 || budget.bytes <= 0 || budget.signal.aborted) {
        warnings.push("Public thumbnail tab read limit reached.");
        return rows;
      }
      try {
        manifest ??= requestGoogle(root + "/htmlview", budget).then((html) => publicThumbnailTabs(html, root));
        const entries = await manifest;
        const matches = entries.filter((tab) => tab.title === name);
        const gid = matches[0]?.gid;
        if (matches.length !== 1 || entries.filter((tab) => tab.gid === gid).length !== 1 ||
            targets.some((target) => String(target.externalTabId ?? "") && String(target.externalTabId) !== gid) ||
            sourceTabPolicy({ ...targets[0], externalTabId: gid }, excludedTabs).mode !== "active") {
          throw new Error("Unverified tab");
        }
        const html = await requestGoogle(root + "/htmlview/sheet?headers=true&gid=" + gid, budget);
        const verified = planPublicThumbnailTab({ html, gid, records: targets, today });
        rows.push(...verified);
        if (verified.length !== targets.length) {
          warnings.push('Thumbnail tab "' + name + '": ' + (targets.length - verified.length) +
            " rows lacked a unique identity or complete embedded images.");
        }
        if (!verified.length) skippedSheets.push(name);
      } catch (error) {
        if (isScanCancelledError(error)) throw error;
        skippedSheets.push(name);
        warnings.push('Could not read or verify public thumbnail tab "' + name + '".');
      }
    }
  }
  return rows;
}

async function completeSet(items, mapper) {
  const results = await Promise.allSettled(items.map(mapper));
  const cancelled = results.find((result) => isScanCancelledError(result.reason));
  if (cancelled) throw cancelled.reason;
  return results.every((result) => result.status === "fulfilled") ? results.map((result) => result.value) : null;
}

// Keep signed Google URLs in memory only. The caller owns blob storage and
// publishes the returned complete sets together after a final cancellation check.
export async function collectPublicThumbnailAssets({
  records, excludedTabs = [], today = formatDateOnly(new Date()), checkpoint, store,
  timeoutMs = 120000
}) {
  const budget = { bytes: 96 * 1024 * 1024, signal: AbortSignal.timeout(Math.min(timeoutMs, 120000)) };
  const warnings = [];
  const skippedSheets = [];
  const rows = await collectRows({ records, excludedTabs, today, checkpoint, budget, warnings, skippedSheets });
  const assets = [];
  let skippedImages = rows.reduce((sum, row) => sum + row.variants.length, 0);
  let failedRows = 0;
  for (let i = 0; i < rows.length; i += BATCH_ROWS) {
    await checkpoint?.();
    if (i >= MAX_ROWS || budget.bytes <= 0 || budget.signal.aborted) {
      warnings.push("Public thumbnail download limit reached. Some verified rows were not imported.");
      break;
    }
    const batch = rows.slice(i, i + BATCH_ROWS);
    const downloads = await Promise.all(batch.map(({ variants }) =>
      completeSet(variants, async ({ src, option }) => ({ option, ...await requestGoogle(src, budget, true) }))));
    await checkpoint?.();
    const groups = await Promise.all(downloads.map((images, index) => {
      if (!images) return null;
      const { record } = batch[index];
      const { sourceKind, spreadsheetId, externalTabId, sheetName, rowNumber,
        videoId, startDate, contentHash, testRunId } = record;
      return completeSet(images, async ({ buffer, option, contentType, imageSha256 }) => {
        const url = await store({ buffer, contentType, imageSha256, signal: budget.signal });
        if (!url) throw new Error("Missing preview URL");
        return { record, sourceKind, spreadsheetId, externalTabId, sheetName, rowNumber,
          videoId, startDate, contentHash, testRunId, option, contentType, imageSha256, url };
      });
    }));
    for (const group of groups) {
      if (group) {
        assets.push(...group);
        skippedImages -= group.length;
      } else failedRows++;
    }
  }
  if (failedRows) warnings.push(failedRows + " thumbnail rows skipped after image download, validation or storage failed.");
  return { assets, skippedSheets, skippedImages, warnings };
}
