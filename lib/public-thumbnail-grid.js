import htmlParser from "next/dist/compiled/node-html-parser/index.js";
import { extractVideoId, inspectWorkbookSheets, linkedThumbnailColumns, normalizeHeader, parseDate, parseSheetRecords } from "./domain.mjs";

// htmlview embeds a JS array of tab descriptors. Decode only string literals,
// never execute the script or follow a provider-supplied pageUrl.
export function publicThumbnailTabs(html, root) {
  const entries = /items\.push\(\{\s*name:\s*("(?:\\.|[^"\\])*")\s*,\s*pageUrl:\s*("(?:\\.|[^"\\])*")\s*,\s*gid:\s*"(\d+)"/g;
  const decode = (text) => JSON.parse(text.replace(/\\x([\da-f]{2})/gi, "\\u00$1"));
  const tabs = [];
  for (const [, name, page, gid] of html.matchAll(entries)) {
    if (decode(page) !== root + "/htmlview/sheet?headers=true&gid=" + gid) {
      throw new Error("Inconsistent workbook metadata");
    }
    tabs.push({ title: decode(name).trim(), gid });
  }
  return tabs;
}

export function readGrid(html, gid) {
  if (!/^\d+$/.test(String(gid)) || !/<\/table\s*>/i.test(html)) throw new Error("Incomplete grid");
  const tables = htmlParser.parse(html).querySelectorAll("table.waffle");
  if (tables.length !== 1) throw new Error("Unsupported grid");
  const spans = tables[0].querySelectorAll("[rowspan]");
  const footer = spans[0];
  if (footer && (spans.length !== 1 || footer.rawTagName !== "td" ||
      footer.getAttribute("rowspan") !== "2" || footer.getAttribute("colspan") !== "14" ||
      !/^\u2191 [A-Za-z]+ \d{1,2} - \d{1,2} \| \d{1,2} Days Metrics \u2191$/.test(footer.text.trim().replace(/\s+/g, " ")))) {
    throw new Error("Unsupported grid");
  }
  let footerRow;
  const values = [];
  const cells = new Map();
  for (const tr of tables[0].querySelectorAll("tr")) {
    const heading = tr.querySelector("th");
    if (!heading?.id) continue; // Column headings and frozen-row separators.
    const number = Number(heading.text.trim());
    if (!Number.isInteger(number) || number < 1 || number > 50000 ||
        heading.id !== gid + "R" + (number - 1) || cells.has(number)) {
      throw new Error("Unverified grid row");
    }
    const row = [];
    for (const td of tr.querySelectorAll("td")) {
      const span = Number(td.getAttribute("colspan") ?? 1);
      if (!Number.isInteger(span) || span < 1 || row.length + span > 512) throw new Error("Invalid grid span");
      row.push(td, ...Array(span - 1).fill(null));
    }
    // The second row of a vertical merge has no placeholder td. Never
    // expose either row for matching, or carry its offset into later rows.
    if (footer && row.includes(footer)) footerRow = number;
    if (footerRow && (number === footerRow || number === footerRow + 1)) {
      // A row-number link in the th is not sheet content.
      if ((number === footerRow && (row.length !== 14 || row[0] !== footer)) ||
          row.some(cell => cell && (cell.querySelector("img") ||
            (cell !== footer && (cell.text.trim() || cell.querySelector("a")))))) {
        throw new Error("Unsupported grid");
      }
      row.length = 0;
    }
    cells.set(number, row);
    values[number - 1] = row.map((cell) => cell?.text.trim() || "");
  }
  if (footer && !footerRow) throw new Error("Unsupported grid");
  return { values, cells };
}

function variantColumns(headers, linked) {
  if (linked) return new Map(Object.entries(linked.options));
  const columns = new Map();
  headers.forEach((header, index) => {
    const text = normalizeHeader(header);
    const match = text.match(/^(?:thumbnail|image|option|variant)\s*[-:]?\s*([abc])$/) ||
      text.match(/^([abc])\s*[-:]?\s*(?:thumbnail|image)$/);
    if (!match) return;
    const option = match[1].toUpperCase();
    if (columns.has(option)) throw new Error("Ambiguous thumbnail columns");
    columns.set(option, index);
  });
  if (!columns.has("A") || !columns.has("B")) throw new Error("Missing thumbnail columns");
  return columns;
}

function conflictingLink(cells, videoId) {
  for (const cell of cells) {
    for (const anchor of cell?.querySelectorAll("a") || []) {
      const href = anchor.getAttribute("href") || "";
      const link = new URL(href, "https://docs.google.com");
      const targets = [href, ...link.searchParams.getAll("q"), ...link.searchParams.getAll("url")];
      for (const target of targets) {
        const id = extractVideoId(target);
        if (id && id !== videoId) return true;
        if (id && new URL(target, "https://docs.google.com").searchParams.getAll("v").length > 1) return true;
      }
    }
  }
  return false;
}

function variantsForRow(cells, columns, record) {
  const needsC = record.configuredVariantCount === 3 || record.watchTimeShare?.C != null || record.options?.C;
  if (!columns.has("C") && needsC) return null;
  const variants = [];
  for (const [option, index] of columns) {
    const cell = cells[index];
    if (!cell || Number(cell.getAttribute("colspan") ?? 1) !== 1) return null;
    const images = cell.querySelectorAll("img");
    if (option === "C" && !images.length && !cell.text.trim() && !needsC) continue;
    if (images.length !== 1) return null;
    const src = images[0].getAttribute("src");
    if (!/^https:\/\/docs\.google\.com\/sheets-images-rt\/[\w-]+(?:=w\d+-h\d+)?$/.test(src)) return null;
    variants.push({ option, src });
  }
  // Do not mistake an unlabeled or shifted cell image for a missing C.
  const count = cells.reduce((sum, cell) => sum + (cell?.querySelectorAll("img").length || 0), 0);
  return count === variants.length && new Set(variants.map(item => item.src)).size === count ? variants : null;
}

function uniqueIndex(rows, key) {
  const index = new Map();
  for (const row of rows) index.set(row[key], index.has(row[key]) ? null : row);
  return index;
}

export function planPublicThumbnailTab({ html, gid, records, today }) {
  if (!records.length) return [];
  const { spreadsheetId, sheetName, externalTabId = "" } = records[0];
  if (!spreadsheetId || !sheetName || records.some(record =>
    record.spreadsheetId !== spreadsheetId || record.sheetName !== sheetName ||
    String(record.externalTabId ?? "") !== String(externalTabId) ||
    (String(externalTabId) && String(externalTabId) !== String(gid)))) return [];
  const { values, cells } = readGrid(html, gid);
  const sourceKind = "thumbnail";
  const [sheet] = inspectWorkbookSheets({ sourceKind, sheets: [{ values }] });
  if (sheet.testType !== sourceKind) throw new Error("Missing thumbnail header");
  const headers = values[sheet.headerRow - 1];
  const linked = linkedThumbnailColumns(headers);
  const columns = variantColumns(headers, linked);
  const locations = uniqueIndex(records, "rowNumber");
  // A displayed date without a year can change meaning on a later read.
  // Use the hydrated year only for the very same cell, row and video.
  if (linked) {
    for (const record of records) {
      const display = record.sourcePayload?.displayStart;
      if (display === undefined) continue;
      const number = record.rowNumber;
      const row = values[number - 1];
      const dateCell = cells.get(number)?.[linked.start];
      if (!locations.get(number) || number <= sheet.headerRow || !record.videoId ||
          extractVideoId(row?.[0]) !== record.videoId || !display || dateCell?.text !== display ||
          !record.startDate || parseDate(display, record.startDate).date !== record.startDate) {
        locations.set(number, null);
        continue;
      }
      row[linked.start] = record.startDate;
    }
  }
  const parsed = parseSheetRecords({ spreadsheetId, externalTabId, sourceKind, sheetName, values, today });
  const byHash = uniqueIndex(parsed, "contentHash");
  const targets = uniqueIndex(records, "contentHash");
  const rows = [];
  for (const record of records) {
    const row = byHash.get(record.contentHash);
    const tabChannel = record.sheetChannel ?? record.channel;
    // Embedded image cells are blank in CSV, so a variant-column swap can
    // leave the content hash and attempt ID unchanged. Verify the source
    // column mapping independently before attributing a grid image.
    const source = record.sourcePayload;
    if (!record.testRunId || record.sourceKind !== sourceKind || record.testType !== sourceKind ||
        !/^[\w-]{11}$/.test(record.videoId) ||
        (source?.spreadsheetId && source.spreadsheetId !== spreadsheetId) ||
        (source?.externalTabId != null && String(source.externalTabId) !== String(externalTabId)) ||
        (source?.sheetName && source.sheetName !== sheetName) ||
        (source?.rowNumber && source.rowNumber !== record.rowNumber)) continue;
    if (source?.headers) {
      const original = variantColumns(source.headers, linkedThumbnailColumns(source.headers));
      // HTML view omits hidden columns, including an unused Thumbnail C.
      // A and B are mandatory in both maps. Match every visible variant;
      // variantsForRow still requires C whenever this attempt uses it.
      if ([...columns].some(([key, index]) => original.get(key) !== index)) continue;
    }
    if (!row || !targets.get(record.contentHash) || !locations.get(record.rowNumber) ||
        row.rowNumber !== record.rowNumber || (tabChannel && tabChannel !== row.channel) ||
        record.testRunId !== row.testRunId ||
        !row.videoId || row.videoId !== record.videoId || !row.startDate || row.startDate !== record.startDate ||
        row.troubles.some((item) => item.code === "conflicting_video_ids")) continue;
    const rowCells = cells.get(row.rowNumber);
    if (rowCells.length !== headers.length || conflictingLink(rowCells, row.videoId)) continue;
    const variants = variantsForRow(rowCells, columns, record);
    if (variants) rows.push({ record, variants });
  }
  return rows;
}
