import fs from "node:fs/promises";
import { Readable } from "node:stream";
import ExcelJS from "exceljs";
import htmlParser from "next/dist/compiled/node-html-parser/index.js";
import { google } from "googleapis";
import { extractVideoId, findHeaderRow, linkedThumbnailColumns, normalizeHeader, parseDate } from "./domain.mjs";
import { publicThumbnailTabs, readGrid } from "./public-thumbnail-grid.js";
import { boundedBody, confirmTabCoverage, replacementError } from "./public-tab-reliability.js";
import { fetchWithTimeout } from "./fetch.js";
import { isScanCancelledError } from "./scan-cancellation.mjs";
import { missingSourceTabs, sourceTabIdentityError } from "./source-tabs.mjs";

const SHEETS_READONLY_SCOPE = "https://www.googleapis.com/auth/spreadsheets.readonly";
const MAX_LINKED_WORKBOOKS = 30;

export async function readSpreadsheetValues({ spreadsheetId, config, sourceKind = "", preferPublicCsv = false, skipSheetNames = [], skipTabs = [], checkpoint, knownTabs = [], request = fetchWithTimeout }) {
  if (!spreadsheetId) return [];
  // Never downgrade an authenticated read to public access on failure.
  const authenticated = hasSheetsApiAuth(config);
  return readWorkbookGraph({
    spreadsheetId, checkpoint, knownTabs, sourceKind,
    readWorkbook: async (workbookId, verifyTabs) => {
      const options = { spreadsheetId: workbookId, config, sourceKind, skipSheetNames, checkpoint, request,
        skipTabs: verifyTabs ? tab => sheetIsSkipped(tab, skipSheetNames, skipTabs) ||
          !verifyTabs.some(old => old.title === tab.title && (!tab.externalTabId ||
            old.externalTabId === tab.externalTabId)) : skipTabs };
      if (authenticated) return readSpreadsheetValuesWithApi(options);
      // Keep the typed, hyperlink-preserving reader for existing title books
      // whose identities were established by exported worksheet name. Changing
      // both provider and tab key mid-scan creates a second set of attempts.
      const prior = knownTabs.filter(tab => tab.spreadsheet_id === workbookId);
      if (sourceKind === "title" && prior.some(tab => tab.previously_active) &&
          prior.every(tab => !tab.external_tab_id)) {
        try {
          return await readSpreadsheetValuesFromPublicXlsx(options);
        } catch (error) {
          if (isScanCancelledError(error)) throw error;
          await checkpoint?.();
        }
      }
      return readPublicWorkbook({ ...options, verify: Boolean(verifyTabs), preferPublicCsv });
    }
  });
}

async function readPublicWorkbook(options) {
  let tabs;
  let failure;
  try {
    tabs = await readSpreadsheetValuesFromPublicCsvTabs(options);
  } catch (error) {
    if (isScanCancelledError(error)) throw error;
    failure = error;
  }
  if (tabs && !tabs.some(tab => tab.retryWorkbook)) return tabs;
  await options.checkpoint?.();
  // Only one bounded fallback for this workbook. Never substitute an XLSX
  // sheet by position, or replace good siblings with a different snapshot.
  try {
    const workbook = await readSpreadsheetValuesFromPublicXlsx(options);
    if (!tabs) {
      if (options.verify) throw new Error("The second read lost its tab inventory");
      workbook.readWarnings = ["Tab inventory failed; used XLSX instead: " + failure.message];
      return workbook;
    }
    const root = "https://docs.google.com/spreadsheets/d/" + encodeURIComponent(options.spreadsheetId);
    const manifest = tabs.some(tab => tab.retryWorkbook && tab.externalTabId)
      ? publicThumbnailTabs(await publicTabHtml(options.request, root + "/htmlview"), root) : [];
    const recovered = new Set();
    for (const tab of tabs) {
      if (!tab.retryWorkbook) continue;
      const matches = workbook.filter(other => other.title === tab.title && other.identityVerified);
      if (matches.length !== 1 || !matches[0].values.length) continue;
      if (tab.externalTabId) {
        const entries = manifest.filter(entry => entry.title === tab.title.trim() || entry.gid === tab.externalTabId);
        if (entries.length !== 1 || entries[0].gid !== tab.externalTabId || entries[0].title !== tab.title.trim()) continue;
      }
      Object.assign(tab, { values: matches[0].values, readStatus: "fresh", identityVerified: true,
        readError: "", retryWorkbook: false });
      recovered.add(tab.title);
    }
    if (recovered.size) {
      tabs.readWarnings = ["Verified via XLSX: " + [...recovered].join(", ")];
      tabs.readIncomplete = tabs.some(tab => !tab.identityVerified && !tab.skippedByPolicy);
    }
  } catch (error) {
    if (isScanCancelledError(error)) throw error;
    if (!tabs) throw new Error(`Public tab read failed: ${failure.message}. XLSX failed: ${error.message}`);
    tabs.readWarnings = [...(tabs.readWarnings || []), "Workbook fallback unavailable: " + error.message];
    tabs.readIncomplete = true;
  }
  return tabs;
}

async function readSpreadsheetValuesWithApi({ spreadsheetId, config, skipSheetNames = [], skipTabs = [], checkpoint }) {
  const auth = await createSheetsAuth(config);
  const sheetsApi = google.sheets({ version: "v4", auth });
  const metadata = await sheetsApi.spreadsheets.get({
    spreadsheetId,
    fields: "sheets(properties(sheetId,title))"
  }, {
    timeout: 20_000
  });
  const tabs = (metadata.data.sheets || [])
    .map((sheet) => ({ title: sheet.properties?.title || "", externalTabId: String(sheet.properties?.sheetId ?? "") }))
    .filter((sheet) => sheet.title);
  if (!tabs.length) throw new Error("No tabs in Sheets API metadata.");
  const activeTitles = tabs
    .filter((tab) => !sheetIsSkipped({ ...tab, spreadsheetId }, skipSheetNames, skipTabs))
    .map((tab) => tab.title);
  if (!activeTitles.length) {
    return tabs.map((tab) => ({ ...tab, values: [], spreadsheetId, skippedByPolicy: true, readStatus: "skipped" }));
  }
  const ranges = activeTitles.map((title) => quoteSheetName(title));
  const values = await sheetsApi.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges,
    majorDimension: "ROWS"
  }, {
    timeout: 30_000
  });
  const readWarnings = [];
  await checkpoint?.();
  const formulas = await sheetsApi.spreadsheets.values.batchGet({
    spreadsheetId,
    ranges,
    majorDimension: "ROWS",
    valueRenderOption: "FORMULA"
  }, { timeout: 30_000 }).catch((error) => {
    if (isScanCancelledError(error)) throw error;
    readWarnings.push("Formula links could not be verified. Workbook discovery is incomplete.");
    return { data: { valueRanges: [] } };
  });
  const result = verifyApiRanges(tabs, activeTitles, values.data.valueRanges || [], spreadsheetId);
  if (!readWarnings.length) {
    try {
      const verified = verifyApiRanges(tabs, activeTitles, formulas.data.valueRanges || [], spreadsheetId);
      if (verified.some((tab) => tab.readError)) throw new Error("Missing formula range");
      result.linkedSpreadsheetIds = extractLinkedSpreadsheetIds(verified.flatMap((tab) => tab.values));
    } catch {
      readWarnings.push("Unverified formula ranges; linked workbook discovery is partial.");
    }
  }
  result.readWarnings = readWarnings;
  result.readIncomplete = readWarnings.length > 0;
  return result;
}

export function verifyApiRanges(tabs, activeTitles, ranges, spreadsheetId) {
  const active = new Set(activeTitles);
  const byTitle = new Map();
  for (const range of ranges) {
    const label = String(range.range || "");
    const boundary = label.lastIndexOf("!");
    if (boundary < 1 || boundary === label.length - 1) throw new Error("Invalid Sheets API range.");
    const title = label.slice(0, boundary);
    const name = title.startsWith("'") ? title.slice(1, -1).replaceAll("''", "'") : title;
    if (!active.has(name)) throw new Error("Unexpected Sheets API range.");
    byTitle.set(name, byTitle.has(name) ? null : range);
  }
  return tabs.map((tab) => {
    const base = { ...tab, spreadsheetId, values: [] };
    if (!active.has(tab.title)) return { ...base, skippedByPolicy: true, readStatus: "skipped" };
    const range = byTitle.get(tab.title);
    if (!range || (range.values !== undefined && (!Array.isArray(range.values) || !range.values.every(Array.isArray)))) {
      return { ...base, readStatus: "failed", readError: "Missing or ambiguous API range" };
    }
    return { ...base, values: range.values || [], identityVerified: true, readStatus: "fresh" };
  });
}

async function readSpreadsheetValuesFromPublicXlsx({ spreadsheetId, skipSheetNames = [], skipTabs = [], request, preferPublicCsv, sourceKind }) {
  const maxBytes = (preferPublicCsv || sourceKind === "thumbnail" ? 12 : 24) * 1024 * 1024;
  const buffer = await downloadPublicSpreadsheetBuffer({ spreadsheetId, request, maxBytes });
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(buffer);
  if (!workbook.worksheets.length) throw new Error("No worksheets in XLSX export.");
  const result = workbook.worksheets.map((worksheet) => {
    // Excel worksheet.id is a position in the export, never a Google gid.
    const tab = { spreadsheetId, title: worksheet.name, externalTabId: "" };
    const skipped = sheetIsSkipped(tab, skipSheetNames, skipTabs);
    return {
      ...tab, identityVerified: !skipped, values: skipped ? [] : worksheetToValues(worksheet),
      skippedByPolicy: skipped, readStatus: skipped ? "skipped" : "fresh"
    };
  });
  result.linkedSpreadsheetIds = extractWorkbookLinkedSpreadsheetIds(workbook,
    new Set(result.filter((tab) => !tab.skippedByPolicy).map((tab) => tab.title)));
  return result;
}

async function publicTabHtml(request, url) {
  const response = await request(url, { redirect: "manual", credentials: "omit", cache: "no-store", timeoutMs: 8_000 });
  if (response.status !== 200 || response.headers.get("content-range")) {
    throw new Error(`Public tab HTML HTTP ${response.status}`);
  }
  return (await boundedBody(response, 8 * 1024 * 1024)).toString("utf8");
}

function resolvePublicTabIds(tabs, manifest) {
  // Some public exports expose only captions. Keep the exact-name CSV fallback
  // in that case, but never guess a gid by tab position or normalized similarity.
  if (!manifest.length) return;
  for (const tab of tabs) {
    const title = tab.title.trim();
    const matches = manifest.filter(entry => entry.title === title);
    const gid = matches[0]?.gid;
    if (matches.length !== 1 || tabs.filter(entry => entry.title.trim() === title).length !== 1 ||
        manifest.some(entry => entry.gid === gid && entry.title !== title) ||
        (tab.externalTabId && tab.externalTabId !== gid) ||
        tabs.some(other => other !== tab && other.externalTabId === gid)) {
      tab.readError = "Missing or ambiguous public tab identity";
    } else {
      tab.externalTabId = gid;
    }
  }
}

function missingTrackerLinks({ title, values }, sourceKind) {
  // Only the simplified tracker stores the URL behind the Videos column.
  // Inspect its header before considering a grid download for a large workbook.
  if (sourceKind === "thumbnail" || !values.slice(0, 200).some(row => row.some(cell => /^videos$/i.test(cell)))) return null;
  const layout = findHeaderRow(values, sourceKind, title);
  if (!layout?.countOnlyTitleTracker && layout?.issue?.code !== "unreadable_title_tracker") return null;
  const { rowIndex } = layout;
  const headers = layout.headers.map(normalizeHeader);
  const video = headers.indexOf("videos");
  const start = headers.indexOf("test start date");
  const test = headers.indexOf("test");
  const context = headers.flatMap((name, i) =>
    ["test", "videos", "publish date", "test start date", "test finish date"].includes(name) ? [i] : []);
  const missing = [];
  for (let i = rowIndex + 1; i < values.length; i++) {
    const row = values[i];
    if (/^a-b(-c)?$/.test(normalizeHeader(row[test]).replace(/\s+/g, "")) &&
        row[video] && row[start] && !extractVideoId(row[video])) missing.push(i);
  }
  if (!missing.length) return null;
  if (new Set(context.map(i => headers[i])).size !== context.length) throw new Error("Ambiguous tracker headers");
  return { rowIndex, headers, video, context, missing };
}

function trackerVideoId(href) {
  let url = new URL(href, "https://docs.google.com");
  if (["www.google.com", "google.com", "docs.google.com"].includes(url.hostname) && url.pathname === "/url") {
    const targets = [...url.searchParams.getAll("q"), ...url.searchParams.getAll("url")];
    if (targets.length !== 1) return "";
    url = new URL(targets[0]);
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return "";
  if (url.hostname === "youtu.be") return url.pathname.match(/^\/([\w-]{11})\/?$/)?.[1];
  if (url.hostname === "studio.youtube.com") return url.pathname.match(/^\/video\/([\w-]{11})(?:\/|$)/)?.[1];
  if (!["www.youtube.com", "youtube.com", "m.youtube.com"].includes(url.hostname)) return "";
  if (url.pathname === "/watch" && url.searchParams.getAll("v").length === 1) {
    const id = url.searchParams.get("v");
    return /^[\w-]{11}$/.test(id) ? id : "";
  }
  return url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]{11})\/?$/)?.[1];
}

function restoreTrackerLinks(values, { rowIndex, headers, video, context, missing }, grid) {
  const header = grid.values[rowIndex] || [];
  if (context.some(i => normalizeHeader(header[i]) !== headers[i])) throw new Error("Wrong title tracker grid");
  for (const index of missing) {
    const row = values[index];
    const cells = grid.cells.get(index + 1);
    if (!cells || context.some(i => (row[i] || "") !== (grid.values[index][i] || ""))) {
      throw new Error(`Title tracker row ${index + 1} changed between reads`);
    }
    const links = cells[video].querySelectorAll("a[href]");
    const ids = new Set(links.map(link => trackerVideoId(link.getAttribute("href"))));
    const [id] = ids;
    if (!id || ids.size !== 1 || row.map(value => extractVideoId(value)).some(other => other && other !== id)) {
      throw new Error(`Missing or conflicting video link on tracker row ${index + 1}`);
    }
    row[video] += " https://www.youtube.com/watch?v=" + id;
  }
}

// The public CSV is formatted for display. On legacy comparison tabs March 6
// can mean any year. Read the typed date only after cross-checking the row.
export function applyLinkedDates(sheet, layout, raw) {
  const rows = raw?.table?.rows;
  const start = layout.headers.map(normalizeHeader).indexOf("test start date");
  if (start < 0 || !Array.isArray(rows) || raw.status !== "ok" || raw.table.cols?.[start]?.type !== "date") {
    throw new Error("Missing typed test dates");
  }
  const displayStarts = {};
  for (let i = layout.rowIndex + 1; i < sheet.values.length; i++) {
    const row = sheet.values[i];
    const shown = row[start];
    if (!shown || !extractVideoId(row[0]) || /\d{4}/.test(shown)) continue;
    const typed = rows[i]?.c;
    const cell = typed?.[start];
    const match = /^Date\((\d{4}),(\d{1,2}),(\d{1,2})\)$/.exec(cell?.v);
    if (!match || typed[0]?.v !== row[0] || String(cell.f ?? "").trim() !== shown ||
        String(typed[3]?.v ?? "").trim() !== row[3]) throw new Error("Test date row changed between reads");
    const date = parseDate(match[1] + "-" + (Number(match[2]) + 1) + "-" + match[3]).date;
    if (!date) throw new Error("Invalid typed test date");
    displayStarts[i + 1] = shown;
    row[start] = date;
  }
  sheet.displayStarts = displayStarts;
}

// A chart response can silently contain the first worksheet, or blank out
// minority types. Verify the actual cells against a grid with gid-prefixed rows.
function sameGrid(values, grid) {
  if (!grid.cells.size) return false;
  for (let i = 0; i < Math.max(values.length, grid.values.length); i++) {
    const row = values[i] || [];
    const cells = grid.values[i] || [];
    for (let j = 0; j < Math.max(row.length, cells.length); j++) {
      if ((row[j] || "") !== (cells[j] || "")) return false;
    }
  }
  return true;
}

async function readTabCsv(request, url, options, spreadsheetId, tab) {
  const response = await request(url, options);
  if (response.url) {
    const final = new URL(response.url);
    const book = final.pathname.match(/\/spreadsheets\/d\/([^/]+)/)?.[1];
    if ((book && book !== spreadsheetId) ||
        (tab.externalTabId && final.searchParams.has("gid") && final.searchParams.get("gid") !== tab.externalTabId)) {
      throw new Error("Unexpected workbook or tab in CSV response");
    }
  }
  if (response.status !== 200 || response.headers.get("content-range") ||
      !/^(text\/csv|application\/csv|text\/plain|application\/octet-stream)\b/i.test(response.headers.get("content-type") || "")) {
    throw new Error(`Invalid CSV response (HTTP ${response.status})`);
  }
  const csv = (await boundedBody(response, 16 * 1024 * 1024)).toString("utf8");
  if (/^\s*(?:<|google\.visualization\.)/i.test(csv)) throw new Error("Invalid CSV response");
  return parsePublicCsvValues(csv);
}

async function publicInventory(request, root, options, checkpoint) {
  try {
    const page = await request(root + "/edit?usp=sharing", options);
    if (page.status !== 200 || page.headers.get("content-range")) throw new Error(`Workbook metadata HTTP ${page.status}`);
    const tabs = extractPublicSheetTabs((await boundedBody(page, 12 * 1024 * 1024)).toString("utf8"));
    if (tabs.length) return tabs;
  } catch (error) {
    if (isScanCancelledError(error)) throw error;
  }
  await checkpoint?.();
  const html = await publicTabHtml(request, root + "/htmlview");
  const manifest = publicThumbnailTabs(html, root);
  if (!manifest.length) throw new Error("Google did not expose any readable sheet tabs.");
  const tabs = manifest.map(({ title, gid }) => ({ title, externalTabId: gid }));
  resolvePublicTabIds(tabs, manifest);
  return tabs;
}

export async function readSpreadsheetValuesFromPublicCsvTabs({
  spreadsheetId, sourceKind = "", skipSheetNames = [], skipTabs = [], request = fetchWithTimeout, checkpoint, verify = false
}) {
  const root = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}`;
  const options = { redirect: "follow", credentials: "omit", cache: "no-store", timeoutMs: 25_000 };
  const tabs = await publicInventory(request, root, options, checkpoint);
  const needsManifest = tabs.some(tab => !tab.externalTabId);
  const readWarnings = [];
  if (needsManifest) {
    await checkpoint?.();
    try {
      const html = await publicTabHtml(request, root + "/htmlview");
      resolvePublicTabIds(tabs, publicThumbnailTabs(html, root));
    } catch (error) {
      if (isScanCancelledError(error)) throw error;
      for (const tab of tabs) {
        if (!tab.externalTabId) tab.readError = "Cannot verify public tab identity: " + error.message;
      }
    }
  }
  const sheets = await mapInBatches(tabs, 6, async (tab) => {
    const base = { ...tab, spreadsheetId, values: [] };
    if (sheetIsSkipped(base, skipSheetNames, skipTabs)) {
      return { ...base, skippedByPolicy: true, readStatus: "skipped" };
    }
    if (tab.readError) return { ...base, readStatus: "failed" };
    const query = tab.externalTabId
      ? `gid=${encodeURIComponent(tab.externalTabId)}`
      : `sheet=${encodeURIComponent(tab.title)}`;
    try {
      const readCsv = path => readTabCsv(request, root + path + query, options, spreadsheetId, tab);
      // gviz drops minority cell types (e.g. text outcomes in numeric columns).
      // A tab-specific CSV export preserves both without fetching workbook images.
      let values;
      let chartFallback = false;
      if (tab.externalTabId) {
        try {
          values = await readCsv("/export?format=csv&");
        } catch (error) {
          if (isScanCancelledError(error)) throw error;
          chartFallback = true;
        }
      }
      values ??= await readCsv("/gviz/tq?tqx=out:csv&");
      return { ...base, values, readStatus: "fresh", chartFallback, fingerprint: JSON.stringify(values) };
    } catch (error) {
      if (isScanCancelledError(error)) throw error;
      return { ...base, readError: error.message, readStatus: "failed", retryWorkbook: true };
    }
  }, checkpoint, needsManifest ? 1 : 0);
  // gviz can return the default tab with HTTP 200 for a missing name.
  const first = sheets[0];
  const firstCsv = first.fingerprint;
  for (const sheet of sheets) {
    const replay = sheet !== first && sheet.fingerprint === firstCsv;
    delete sheet.fingerprint;
    if (sheet.readStatus !== "fresh") continue;
    if ((replay && !sheet.chartFallback) || (sheet !== first && !sheet.externalTabId && first.readStatus !== "fresh")) {
      sheet.values = [];
      sheet.readStatus = "failed";
      sheet.readError = replay ? "Possible first-tab replay" : "Cannot verify name without the first tab";
      sheet.retryWorkbook = true;
    } else {
      sheet.identityVerified = true;
    }
  }
  // Check replay against the original CSV before adding any hidden hyperlinks.
  for (const sheet of sheets) {
    if (sheet.readStatus !== "fresh") continue;
    try {
      let grid;
      if (sourceKind && !sheet.externalTabId) {
        throw new Error("Name-only chart response requires independent workbook verification");
      }
      if (sheet.chartFallback || verify) {
        await checkpoint?.();
        const html = await publicTabHtml(request, root + "/htmlview/sheet?headers=true&gid=" + sheet.externalTabId);
        grid = readGrid(html, sheet.externalTabId);
        if (sheet.chartFallback && !sameGrid(sheet.values, grid)) {
          // Some exports silently use the first tab for a gid. A caption
          // alone is never proof: require full agreement with numbered cells.
          await checkpoint?.();
          const exact = root + "/gviz/tq?tqx=out:csv&headers=0&sheet=" + encodeURIComponent(sheet.title);
          sheet.values = await readTabCsv(request, exact, options, spreadsheetId, sheet);
        }
        if (!sameGrid(sheet.values, grid)) throw new Error("Tab content differs from the verified Google grid");
      }
      if (sourceKind === "thumbnail") {
        const layout = findHeaderRow(sheet.values, sourceKind, sheet.title);
        if (layout && linkedThumbnailColumns(layout.headers)) {
          if (!sheet.externalTabId) throw new Error("Unverified date source");
          await checkpoint?.();
          const response = await request(root + "/gviz/tq?tqx=out:json&headers=0&gid=" + sheet.externalTabId, options);
          if (response.status !== 200 || response.headers.has("content-range")) throw new Error("Failed typed date read");
          const text = (await boundedBody(response, 16 * 1024 * 1024)).toString("utf8");
          applyLinkedDates(sheet, layout, JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)));
        }
      }
      const tracker = missingTrackerLinks(sheet, sourceKind);
      if (!tracker) continue;
      if (!sheet.externalTabId) throw new Error("Cannot verify title tracker grid without a gid");
      if (!grid) {
        await checkpoint?.();
        const html = await publicTabHtml(request, root + "/htmlview/sheet?headers=true&gid=" + sheet.externalTabId);
        grid = readGrid(html, sheet.externalTabId);
      }
      restoreTrackerLinks(sheet.values, tracker, grid);
    } catch (error) {
      if (isScanCancelledError(error)) throw error;
      if (sheet.chartFallback) {
        readWarnings.push(`"${sheet.title}" chart read unverified. Text results in numeric columns may be missing.`);
      }
      Object.assign(sheet, { identityVerified: false, readError: error.message, retryWorkbook: true,
        ...(sheet.chartFallback ? { readStatus: "partial" } : { values: [], readStatus: "failed" }) });
    }
  }
  if (readWarnings.length) {
    sheets.readWarnings = readWarnings;
    sheets.readIncomplete = true;
  }
  return sheets;
}

function comparisonOnly(tab) {
  if (!/\b(?:w\s*\/\s*out|without)\s+youtube\s+algorithm\b/i.test(tab.title)) return false;
  const headers = tab.values[0]?.map(normalizeHeader) || [];
  return ["thumbnail a", "thumbnail b", "title / url", "organic views", "test start date"].every(h => headers.includes(h))
    && !headers.some(h => /watch[ -]time share|test finish|winner|result/.test(h));
}

function planningTab(tab) {
  const headers = tab.values[0]?.map(normalizeHeader) || [];
  return /\b(?:potencial|potential|candidate) videos\b/i.test(tab.title)
    && headers.some(h => h.startsWith("studio url")) && headers.some(h => h.startsWith("title / url"))
    && headers.some(h => h.startsWith("notes"))
    && !tab.values.some(row => row.some(cell => /^(?:test start date|test finish date|thumbnail [abc]|title [abc])$/i.test(String(cell).trim())));
}

export async function readWorkbookGraph({ spreadsheetId, readWorkbook, maxWorkbooks = MAX_LINKED_WORKBOOKS, checkpoint, knownTabs = [], sourceKind = "" }) {
  const rootId = String(spreadsheetId || "").trim();
  if (!rootId) return [];
  const queue = [{ spreadsheetId: rootId, parentSpreadsheetId: "", linkedFrom: "" }];
  const visited = new Set();
  const queued = new Set([rootId]);
  function enqueue(id, parentSpreadsheetId, linkedFrom, optional = false) {
    if (!optional) {
      const existing = queue.find(item => item.spreadsheetId === id);
      if (existing) existing.optional = false;
    }
    if (queued.has(id)) return;
    queued.add(id);
    queue.push({ spreadsheetId: id, parentSpreadsheetId, linkedFrom, optional });
  }
  const sheets = [];
  const warnings = [];
  const missingLinkedWorkbooks = [];
  const optionalLinks = [];
  const tabReadFailures = [];
  const workbookReports = [];

  while (queue.length && visited.size < maxWorkbooks) {
    const item = queue.shift();
    if (!item?.spreadsheetId || visited.has(item.spreadsheetId)) continue;
    visited.add(item.spreadsheetId);
    await checkpoint?.();
    let workbookSheets;
    try {
      workbookSheets = await readWorkbook(item.spreadsheetId);
      if (!Array.isArray(workbookSheets) || !workbookSheets.length) throw new Error("Empty workbook inventory.");
    } catch (error) {
      if (item.spreadsheetId === rootId || isScanCancelledError(error)) throw error;
      if (item.optional && !knownTabs.some(t => t.spreadsheet_id === item.spreadsheetId &&
          (t.previously_active || Number(t.cached_rows) > 0))) {
        optionalLinks.push({ spreadsheetId: item.spreadsheetId, linkedFrom: item.linkedFrom });
        continue;
      }
      missingLinkedWorkbooks.push({ spreadsheetId: item.spreadsheetId, linkedFrom: item.linkedFrom, error: error.message });
      const cached = knownTabs.find(tab => tab.spreadsheet_id === item.spreadsheetId)?.cached_rows;
      const detail = !sourceKind ? "Any cached rows were preserved." : Number(cached || 0) > 0
        ? "Existing cached rows may be stale."
        : "No cached rows available.";
      const access = /401|403|not publicly readable/i.test(error.message)
        ? " Viewer access is needed on the linked workbook itself. The next scan will retry." : "";
      warnings.push(`Linked workbook in "${item.linkedFrom || "configured sources"}" could not be read. ${detail} ${error.message.replace(/\.$/, "")}.${access}`);
      workbookReports.push({ spreadsheetId: item.spreadsheetId, parentSpreadsheetId: item.parentSpreadsheetId, linkedFrom: item.linkedFrom, status: "failed", error: error.message, tabs: [] });
      continue;
    }
    const known = knownTabs.filter(tab => tab.spreadsheet_id === item.spreadsheetId);
    const checked = await confirmTabCoverage(workbookSheets, {
      spreadsheetId: item.spreadsheetId, known, sourceKind,
      retry: async tabs => {
        await checkpoint?.();
        return readWorkbook(item.spreadsheetId, tabs);
      }
    });
    const names = new Set();
    const ids = new Set();
    const duplicate = new Set();
    for (const sheet of checked) {
      const name = normalizeSheetName(sheet.title);
      const gid = String(sheet.externalTabId ?? "");
      if (names.has(name)) duplicate.add(`name:${name}`);
      if (gid && ids.has(gid)) duplicate.add(`id:${gid}`);
      names.add(name);
      ids.add(gid);
    }
    const annotated = checked.map((sheet) => {
      const title = sheet.title.trim();
      const gid = String(sheet.externalTabId ?? "");
      const ambiguous = !title || duplicate.has(`name:${normalizeSheetName(title)}`) || duplicate.has(`id:${gid}`);
      const error = ambiguous ? "Ambiguous tab identity" :
        sheet.readError || sourceTabIdentityError(knownTabs, item.spreadsheetId, sheet) || replacementError(known, sheet);
      const tab = {
        ...sheet, title, providerTitle: sheet.title, externalTabId: gid,
        spreadsheetId: item.spreadsheetId, linkedFrom: sheet.linkedFrom || item.linkedFrom
      };
      const unreadable = sheet.identityVerified === false || (sheet.readStatus && sheet.readStatus !== "fresh") ||
        !Array.isArray(sheet.values) || !sheet.values.every(Array.isArray) ||
        (sheet.spreadsheetId && sheet.spreadsheetId !== item.spreadsheetId);
      if (!error && (sheet.skippedByPolicy || sheet.readStatus === "skipped")) {
        return { ...tab, values: [], identityVerified: false, readStatus: "skipped", skippedByPolicy: true };
      }
      if (error || unreadable) {
        const message = error || "Tab read failed";
        tabReadFailures.push({ spreadsheetId: item.spreadsheetId, title, externalTabId: gid, error: message });
        warnings.push(`Tab "${title}" was not refreshed; cached rows preserved: ${message}`);
        return { ...tab, values: [], identityVerified: false, readStatus: "failed", readError: message };
      }
      // Keep the provider evidence available for inspection and link discovery,
      // but never authorize reconciliation from a known ambiguous layout.
      const issue = findHeaderRow(tab.values, sourceKind, title)?.issue;
      if (sourceKind === "thumbnail" && (issue?.code === "old_new_thumbnail_comparison" || comparisonOnly(tab)) && tab.identityVerified === true) {
        return { ...tab, readStatus: "fresh", manualComparison: true };
      }
      if (issue) {
        warnings.push(`Tab "${title}" was not imported: ${issue.message} Cached rows preserved.`);
        return { ...tab, readStatus: "partial", readError: issue.message };
      }
      return { ...tab, readStatus: "fresh" };
    });
    sheets.push(...annotated);
    warnings.push(...(workbookSheets.readWarnings || []));
    const failed = annotated.some((tab) => tab.readStatus === "failed");
    const allFailed = failed && !annotated.some((tab) => ["fresh", "partial"].includes(tab.readStatus));
    const partialTab = annotated.find((tab) => tab.readStatus === "partial");
    const missing = missingSourceTabs(knownTabs, item.spreadsheetId, annotated);
    const missingMessage = missing.length
      ? `Previously active tabs not found: ${missing.map((tab) => tab.current_title).join(", ")}. Cached rows preserved.`
      : "";
    if (missingMessage) warnings.push(missingMessage);
    const partial = workbookSheets.readIncomplete || failed || partialTab || missing.length > 0;
    workbookReports.push({
      spreadsheetId: item.spreadsheetId,
      parentSpreadsheetId: item.parentSpreadsheetId,
      linkedFrom: item.linkedFrom,
      status: allFailed ? "failed" : partial ? "partial" : "fresh",
      error: partial ? (missingMessage || workbookSheets.readWarnings?.[0] || partialTab?.readError || "One or more tabs could not be verified") : "",
      tabs: annotated.map((sheet) => ({
        title: sheet.title,
        externalTabId: sheet.externalTabId || "",
        status: sheet.readStatus || (sheet.readError ? "failed" : sheet.skippedByPolicy ? "skipped" : "fresh")
      }))
    });
    for (const sheet of annotated) {
      for (const linkedId of extractLinkedSpreadsheetIds(sheet.values)) {
        enqueue(linkedId, item.spreadsheetId, sheet.title, sourceKind === "thumbnail" && planningTab(sheet));
      }
    }
    for (const linkedId of failed ? [] : workbookSheets.linkedSpreadsheetIds || []) {
      enqueue(linkedId, item.spreadsheetId, item.linkedFrom || "workbook link");
    }
  }
  // A missing link is not proof that a previously monitored workbook was retired.
  for (const tab of knownTabs) {
    const id = tab.spreadsheet_id;
    if (!id || visited.has(id) || !tab.previously_active) continue;
    visited.add(id);
    const error = "A previously active linked workbook was not reached. Cached rows preserved.";
    missingLinkedWorkbooks.push({ spreadsheetId: id, linkedFrom: "", error });
    workbookReports.push({ spreadsheetId: id, parentSpreadsheetId: "", linkedFrom: "", status: "failed", error, tabs: [] });
    warnings.push(error);
  }
  if (queue.length) warnings.push(`Stopped linked-workbook discovery after ${maxWorkbooks} workbooks. Review the source graph for accidental cycles or excessive links.`);
  sheets.readWarnings = warnings;
  sheets.readIncomplete = workbookReports.some((report) => report.status !== "fresh") || queue.length > 0;
  sheets.missingLinkedWorkbooks = missingLinkedWorkbooks;
  sheets.optionalLinks = optionalLinks;
  sheets.tabReadFailures = tabReadFailures;
  sheets.workbookReports = workbookReports;
  return sheets;
}

async function mapInBatches(items, batchSize, mapper, checkpoint, priorReads = 0) {
  const output = [];
  // A manifest read already consumed one request in the first checkpoint interval.
  while (output.length < items.length) {
    if (!priorReads) await checkpoint?.();
    const batch = items.slice(output.length, output.length + batchSize - priorReads);
    output.push(...await Promise.all(batch.map(mapper)));
    priorReads = 0;
  }
  return output;
}

function normalizedSheetNameSet(values = []) {
  return new Set(values.map(normalizeSheetName).filter(Boolean));
}

function sheetIsSkipped(sheet, skipSheetNames = [], skipTabs = []) {
  if (normalizedSheetNameSet(skipSheetNames).has(normalizeSheetName(sheet.title))) return true;
  if (typeof skipTabs === "function") return skipTabs(sheet);
  return (skipTabs || []).some((policy) => {
    const workbookId = String(policy.spreadsheetId || "").trim();
    if (workbookId && workbookId !== String(sheet.spreadsheetId || "").trim()) return false;
    const externalTabId = String(policy.externalTabId ?? "").trim();
    if (externalTabId && sheet.externalTabId) return externalTabId === String(sheet.externalTabId).trim();
    return normalizeSheetName(policy.sheetName) === normalizeSheetName(sheet.title);
  });
}

function normalizeSheetName(value) {
  return String(value || "").trim().toLowerCase().normalize("NFKC").replace(/\s+/g, " ");
}

export function extractPublicSheetTabs(html) {
  const root = htmlParser.parse(String(html || ""));
  const tabs = [];
  for (const caption of root.querySelectorAll(".docs-sheet-tab-caption")) {
    const title = caption.text;
    if (!title.trim()) continue;
    const ids = new Set();
    for (let node = caption; node && node !== root; node = node.parentNode) {
      if (node !== caption && node.querySelectorAll(".docs-sheet-tab-caption").length !== 1) break;
      for (const attr of ["data-sheet-id", "data-sheet-gid", "data-gid"]) {
        const value = node.getAttribute(attr);
        if (/^\d+$/.test(value)) ids.add(value);
      }
    }
    const externalTabId = ids.size === 1 ? [...ids][0] : "";
    const existing = tabs.find((tab) => tab.title === title);
    if (existing && existing.externalTabId !== externalTabId) existing.externalTabId = "";
    if (!existing) tabs.push({ title, externalTabId });
  }
  const gids = tabs.map((tab) => tab.externalTabId);
  for (const tab of tabs) {
    if (gids.indexOf(tab.externalTabId) !== gids.lastIndexOf(tab.externalTabId)) tab.externalTabId = "";
  }
  return tabs;
}

export function extractPublicSheetTitles(html) {
  return extractPublicSheetTabs(html).map((tab) => tab.title);
}

export function extractLinkedSpreadsheetIds(values = []) {
  const ids = new Set();
  for (const row of values || []) {
    for (const cell of row || []) {
      for (const match of String(cell || "").matchAll(/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})/gi)) {
        if (match?.[1]) ids.add(match[1]);
        if (ids.size >= MAX_LINKED_WORKBOOKS) return Array.from(ids);
      }
    }
  }
  return Array.from(ids);
}

function extractWorkbookLinkedSpreadsheetIds(workbook, includedTitles) {
  const ids = new Set();
  for (const worksheet of workbook.worksheets || []) {
    if (!includedTitles.has(worksheet.name)) continue;
    worksheet.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const value = cell.value;
        const candidates = [
          typeof value === "string" ? value : "",
          value?.hyperlink,
          value?.formula,
          value?.sharedFormula,
          value?.text
        ];
        for (const linkedId of extractLinkedSpreadsheetIds([candidates])) ids.add(linkedId);
      });
    });
  }
  return Array.from(ids).slice(0, MAX_LINKED_WORKBOOKS);
}

export async function parsePublicCsvValues(csv) {
  const workbook = new ExcelJS.Workbook();
  const worksheet = await workbook.csv.read(Readable.from([String(csv || "")]), { map: (value) => value });
  return worksheetToValues(worksheet);
}

export async function downloadPublicSpreadsheetBuffer({ spreadsheetId, request = fetchWithTimeout, maxBytes = 220 * 1024 * 1024 }) {
  const url = `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/export?format=xlsx`;
  const response = await request(url, {
    redirect: "follow",
    credentials: "omit", cache: "no-store",
    timeoutMs: 45_000,
    headers: { Accept: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }
  });
  const contentType = response.headers.get("content-type") || "";
  if (response.status !== 200 || response.headers.get("content-range") || contentType.includes("text/html")) {
    const detail = response.ok ? "Google returned a sign-in or error page." : `HTTP ${response.status}`;
    const error = new Error(
      `${detail} Check workbook access or configure read-only Sheets access.`
    );
    error.status = response.status || 503;
    throw error;
  }
  try {
    return await boundedBody(response, maxBytes);
  } catch (error) {
    if (error.status !== 413) throw error;
    throw Object.assign(new Error(`The exported workbook exceeds the ${maxBytes / 1024 / 1024} MB limit.`), { status: 413 });
  }
}

export function worksheetToValues(worksheet) {
  const values = Array.from({ length: worksheet.rowCount || 0 }, () => []);
  const columnCount = Math.max(worksheet.actualColumnCount || 0, worksheet.columnCount || 0);
  worksheet.eachRow({ includeEmpty: false }, (row, rowNumber) => {
    const out = [];
    for (let col = 1; col <= columnCount; col += 1) {
      out.push(normalizeSheetCellValue(row.getCell(col).value));
    }
    while (out.length && out[out.length - 1] === "") out.pop();
    values[rowNumber - 1] = out;
  });
  return values;
}

export function normalizeSheetCellValue(value) {
  if (value === null || value === undefined) return "";
  if (value instanceof Date) return value;
  if (typeof value !== "object") return String(value).trim();
  if (Array.isArray(value.richText)) {
    return value.richText.map((item) => item.text || "").join("").trim();
  }
  if (Object.prototype.hasOwnProperty.call(value, "result")) {
    return normalizeSheetCellValue(value.result);
  }
  if (Object.prototype.hasOwnProperty.call(value, "hyperlink")) {
    return [normalizeSheetCellValue(value.text), normalizeSheetCellValue(value.hyperlink)]
      .filter(Boolean)
      .join(" ")
      .trim();
  }
  if (Object.prototype.hasOwnProperty.call(value, "text")) {
    return normalizeSheetCellValue(value.text);
  }
  return "";
}

function hasSheetsApiAuth(config) {
  return Boolean(
    config?.googleServiceAccountJson ||
      config?.googleServiceAccountFile ||
      config?.googleOauthAccessToken
  );
}

async function createSheetsAuth(config) {
  if (config.googleServiceAccountJson || config.googleServiceAccountFile) {
    const credentials = config.googleServiceAccountJson
      ? JSON.parse(config.googleServiceAccountJson)
      : JSON.parse(await fs.readFile(config.googleServiceAccountFile, "utf8"));
    return new google.auth.JWT({
      email: credentials.client_email,
      key: credentials.private_key,
      scopes: [SHEETS_READONLY_SCOPE]
    });
  }
  if (config.googleOauthAccessToken) {
    const oauth = new google.auth.OAuth2();
    oauth.setCredentials({ access_token: config.googleOauthAccessToken });
    return oauth;
  }
  const error = new Error("Google Sheets read-only auth is not configured.");
  error.status = 503;
  throw error;
}

function quoteSheetName(title) {
  return `'${String(title).replace(/'/g, "''")}'`;
}
