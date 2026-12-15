import crypto from "node:crypto";
import ExcelJS from "exceljs";
import { normalizeHeader, parseSheetRecords } from "@/lib/domain.mjs";
import { worksheetToValues } from "@/lib/sheets.js";
import { sourceTabPolicy } from "@/lib/source-tabs.mjs";
import { putPreviewBlob } from "@/lib/blob.js";
import { createPreviewStore, previewHash } from "./preview-cache.js";
import { collectPublicThumbnailAssets } from "./public-thumbnail-import.js";
import { listThumbnailPreviewTargets, previewKey, saveThumbnailPreviews, saveUpload } from "@/lib/repository.js";

const MAX_WORKBOOK_BYTES = 220 * 1024 * 1024;

// The scanner assigns logical test IDs during upsert. Keep the original
// record reference on each asset and leave publication to that caller.
export async function importPublicThumbnailPreviews({
  records, blobToken, uploadId = crypto.randomUUID(), checkpoint, today, excludedTabs = [],
  timeoutMs, verifiedUrls = new Map()
}) {
  const storage = createPreviewStore(blobToken && (image => storeImage({
    ...image, uploadId, blobToken, signal: AbortSignal.any([image.signal, AbortSignal.timeout(8000)])
  })));
  const urls = new Map(verifiedUrls);
  const result = await collectPublicThumbnailAssets({
    records, today, checkpoint, excludedTabs, timeoutMs,
    store(image) {
      if (!urls.has(image.imageSha256)) {
        urls.set(image.imageSha256, storage.store(image));
      }
      return urls.get(image.imageSha256);
    }
  });
  const assets = result.assets.map(asset => ({ ...asset, uploadId,
    contentType: previewHash(asset.url) ? "image/webp" : asset.contentType }));
  const fallbackFiles = await storage.persist(assets, checkpoint);
  await checkpoint?.(true);
  return {
    ...result, assets, uploadId, fallbackFiles, importedCount: assets.length,
    importedSheets: [...new Set(assets.map((asset) => asset.sheetName))]
  };
}

export async function importThumbnailWorkbook({
  file,
  spreadsheetId = "",
  excludedTabs = [],
  sourceKind = "thumbnail",
  blobToken = "",
  excludedSheetNames = []
}) {
  if (Number(file.size || 0) > MAX_WORKBOOK_BYTES) {
    const error = new Error("The XLSX snapshot is larger than 220 MB. Export only the active thumbnail tabs and upload that smaller file.");
    error.status = 413;
    throw error;
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  return importThumbnailWorkbookBuffer({
    buffer,
    filename: file.name || "thumbnail-snapshot.xlsx",
    spreadsheetId,
    excludedTabs,
    sourceKind,
    blobToken,
    excludedSheetNames
  });
}

export async function importThumbnailWorkbookBuffer({
  buffer,
  spreadsheetId = "",
  excludedTabs = [],
  filename = "thumbnail-snapshot.xlsx",
  sourceKind = "thumbnail",
  blobToken = "",
  uploadId = crypto.randomUUID(),
  checkpoint,
  excludedSheetNames = [],
  saveUploadRecord = true
}) {
  if (!buffer?.length) {
    const error = new Error("The uploaded XLSX file is empty.");
    error.status = 400;
    throw error;
  }
  if (buffer.length > MAX_WORKBOOK_BYTES) {
    const error = new Error("The XLSX snapshot is larger than 220 MB. Export only the active thumbnail tabs and upload that smaller file.");
    error.status = 413;
    throw error;
  }
  const storage = createPreviewStore(blobToken && (image => storeImage({
    ...image, uploadId, blobToken, signal: AbortSignal.timeout(8000)
  })));
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  await checkpoint?.();
  const plan = planThumbnailSnapshot({
    workbook, spreadsheetId, targets: await listThumbnailPreviewTargets(), excludedTabs, excludedSheetNames
  });
  const assets = [];
  const urls = new Map();
  for (const { buffer: image, ...asset } of plan.images) {
    await checkpoint?.();
    const url = urls.get(asset.imageSha256) || await storage.store({ ...asset, buffer: image });
    urls.set(asset.imageSha256, url);
    assets.push({ ...asset, url, uploadId, contentType: previewHash(url) ? "image/webp" : asset.contentType });
  }
  const fallbackFiles = await storage.persist(assets, checkpoint);
  // Publish all variants together after every file has been stored successfully.
  await checkpoint?.(true);
  await saveThumbnailPreviews(assets);
  const importedCount = assets.length;
  if (saveUploadRecord) await saveUpload({ uploadId, filename, sourceKind, importedCount });
  return {
    uploadId, importedCount, fallbackFiles, importedSheets: [...new Set(assets.map((asset) => asset.sheetName))],
    skippedSheets: plan.skippedSheets, skippedImages: plan.skippedImages, warnings: plan.warnings
  };
}

export function planThumbnailSnapshot({
  workbook, targets, spreadsheetId = "", excludedTabs = [], excludedSheetNames = [], today
}) {
  const excluded = new Set(excludedSheetNames.map(normalizeSheetName).filter(Boolean));
  const skippedSheets = new Set();
  const warnings = [];
  const groups = new Map();
  const workbooks = new Set();
  let total = 0;
  for (const worksheet of workbook.worksheets) {
    const name = normalizeSheetName(worksheet.name);
    const images = worksheet.getImages();
    total += images.length;
    if (!images.length) continue;
    const headers = thumbnailHeaderMap(worksheet);
    if (excluded.has(name) || !headers.size) {
      skippedSheets.add(worksheet.name);
      continue;
    }
    const rows = parseSheetRecords({
      spreadsheetId, sourceKind: "thumbnail", sheetName: worksheet.name,
      values: worksheetToValues(worksheet), today
    });
    const rowsByNumber = new Map(rows.map((record) => [record.rowNumber, record]));
    for (const image of images) {
      const rowNumber = image.range?.tl?.nativeRow + 1;
      const option = headers.get(image.range?.tl?.nativeCol + 1);
      const row = rowsByNumber.get(rowNumber);
      if (!option || !row?.videoId || !row.startDate || row.testType !== "thumbnail" ||
          row.troubles.some((item) => item.code === "conflicting_video_ids")) {
        skippedSheets.add(worksheet.name);
        continue;
      }
      const matches = targets.filter((target) =>
        (!spreadsheetId || spreadsheetId === target.spreadsheetId) &&
        snapshotNameMatches(target.sheetName, name) && target.videoId === row.videoId &&
        target.startDate === row.startDate && target.contentHash === row.contentHash);
      if (matches.length !== 1 || sourceTabPolicy(matches[0], excludedTabs).mode !== "active") {
        skippedSheets.add(worksheet.name);
        continue;
      }
      const target = matches[0];
      workbooks.add(target.spreadsheetId);
      const key = previewKey(target, "");
      if (!groups.has(key)) groups.set(key, { worksheet, rowNumber, variants: new Map(), ambiguous: false });
      const group = groups.get(key);
      const media = workbook.getImage(image.imageId);
      if (!media?.buffer?.length || group.worksheet !== worksheet || group.rowNumber !== rowNumber || group.variants.has(option)) {
        group.ambiguous = true;
        skippedSheets.add(worksheet.name);
        continue;
      }
      group.variants.set(option, {
        ...target, rowNumber, option, buffer: media.buffer, contentType: mediaContentType(media.extension),
        imageSha256: crypto.createHash("sha256").update(media.buffer).digest("hex")
      });
    }
  }
  const images = [];
  if (workbooks.size > 1) {
    warnings.push("Snapshot matches multiple source workbooks. Select a workbook before importing.");
    for (const sheet of workbook.worksheets) skippedSheets.add(sheet.name);
  } else {
    for (const group of groups.values()) {
      if (!group.ambiguous) images.push(...group.variants.values());
    }
  }
  const skippedImages = total - images.length;
  if (skippedImages) warnings.push(`${skippedImages} images excluded or not uniquely matched to a verified test. Check workbook, tab, video and start date.`);
  return { images, skippedImages, skippedSheets: [...skippedSheets], warnings };
}

function normalizeSheetName(value) {
  return String(value || "").trim().toLowerCase().normalize("NFKC").replace(/\s+/g, " ");
}

function snapshotNameMatches(title, name) {
  // XLSX cannot encode characters such as the slash in "A/B". Never use a
  // transformed title alone: video, date, hash and a unique match are required.
  return ["_", " ", "-", ""].some((replacement) => {
    const safe = title.replace(/[\\/:*?\[\]]/g, replacement);
    return normalizeSheetName(safe.slice(0, 31)) === name;
  });
}

function thumbnailHeaderMap(worksheet) {
  const map = new Map();
  const limit = Math.max(worksheet.rowCount || 0, 1);
  let nonEmptyRows = 0;
  for (let rowNumber = 1; rowNumber <= limit && map.size < 2 && nonEmptyRows < 200; rowNumber += 1) {
    const candidate = new Map();
    let nonEmpty = false;
    worksheet.getRow(rowNumber).eachCell((cell, colNumber) => {
      if (String(normalizeWorkbookCell(cell.value) ?? "").trim()) nonEmpty = true;
      const text = normalizeHeader(normalizeWorkbookCell(cell.value));
      const match = text.match(/^(?:thumbnail|image|option|variant)\s*[-:]?\s*([abc])$/) ||
        text.match(/^([abc])\s*[-:]?\s*(?:thumbnail|image)$/);
      if (match) candidate.set(colNumber, match[1].toUpperCase());
    });
    if (nonEmpty) nonEmptyRows += 1;
    const options = new Set(candidate.values());
    if (options.has("A") && options.has("B")) {
      if (candidate.size !== options.size) return new Map();
      for (const [column, option] of candidate) map.set(column, option);
    }
  }
  return map;
}

async function storeImage({ buffer, contentType, uploadId, imageSha256, blobToken, signal }) {
  const extension = contentType.split("/")[1] || "png";
  const filename = `thumbnail-previews/${uploadId}/${imageSha256}.${extension}`;
  const blob = await putPreviewBlob(filename, buffer, { contentType, token: blobToken, abortSignal: signal });
  return blob.url;
}

function normalizeWorkbookCell(value) {
  if (value == null) return "";
  if (typeof value !== "object") return String(value);
  if (Array.isArray(value.richText)) return value.richText.map((item) => item.text || "").join("");
  if (Object.prototype.hasOwnProperty.call(value, "text")) return String(value.text || "");
  if (Object.prototype.hasOwnProperty.call(value, "result")) return String(value.result || "");
  return String(value);
}

function mediaContentType(extension = "png") {
  const normalized = String(extension).replace(".", "").toLowerCase();
  if (normalized === "jpg" || normalized === "jpeg") return "image/jpeg";
  if (normalized === "webp") return "image/webp";
  if (normalized === "gif") return "image/gif";
  return "image/png";
}
