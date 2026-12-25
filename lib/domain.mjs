import crypto from "node:crypto";
import { canonicalChannelName } from "./channels.mjs";
import {
  analyzeShares,
  classifySheetResult,
  RESULT_SEMANTICS_VERSION
} from "./result-semantics.mjs";
import { testContentHash } from "./test-identity.mjs";
import { formatDateOnly } from "./date-only.mjs";

export const NO_CLEAR_WINNER_TEXT = "not enough impressions";
const NO_CLEAR_RESULT_RE =
  /(?:not enough|insufficient) (?:views|impressions|data|traffic)|no (?:clear )?winner|similar performance|performed (?:similarly|the same|well for all)|inconclusive|could(?:\s+not|n't) determine/i;
const VIDEO_ID_RE =
  /(?:youtu\.be\/|youtube\.com\/(?:watch\?[^\s"']*?v=|shorts\/|live\/|embed\/)|studio\.youtube\.com\/video\/)([A-Za-z0-9_-]{6,})/i;

export function extractVideoId(...values) {
  const joined = values.map((value) => String(value || "")).join(" ");
  const match = joined.match(VIDEO_ID_RE);
  return match ? match[1] : "";
}

export function extractSpreadsheetId(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  const match = text.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (match) return match[1];
  return text;
}

export function normalizeHeader(value) {
  return String(value || "")
    .replace(/\n/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[–—]/g, "-");
}

export function headerIndex(headers, names) {
  const normalized = headers.map(normalizeHeader);
  const wanted = names.map(normalizeHeader);
  const idx = normalized.findIndex((header) => wanted.includes(header));
  return idx >= 0 ? idx : null;
}

export function parseBool(value) {
  return ["true", "yes", "done", "complete", "completed", "closed", "1", "y"].includes(
    String(value || "").trim().toLowerCase()
  );
}

export function parseDate(value, referenceDate = "") {
  if (value instanceof Date && !Number.isNaN(value.valueOf())) {
    return { date: formatDateOnly(value), present: true };
  }

  const text = String(value || "").replace(/\u2009/g, " ").trim();
  if (!text || text === "-") return { date: "", present: false };

  const iso = text.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s.*)?$/);
  if (iso) return buildDate(iso[1], iso[2], iso[3], true);

  // Dots mean day first, as typed in Turkey: 15.06.2026.
  const dotted = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})$/);
  if (dotted) return buildDate(dotted[3], dotted[2], dotted[1], true);

  const slash = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (slash) {
    const first = Number(slash[1]);
    const second = Number(slash[2]);
    if (first > 12) return buildDate(slash[3], slash[2], slash[1], true);
    if (second > 12) return buildDate(slash[3], slash[1], slash[2], true);
    return buildDate(slash[3], slash[1], slash[2], true);
  }

  return parseCalendarText(text, referenceDate) || { date: "", present: true };
}

function parseCalendarText(text, referenceDate, finishAfter = "") {
  const monthNames = {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12
  };
  const named = text.match(/^([A-Za-z]+)\.?[ -]+(\d{1,2})(?:st|nd|rd|th)?(?:,?[ -]+(\d{4}))?$/i);
  const dayFirst = text.match(/^(\d{1,2})(?:st|nd|rd|th)?[ -]+([A-Za-z]+)\.?(?:,?[ -]+(\d{4}))?$/i);
  const numeric = text.match(/^(\d{1,2})[/-](\d{1,2})$/);
  let month = 0;
  let day = 0;
  if (named) {
    month = monthNames[named[1].toLowerCase()] || 0;
    day = Number(named[2]);
  } else if (dayFirst) {
    day = Number(dayFirst[1]);
    month = monthNames[dayFirst[2].toLowerCase()] || 0;
  } else if (numeric) {
    const reversed = Number(numeric[1]) > 12;
    month = Number(numeric[reversed ? 2 : 1]);
    day = Number(numeric[reversed ? 1 : 2]);
  } else {
    return null;
  }
  if (!month || month > 12 || !day || day > 31) return null;

  const explicitYear = named?.[3] || dayFirst?.[3];
  if (explicitYear) return buildDate(explicitYear, month, day, true);
  const reference = new Date(`${finishAfter || formatDateOnly(referenceDate || new Date())}T00:00:00Z`);
  if (Number.isNaN(reference.valueOf())) return null;
  let year = reference.getUTCFullYear();
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (finishAfter) {
    // Only infer a rollover near New Year, never turn a typo into a year-long test.
    if (month === 1 && reference.getUTCMonth() === 11) year += 1;
  } else if (candidate.getTime() - reference.getTime() > 31 * 86400000) {
    year -= 1;
  }
  return buildDate(year, month, day, true);
}

function buildDate(year, month, day, present) {
  const candidate = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  if (
    candidate.getUTCFullYear() === Number(year) &&
    candidate.getUTCMonth() === Number(month) - 1 &&
    candidate.getUTCDate() === Number(day)
  ) {
    return { date: candidate.toISOString().slice(0, 10), present };
  }
  return { date: "", present };
}

export function addDays(dateText, days) {
  if (!dateText) return "";
  const date = new Date(`${dateText}T00:00:00.000Z`);
  if (Number.isNaN(date.valueOf())) return "";
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

export function daysBetween(a, b) {
  if (!a || !b) return 0;
  const aDate = new Date(`${a}T00:00:00.000Z`);
  const bDate = new Date(`${b}T00:00:00.000Z`);
  if (Number.isNaN(aDate.valueOf()) || Number.isNaN(bDate.valueOf())) return 0;
  return Math.floor((bDate - aDate) / 86400000);
}

export function parseShare(value) {
  const text = String(value ?? "").trim();
  if (!text || /^(?:[-\u2013\u2014]+|n\/?a|%)\s*%?$/i.test(text)) return null;
  if (NO_CLEAR_RESULT_RE.test(text)) return "no_clear_winner";
  const candidate = text.replace(/%/g, "").replace(",", ".").trim();
  const number = Number(candidate);
  if (!Number.isFinite(number)) return text;
  if (text.includes("%") || number > 1) return number / 100;
  return number;
}

export function inferWinner(shares, options = {}, rawValues = []) {
  const shareAnalysis = analyzeShares({ shares, options });
  const sheetResult = classifySheetResult({ shares, rawValues });
  const hasNumericShares = Object.values(shares || {}).some(Number.isFinite);
  if (sheetResult.result !== "unknown") {
    const explicitWinner = sheetResult.explicitWinnerVariant || "";
    return {
      suggestedWinner: explicitWinner,
      detectedOutcome:
        sheetResult.result === "winner" && explicitWinner
          ? `winner_${explicitWinner.toLowerCase()}`
          : sheetResult.result === "inconclusive"
            ? "no_clear"
            : sheetResult.result,
      winnerReason:
        sheetResult.result === "winner"
          ? `Sheet explicitly reports option ${explicitWinner} as the winner.`
          : sheetResult.inconclusiveReason
            ? "Sheet explicitly reports " + sheetResult.inconclusiveReason.replace("_", " ") + "."
            : sheetResult.result === "performed_same" ? "Sheet reports similar performance."
            : "Sheet explicitly reports no winner.",
      resultEntered: true,
      ...sheetResult,
      ...shareAnalysis
    };
  }
  if (hasNumericShares) {
    const highestValue = shareAnalysis.highestShareVariant
      ? shares[shareAnalysis.highestShareVariant]
      : null;
    return {
      suggestedWinner: "",
      detectedOutcome: "finished_unknown",
      winnerReason: shareAnalysis.highestShareVariant
        ? `Highest watch-time share: ${(highestValue * 100).toFixed(1)}% (descriptive, not a YouTube result).`
        : "Watch-time shares are tied or incomplete; no YouTube result was inferred.",
      resultEntered: true,
      result: "unknown",
      resultEvidence: "unknown",
      resultSemanticsVersion: RESULT_SEMANTICS_VERSION,
      explicitWinnerVariant: "",
      inconclusiveReason: "",
      inconclusiveReasonEvidence: "",
      ...shareAnalysis
    };
  }
  return {
    suggestedWinner: "",
    detectedOutcome: "result_missing",
    winnerReason: "",
    resultEntered: false,
    result: "unknown",
    resultEvidence: "unknown",
    resultSemanticsVersion: RESULT_SEMANTICS_VERSION,
    explicitWinnerVariant: "",
    inconclusiveReason: "",
    inconclusiveReasonEvidence: "",
    ...shareAnalysis
  };
}

export function detectTestType(headers, sourceKind = "", sheetName = "") {
  return classifyHeader(headers, sourceKind, sheetName)?.testType ?? null;
}

// Check comparison and count-only layouts before source-specific Option A/B fallbacks.
function classifyHeader(headers, sourceKind, sheetName) {
  const labels = new Set(headers.map(normalizeHeader));
  if (labels.has("old test start date") && labels.has("old test finish date") &&
      (labels.has("test start date") || labels.has("new test start date")) &&
      labels.has("thumbnail a (old)") && labels.has("thumbnail b (new)")) {
    return { issue: {
      code: "old_new_thumbnail_comparison",
      message: "Old and new thumbnail periods share one row. Confirm which dates and variants belong to one A/B test."
    } };
  }
  if (labels.has("test") && labels.has("videos") && labels.has("test start date")) {
    const shares = shareColumns(headers);
    if (shares.A !== undefined && shares.B !== undefined) {
      const pairs = ["title", "thumbnail"].map((testType) => ({
        testType, options: optionColumns(headers, testType, true)
      })).filter(({ options }) => options.A !== undefined && options.B !== undefined);
      if (pairs.length === 1) return { testType: pairs[0].testType, trackerOptions: pairs[0].options };
      const name = normalizeHeader(sheetName);
      const titleContext = (sourceKind === "title" || /\b(?:ab|a\s*\/\s*b) title tests?\b/.test(name)) &&
        !/\bthumbnails?\b/.test(name);
      if (titleContext && labels.has("publish date") && labels.has("test finish date") &&
          shares.C !== undefined && Object.values(shares).every(index => /watch[ -]time share/.test(normalizeHeader(headers[index]))) &&
          !Object.keys(optionColumns(headers, "title")).length && !Object.keys(optionColumns(headers, "thumbnail")).length) {
        return { testType: "title", countOnlyTitleTracker: true, trackerOptions: {} };
      }
      return { issue: {
        code: "untyped_variant_tracker",
        message: "Variant counts and watch-time shares do not identify a single test type. Specify either Title A/B or Thumbnail A/B columns."
      } };
    }
  }
  const testType = testTypeFromOptions(headers, sourceKind);
  return testType ? { testType } : null;
}

function testTypeFromOptions(headers, sourceKind) {
  const hasThumbnailPair = hasHeader(headers, thumbnailOptionHeaderNames("A")) && hasHeader(headers, thumbnailOptionHeaderNames("B"));
  const hasTitlePair = hasHeader(headers, titleOptionHeaderNames("A")) && hasHeader(headers, titleOptionHeaderNames("B"));
  if (sourceKind === "title" && hasTitlePair) {
    return "title";
  }
  if (sourceKind === "thumbnail" && hasThumbnailPair) {
    return "thumbnail";
  }
  if (hasHeader(headers, ["thumbnail a", "a thumbnail"]) && hasHeader(headers, ["thumbnail b", "b thumbnail"])) {
    return "thumbnail";
  }
  if (hasHeader(headers, ["title a", "a title"]) && hasHeader(headers, ["title b", "b title"])) {
    return "title";
  }
  if (
    sourceKind === "thumbnail" &&
    hasHeader(headers, ["Video URL", "Video Link", "YouTube URL", "Studio URL"]) &&
    hasHeader(headers, ["Thumbnail", "Thumb", "Image", "Image A", "Option A"])
  ) {
    return "thumbnail";
  }
  return null;
}

export function parseWorkbookRecords({ spreadsheetId, sourceKind, sheets, today }) {
  return sheets.filter((sheet) => !sheet.skippedByPolicy && !sheet.readError &&
    (!sheet.readStatus || sheet.readStatus === "fresh") && sheet.identityVerified !== false
  ).flatMap((sheet) =>
    parseSheetRecords({
      spreadsheetId: sheet.spreadsheetId || spreadsheetId,
      externalTabId: String(sheet.externalTabId ?? ""),
      sourceKind,
      sheetName: sheet.title || sheet.name || "",
      values: sheet.values || [],
      today
    })
  );
}

export function inspectWorkbookSheets({ sourceKind, sheets }) {
  return (sheets || []).map((sheet) => {
    const values = sheet.values || [];
    const headerRow = findHeaderRow(values, sourceKind, sheet.title || sheet.name);
    const headerIssue = headerRow?.issue;
    const hasContent = values.some((row) =>
      (row || []).some((cell) => String(cell || "").trim() && !String(cell || "").trim().startsWith("="))
    );
    return {
      title: sheet.title || sheet.name || "",
      providerTitle: sheet.providerTitle ?? sheet.title ?? sheet.name ?? "",
      identityVerified: sheet.identityVerified === true,
      spreadsheetId: sheet.spreadsheetId || "",
      externalTabId: String(sheet.externalTabId ?? ""),
      linkedFrom: sheet.linkedFrom || "",
      readStatus: sheet.readStatus || (sheet.readError ? "failed" : sheet.skippedByPolicy ? "skipped" : "fresh"),
      readError: sheet.readError || "",
      skippedByPolicy: Boolean(sheet.skippedByPolicy),
      rowCount: values.length,
      hasContent,
      recognized: Boolean(headerRow?.testType),
      ...(headerIssue ? { headerIssue } : {}),
      likelyTestData: hasContent && !headerRow ? looksLikeTestData(values, sourceKind) : Boolean(headerRow),
      testType: headerRow?.testType || "",
      headerRow: headerRow ? headerRow.rowIndex + 1 : 0
    };
  });
}

function looksLikeTestData(values, sourceKind) {
  const rows = firstNonEmptyRows(values, 200);
  const cells = rows.flatMap((row) => (row || []).slice(0, 30).map((cell) => String(cell || "").trim()));
  const text = cells.filter(Boolean).join(" ").toLowerCase();
  if (!text) return false;
  const hasYoutubeVideo = /(?:youtube\.com\/(?:watch|shorts)|youtu\.be\/|studio\.youtube\.com\/video\/)/i.test(text);
  const hasLifecycle = /\b(?:start date|finish date|end date|published date|watch time|winner|done|completed)\b/i.test(text);
  const hasTitleOptions = /\btitle\s*a\b/i.test(text) && /\btitle\s*b\b/i.test(text);
  const hasThumbnailOptions = /\bthumbnail\s*a\b/i.test(text) && /\bthumbnail\s*b\b/i.test(text);
  const hasGenericOptions = /\boption\s*a\b/i.test(text) && /\boption\s*b\b/i.test(text);
  if (/\bold test\b/.test(text) && /\bnew test\b/.test(text)) return true;
  if (sourceKind === "title" && hasTitleOptions) return true;
  if (sourceKind === "thumbnail" && hasThumbnailOptions) return true;
  return hasYoutubeVideo && (hasLifecycle || hasGenericOptions || hasTitleOptions || hasThumbnailOptions);
}

// The linked performance tracker repeats "Thumbnail B": the first pair
// holds images, and the pair immediately after Test Start Date holds shares.
// Never resolve arbitrary duplicate headers by simply taking the first pair.
export function linkedThumbnailColumns(headers) {
  const labels = headers.map(normalizeHeader);
  const start = labels.indexOf("test start date");
  if (labels[0] !== "url" || labels[1] !== "thumbnail" || labels[2] !== "thumbnail b" ||
      labels[3] !== "title" || labels[4] !== "publish date" || start < 5 ||
      labels[start + 1] !== "thumbnail a" || labels[start + 2] !== "thumbnail b" ||
      labels.slice(start + 3).some(Boolean) ||
      labels.slice(5, start).some(label => /thumbnail|image|option|variant|\b(?:share|result)\b/.test(label))) return null;
  return { start, options: { A: 1, B: 2 }, shares: { A: start + 1, B: start + 2 } };
}

export function resultColumns(headers, testType, countOnlyTitleTracker) {
  return {
    finishIdx: headerIndex(headers, countOnlyTitleTracker ? ["Test Finish Date"] :
      ["Test Finish Date", "Test End Date", "End Date", "Finish Date"]),
    doneIdx: headerIndex(headers, ["Done", "Status", "Completed"]),
    shareIndices: (testType === "thumbnail" && linkedThumbnailColumns(headers)?.shares) || shareColumns(headers)
  };
}

export function parseSheetRecords({ spreadsheetId, externalTabId = "", sourceKind, sheetName, values, today }) {
  if (!values?.length) return [];
  const headerRow = findHeaderRow(values, sourceKind, sheetName, today);
  if (!headerRow?.testType) return [];
  const { headers, rowIndex: headerRowIndex, testType, trackerOptions, countOnlyTitleTracker } = headerRow;

  const trackerVideo = trackerOptions ? headerIndex(headers, ["Videos"]) : null;
  const startIdx = headerIndex(headers, ["Test Start Date"]) ??
    headerIndex(headers, ["Start Date"]) ??
    headerIndex(headers, ["Published Date/ Test Start Date", "Test Start / Published Date"]) ??
    headerIndex(headers, ["Published Date", "Publish Date"]);
  const { finishIdx, doneIdx, shareIndices } = resultColumns(headers, testType, countOnlyTitleTracker);
  const urlIdx = countOnlyTitleTracker ? trackerVideo : headerIndex(headers, ["Video URL", "Video Link", "YouTube URL"]) ??
    headerIndex(headers, ["Studio URL"]) ?? headerIndex(headers, ["URL"]) ?? trackerVideo;
  const titleIdx = countOnlyTitleTracker ? null : headerIndex(headers, [
    "Video Title",
    "Title",
    "Current Title",
    "Current Title (Title A)",
    "Current YouTube Title"
  ]);
  const linked = testType === "thumbnail" && linkedThumbnailColumns(headers);
  const optionIndices = trackerOptions ?? linked?.options ?? optionColumns(headers, testType);

  return values.slice(headerRowIndex + 1).flatMap((row, offset) => {
    // A repeated "Done" label would otherwise satisfy the lifecycle check
    // on a row whose Title A / Title B cells look like real options.
    if (doneIdx !== null && normalizeHeader(row[doneIdx]) === "done" &&
        (headers.every((label, index) => normalizeHeader(row[index]) === normalizeHeader(label)) ||
         (urlIdx !== null && [urlIdx, optionIndices.A, optionIndices.B].every(index =>
           index !== undefined && normalizeHeader(row[index]) === normalizeHeader(headers[index]))))) return [];
    const variantCount = countOnlyTitleTracker ? trackerVariantCount(row, headerRow, today) : linked ? 2 : 0;
    if (countOnlyTitleTracker ? !variantCount : !rowRepresentsTest(row, { startIdx, finishIdx, doneIdx, optionIndices, today })) {
      return [];
    }
    return [
      buildTestRun({
        spreadsheetId,
        externalTabId,
        sourceKind,
        sheetName,
        rowNumber: headerRowIndex + offset + 2,
        row,
        headers,
        testType,
        today,
        startIdx,
        finishIdx,
        doneIdx,
        urlIdx,
        titleIdx,
        trackerVideo,
        variantCount,
        optionIndices,
        shareIndices
      })
    ];
  });
}

function optionColumns(headers, testType, explicitOnly = false) {
  return Object.fromEntries(
    ["A", "B", "C"]
      .map((option) => [
        option,
        headerIndex(
          headers,
          testType === "thumbnail" ? thumbnailOptionHeaderNames(option, explicitOnly) : titleOptionHeaderNames(option, explicitOnly)
        )
      ])
      .filter(([, idx]) => idx !== null)
  );
}

function shareColumns(headers) {
  return Object.fromEntries(
    ["A", "B", "C"]
      .map((option) => [
        option,
        headerIndex(headers, [
          `${option} - Watch-Time Share`,
          `${option} - Watch Time Share`,
          `${option} Watch-Time Share`,
          `${option} Watch Time Share`,
          `Watch-Time Share ${option}`,
          `Watch Time Share ${option}`,
          `${option} Share`,
          `${option} Result`
        ])
      ])
      .filter(([, idx]) => idx !== null)
  );
}

function trackerVideoId(link) {
  let url;
  try {
    url = new URL(link);
  } catch {
    return "";
  }
  const [route, id] = url.pathname.slice(1).split("/");
  if (url.hostname === "youtu.be") return route;
  if (url.hostname === "studio.youtube.com") return route === "video" ? id : "";
  if (!["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname)) return "";
  if (route === "watch") {
    const ids = url.searchParams.getAll("v");
    return ids.length === 1 ? ids[0] : "";
  }
  return ["shorts", "live", "embed"].includes(route) ? id : "";
}

function trackerVariantCount(row, layout, today) {
  const count = normalizeHeader(row?.[layout.countIdx]).replace(/\s+/g, "");
  if (count !== "a-b" && count !== "a-b-c") return 0;
  if (!parseDate(row[layout.startIdx], today).date) return 0;
  const links = valueAt(row, layout.videoIdx).match(/https?:\/\/\S+/gi) || [];
  if (!links.length) return 0;
  const id = trackerVideoId(links[0]);
  if (!id || !/^[\w-]{11}$/.test(id) ||
      links.some(link => trackerVideoId(link) !== id || extractVideoId(link) !== id)) return 0;
  return count === "a-b-c" ? 3 : 2;
}

export function findHeaderRow(values, sourceKind = "", sheetName = "", today = "") {
  let nonEmptyRows = 0;
  for (let rowIndex = 0; rowIndex < values.length && nonEmptyRows < 200; rowIndex += 1) {
    const headers = values[rowIndex] || [];
    if (!headers.some((cell) => String(cell ?? "").trim())) continue;
    nonEmptyRows += 1;
    const layout = classifyHeader(headers, sourceKind, sheetName);
    if (layout?.countOnlyTitleTracker) {
      const tracker = { ...layout, rowIndex, headers, countIdx: headerIndex(headers, ["Test"]),
        startIdx: headerIndex(headers, ["Test Start Date"]), videoIdx: headerIndex(headers, ["Videos"]) };
      if (values.slice(rowIndex + 1).some(row => trackerVariantCount(row, tracker, today))) return tracker;
      return { rowIndex, headers, issue: {
        code: "unreadable_title_tracker",
        message: "No A-B or A-B-C row has both a valid Videos hyperlink and a test start date."
      } };
    }
    if (layout) return { rowIndex, headers, ...layout };
  }
  return null;
}

function hasHeader(headers, names) {
  return headerIndex(headers, names) !== null;
}

function thumbnailOptionHeaderNames(option, explicitOnly = false) {
  return [
    `Thumbnail ${option}`,
    `${option} Thumbnail`,
    `${option} - Thumbnail`,
    `Thumbnail ${option} URL`,
    `${option} Thumbnail URL`,
    `Image ${option}`,
    `${option} Image`,
    ...(explicitOnly ? [] : [`Option ${option}`, `Variant ${option}`, option])
  ];
}

function titleOptionHeaderNames(option, explicitOnly = false) {
  return [
    `Title ${option}`,
    `${option} Title`,
    `${option} - Title`,
    ...(explicitOnly ? [] : [`Option ${option}`, `Variant ${option}`])
  ];
}

function rowRepresentsTest(row, { startIdx, finishIdx, doneIdx, optionIndices, today }) {
  const videoId = extractVideoId(...row);
  if (videoId) return true;
  const optionCount = Object.values(optionIndices).filter((idx) => {
    const text = String(row[idx] || "").trim();
    return text && !text.startsWith("=");
  }).length;
  if (optionCount < 2) return false;
  const hasLifecycleSignal = Boolean(
    parseDate(valueAt(row, startIdx), today).date ||
    parseDate(valueAt(row, finishIdx), today).date ||
    parseBool(valueAt(row, doneIdx))
  );
  return hasLifecycleSignal;
}

function buildTestRun(args) {
  const {
    spreadsheetId,
    externalTabId,
    sourceKind,
    sheetName,
    rowNumber,
    row,
    headers,
    testType,
    today,
    startIdx,
    finishIdx,
    doneIdx,
    urlIdx,
    titleIdx,
    trackerVideo,
    variantCount,
    optionIndices,
    shareIndices
  } = args;
  const padded = Array.from({ length: Math.max(headers.length, row.length) }, (_, idx) => row[idx] ?? "");
  const idsIn = (text) => [...String(text).matchAll(new RegExp(VIDEO_ID_RE.source, "gi"))].map((match) => match[1]);
  const allIds = new Set(padded.flatMap(idsIn));
  const designated = urlIdx === null ? allIds : new Set(idsIn(padded[urlIdx]));
  const videoId = designated.size === 1 ? [...designated][0] : "";
  const videoTitle = valueAt(padded, titleIdx) ||
    valueAt(padded, trackerVideo).replace(/https?:\/\/\S+/gi, "").trim();
  const rawStart = padded[startIdx];
  const rawFinish = padded[finishIdx];
  const start = parseDate(rawStart, today);
  const finish = (start.date && typeof rawFinish === "string" &&
    parseCalendarText(rawFinish.trim(), today, start.date)) || parseDate(rawFinish, today);
  const reversed = Boolean(start.date && finish.date && finish.date < start.date);
  if (reversed) {
    finish.date = "";
    finish.reversed = true;
  }
  const startDate = start.date;
  const finishDate = finish.date;
  const effectiveFinishDate = finishDate;
  const done = parseBool(valueAt(padded, doneIdx));
  const options = Object.fromEntries(
    Object.entries(optionIndices)
      .map(([option, idx]) => [option, valueAt(padded, idx)])
      .filter(([, value]) => value)
  );
  const watchTimeShare = Object.fromEntries(
    Object.entries(shareIndices).map(([option, idx]) => [option, parseShare(valueAt(padded, idx))])
  );
  const winner = inferWinner(watchTimeShare, options,
    Object.values(shareIndices).map(index => valueAt(padded, index)));
  // Count-only trackers and image columns declare variants without text options.
  if (variantCount) {
    const shares = Object.values(watchTimeShare).filter(Number.isFinite);
    const complete = shares.length === variantCount && Number.isFinite(watchTimeShare.A) && Number.isFinite(watchTimeShare.B);
    winner.configuredVariantCount = variantCount;
    winner.shareSum = complete ? shares.reduce((sum, share) => sum + share, 0) : null;
    winner.shareSumValid = complete && Math.abs(winner.shareSum - 1) <= 0.01;
    winner.quality = !complete ? "incomplete" : winner.shareSumValid ? "valid" : "invalid_sum";
  }
  const troubles = detectTroubles({
    videoId,
    start,
    finish,
    testType,
    options,
    variantCount,
    done
  });
  if (allIds.size > 1 || (!videoId && allIds.size)) {
    troubles.push({
      severity: videoId ? "warning" : "error",
      code: "conflicting_video_ids",
      message: "A video link outside the designated URL conflicts with the row identity.",
      suggestedFix: "Verify the video URL and remove unrelated links."
    });
  }
  if (reversed) {
    troubles.push({ severity: "error", code: "finish_before_start", message: "Finish date precedes the start date." });
  }
  const status = classifyStatus({
    done,
    troubles,
    startDate,
    effectiveFinishDate,
    today,
    resultEntered: winner.resultEntered,
    detectedOutcome: winner.detectedOutcome
  });
  const optionFingerprint = hashStable(options);
  const trackerMetadata = variantCount ? { configuredVariantCount: variantCount } : {};
  const sourcePayload = {
    ...trackerMetadata,
    spreadsheetId,
    externalTabId,
    sourceKind,
    sheetName,
    rowNumber,
    datePrecision: {
      start: datePrecision(rawStart, start),
      finish: datePrecision(rawFinish, finish)
    },
    headers,
    row: padded
  };
  const relevantSourceState = {
    ...trackerMetadata,
    videoId,
    videoTitle,
    videoUrl: valueAt(padded, urlIdx),
    startDate,
    finishDate,
    done,
    options,
    watchTimeShare
  };
  const rowFingerprint = hashStable(relevantSourceState);
  const contentHash = testContentHash({
    videoId,
    testType,
    startDate,
    options
  });
  const testRunId = makeTestRunId({
    spreadsheetId,
    externalTabId,
    sheetName,
    rowNumber,
    testType,
    videoId,
    startDate,
    finishDate,
    optionFingerprint
  });
  return {
    testRunId,
    videoId,
    spreadsheetId,
    externalTabId,
    sourceKind,
    sheetName,
    rowNumber,
    testType,
    channel: canonicalChannelName(sheetName) || sheetName,
    videoTitle,
    videoUrl: videoId ? cleanVideoUrl(valueAt(padded, urlIdx), videoId) : "",
    studioUrl: videoId ? `https://studio.youtube.com/video/${videoId}/edit` : "",
    startDate,
    finishDate,
    effectiveFinishDate,
    overdueDays:
      effectiveFinishDate && effectiveFinishDate < today && ["needs_review"].includes(status)
        ? daysBetween(effectiveFinishDate, today)
        : 0,
    options,
    watchTimeShare,
    suggestedWinner:
      winner.suggestedWinner || (winner.detectedOutcome === "no_clear" ? "No clear winner" : ""),
    detectedOutcome: winner.detectedOutcome,
    winnerReason: winner.winnerReason,
    result: winner.result,
    resultEvidence: winner.resultEvidence,
    resultSemanticsVersion: winner.resultSemanticsVersion,
    explicitWinnerVariant: winner.explicitWinnerVariant,
    highestShareVariant: winner.highestShareVariant,
    configuredVariantCount: winner.configuredVariantCount,
    populatedShareCount: winner.populatedShareCount,
    shareSum: winner.shareSum,
    shareSumValid: winner.shareSumValid,
    shareQuality: winner.quality,
    operationalDecision: "",
    youtubeAppliedVariant: "",
    inconclusiveReason: winner.inconclusiveReason,
    inconclusiveReasonEvidence: winner.inconclusiveReasonEvidence,
    contentHash,
    status,
    troubles,
    optionFingerprint,
    rowFingerprint,
    sourcePayloadHash: hashStable(relevantSourceState),
    sourcePayload,
    currentYoutubeTitle: "",
    currentYoutubeThumbnailUrl: "",
    youtubeChannelId: "",
    youtubeChannelTitle: "",
    youtubeChannelThumbnailUrl: "",
    thumbnailPreviews: {}
  };
}

function datePrecision(value, parsed) {
  if (!parsed.date) return parsed.present ? "invalid" : "missing";
  return value instanceof Date || /\d{4}/.test(String(value)) ? "explicit" : "inferred_year";
}

function detectTroubles({ videoId, start, finish, testType, options, variantCount, done }) {
  const troubles = [];
  if (!videoId && !done) {
    troubles.push({
      severity: "error",
      code: "missing_video_id",
      message: "Could not find a YouTube video ID in the row.",
      suggestedFix: "Paste a youtu.be, youtube.com/watch, or Studio edit URL into the row."
    });
  }
  if (!start.date && !done) {
    troubles.push({
      severity: "error",
      code: start.present ? "unparseable_start_date" : "missing_start_date",
      message: "The row has no usable test start date.",
      suggestedFix: "Fill in the test start date."
    });
  }
  if (finish.present && !finish.date && !done && !finish.reversed) {
    troubles.push({
      severity: "warning",
      code: "unparseable_finish_date",
      message: "The test finish date is present but could not be parsed.",
      suggestedFix: "Use a standard date such as 2026-06-22."
    });
  }
  if (testType === "title" && !variantCount && Object.keys(options).length < 2 && !done) {
    troubles.push({
      severity: "error",
      code: "missing_options",
      message: "The row needs at least two A/B options.",
      suggestedFix: "Fill at least option A and B."
    });
  }
  return troubles;
}

export function classifyStatus({ done, troubles, startDate, effectiveFinishDate, today, resultEntered, detectedOutcome }) {
  if (done) return "sheet_marked_done";
  if (resultEntered) return "result_logged";
  if (troubles.some((trouble) => trouble.severity === "error")) return "missing_data";
  if (effectiveFinishDate && effectiveFinishDate <= today) return "needs_review";
  if (startDate && today && startDate > today) return "scheduled";
  return "running";
}

function valueAt(row, idx) {
  if (idx === null || idx === undefined || idx >= row.length) return "";
  return String(row[idx] ?? "").trim();
}

function firstNonEmptyRows(values, limit) {
  const rows = [];
  for (const row of values || []) {
    if (!(row || []).some((cell) => String(cell ?? "").trim())) continue;
    rows.push(row);
    if (rows.length >= limit) break;
  }
  return rows;
}

export function extractStudioUrl(...values) {
  const joined = values.map((value) => String(value || "")).join(" ");
  const match = joined.match(/https:\/\/studio\.youtube\.com\/video\/[A-Za-z0-9_-]{6,}\/edit[^\s"]*/);
  return match ? match[0] : "";
}

export function cleanVideoUrl(rawValue, videoId) {
  const text = String(rawValue || "");
  const match = text.match(
    /https?:\/\/(?:www\.)?(?:youtube\.com\/(?:watch\?[^\s"']*v=|shorts\/|live\/|embed\/)|youtu\.be\/)[A-Za-z0-9_-]{6,}[^\s"']*/i
  );
  if (match) return match[0];
  if (videoId) return `https://www.youtube.com/watch?v=${videoId}`;
  return text.trim();
}

export function makeTestRunId({ spreadsheetId, externalTabId, sheetName, rowNumber, testType, videoId, startDate, optionFingerprint }) {
  const gid = String(externalTabId ?? "");
  return sha1([
    gid ? "v3-gid" : "v2",
    spreadsheetId,
    gid || sheetName,
    rowNumber,
    testType,
    videoId,
    startDate,
    optionFingerprint
  ].join("|")).slice(0, 20);
}

export function hashStable(value) {
  return sha1(JSON.stringify(sortDeep(value)));
}

function sha1(value) {
  return crypto.createHash("sha1").update(String(value), "utf8").digest("hex");
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, sortDeep(item)])
    );
  }
  return value;
}
