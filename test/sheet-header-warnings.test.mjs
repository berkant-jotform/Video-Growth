import assert from "node:assert/strict";
import test from "node:test";
import {
  detectTestType, inspectWorkbookSheets, parseSheetRecords, parseWorkbookRecords
} from "../lib/domain.mjs";
import { normalizeSheetCellValue, readWorkbookGraph } from "../lib/sheets.js";
import { verifiedSourceScopes } from "../lib/source-tabs.mjs";

const tracker = [
  "Test", "Publish Date", "Videos", "Views", "Test Start Date", "Test Finish Date",
  "Test Duration", "A - Watch-Time Share", "B - Watch-Time Share", "C - Watch-Time Share"
];
const comparison = [
  "Old Test Start Date", "Old Test Finish Date", "Thumbnail A (Old)", "Thumbnail B (New)",
  "Title / URL", "Organic Views", "Impression", "Impression CTR", "Watch Time",
  "Average View Duration\n", "Notes", "Test Start Date", "Notes"
];
const video = normalizeSheetCellValue({ text: "Example video", hyperlink: "https://youtu.be/abcdefghijk" });
const tracked = ["A-B", "2026-11-26", video, "119", "2026-12-10", "", "", "49%", "51%"];
const compared = ["June 30", "July 14", "", "", "Example video", "", "", "", "", "", "", "July 20", "CTR increased"];
const today = "2026-12-15";

test("variant counts and shares are not typed options, with or without XLSX links", () => {
  for (const [title, label] of [["AB Title Test - Test", video], ["A/B Title Test - Test", "Example video"]]) {
    const values = [tracker, tracked.with(2, label), ["A-B-C", "", label, "", "2026-12-10"]];
    for (const sourceKind of ["title", "thumbnail"]) {
      const [info] = inspectWorkbookSheets({ sourceKind, sheets: [{ title, values }] });
      assert.equal(info.recognized, false);
      assert.equal(info.testType, "");
      assert.equal(info.likelyTestData, true);
      assert.equal(info.headerIssue.code, "untyped_variant_tracker");
      assert.deepEqual(parseSheetRecords({ values, sourceKind, sheetName: title, today }), []);
      assert.equal(detectTestType([...tracker, "Option A", "Option B"], sourceKind), null);
    }
  }
});

test("an old/new comparison with a second start date never produces a guessed run", () => {
  const headers = comparison.with(2, "  Thumbnail A\n(OLD) ");
  const values = [[], ["Notes"], headers, compared, compared.with(4, video)];
  const [info] = inspectWorkbookSheets({ sourceKind: "thumbnail", sheets: [{ title: "Renamed", values }] });
  assert.equal(info.headerRow, 3);
  assert.equal(info.headerIssue.code, "old_new_thumbnail_comparison");
  assert.equal(info.likelyTestData, true);
  assert.equal(info.recognized, false);
  assert.equal(info.testType, "");
  assert.deepEqual(parseSheetRecords({ values, sourceKind: "thumbnail", today }), []);
});

test("explicit variants restore parsing and use test start and designated video", () => {
  const values = [
    [...tracker, "Title A", "Title B", "Notes"],
    [...tracked, "", "Original", "Alternate", "https://youtu.be/other_video"]
  ];
  const [record] = parseSheetRecords({ values, sourceKind: "title", sheetName: "Tests", today });
  assert.equal(record.testType, "title");
  assert.equal(record.videoId, "abcdefghijk");
  assert.equal(record.videoTitle, "Example video");
  assert.equal(record.videoUrl, "https://youtu.be/abcdefghijk");
  assert.ok(record.troubles.some(({ code }) => code === "conflicting_video_ids"));
  assert.equal(record.startDate, "2026-12-10");
  assert.deepEqual(record.options, { A: "Original", B: "Alternate" });
  assert.equal(record.watchTimeShare.B, 0.51);
  assert.equal(detectTestType([...tracker, "A Thumbnail", "B Thumbnail"], "title"), "thumbnail");
  assert.equal(detectTestType([...values[0], "Thumbnail A", "Thumbnail B"], "title"), null);
});

test("ambiguous headers and a linked 401 stay visible without dropping good siblings or authorizing reconciliation", async () => {
  const id = "linked_workbook_123456789";
  const from = "February 15 - 28 - Videos for Thumbnail Test";
  const graph = await readWorkbookGraph({
    spreadsheetId: "root",
    readWorkbook: async (spreadsheetId) => {
      if (spreadsheetId === id) throw new Error("Workbook metadata HTTP 401");
      return [
        { title: "Manuel Podo A/B ", values: [comparison, compared] },
        { title: "Current", values: [["Video URL", "Thumbnail A", "Thumbnail B"], [video, "a", "b"]] },
        { title: from, values: [[`URL: https://docs.google.com/spreadsheets/d/${id}/edit`]] }
      ].map((tab) => ({ ...tab, identityVerified: true }));
    }
  });
  assert.equal(graph.readIncomplete, true);
  assert.deepEqual(graph.workbookReports.map((book) => book.status), ["partial", "failed"]);
  assert.deepEqual(graph.workbookReports[0].tabs.map((tab) => tab.status), ["partial", "fresh", "fresh"]);
  assert.equal(graph.missingLinkedWorkbooks[0].linkedFrom, from);
  assert.equal(graph.readWarnings.length, 2);
  assert.match(graph.readWarnings[0], /Manuel Podo.*old and new.*cached rows preserved/i);
  assert.match(graph.readWarnings[1], /February 15.*cached rows.*401/i);
  const [info] = inspectWorkbookSheets({ sourceKind: "thumbnail", sheets: graph });
  assert.equal(info.providerTitle, "Manuel Podo A/B ");
  assert.equal(info.readError, info.headerIssue.message);
  assert.equal(info.readStatus, "partial");
  assert.equal(info.likelyTestData, true);
  const records = parseWorkbookRecords({ sheets: graph, sourceKind: "thumbnail", today });
  assert.deepEqual(records.map((row) => row.sheetName), ["Current"]);
  assert.deepEqual(verifiedSourceScopes({
    reports: graph.workbookReports.map((book) => ({ spreadsheet_id: book.spreadsheetId, read_status: book.status })),
    currentTabs: [{ spreadsheet_id: "root", identity_verified: true, read_status: "fresh", recognized: true, mode: "active", test_rows: 1 }],
    previous: [], scanId: "scan"
  }), []);
});

test("header diagnostics do not override policy, read failures or auxiliary sheets", async () => {
  const graph = await readWorkbookGraph({
    spreadsheetId: "root",
    readWorkbook: async () => [
      { title: "Skipped", values: [comparison], skippedByPolicy: true },
      { title: "Failed", values: [tracker], readError: "HTTP 403" },
      { title: "Notes", values: [["Videos", "Views", "Publish date"]] }
    ]
  });
  assert.deepEqual(graph.map((tab) => tab.readStatus), ["skipped", "failed", "fresh"]);
  assert.equal(graph.readWarnings.length, 1);
  assert.match(graph.readWarnings[0], /HTTP 403/);
});
