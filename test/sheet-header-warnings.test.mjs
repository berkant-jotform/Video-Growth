import assert from "node:assert/strict";
import test from "node:test";
import {
  detectTestType, findHeaderRow, inspectWorkbookSheets, parseSheetRecords, parseWorkbookRecords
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

test("public and XLSX title trackers use linked Videos, not publish dates or invented title options", () => {
  const three = ["A-B-C", "2026-10-10", "Second https://www.youtube.com/watch?v=Abc_DEf-123&t=5",
    "12", new Date(2026, 11, 12), "2026-12-14", "", "0%", "40%", "60%"];
  const running = ["A - B", "", "Running https://studio.youtube.com/video/zyxwvutsrqp/edit", "", "2026-12-12"];
  const values = [[], tracker, tracked, three, running];
  for (const [title, sourceKind] of [["AB Title Test - Test", ""], ["A/B Title Test - Test", ""], ["Current", "title"]]) {
    const sheets = [{ title, values, externalTabId: 123, identityVerified: true }];
    const header = findHeaderRow(values, sourceKind, title);
    assert.equal(header.issue, undefined);
    assert.equal(header.countOnlyTitleTracker, true);
    const [info] = inspectWorkbookSheets({ sourceKind, sheets });
    assert.equal(info.recognized, true);
    assert.equal(info.testType, "title");
    const rows = parseWorkbookRecords({ spreadsheetId: "root", sourceKind, sheets, today });
    assert.deepEqual(rows.map(row => row.rowNumber), [3, 4, 5]);
    assert.deepEqual(rows.map(row => row.configuredVariantCount), [2, 3, 2]);
    assert.deepEqual(rows.map(row => row.sourcePayload.configuredVariantCount), [2, 3, 2]);
    assert.deepEqual(rows.map(row => row.videoId), ["abcdefghijk", "Abc_DEf-123", "zyxwvutsrqp"]);
    for (const row of rows) {
      assert.equal(row.testType, "title");
      assert.deepEqual(row.options, {});
      assert.equal(row.result, "unknown");
      assert.equal(row.suggestedWinner, "");
      assert.equal(row.explicitWinnerVariant, "");
      assert.deepEqual(row.troubles, []);
    }
    assert.equal(rows[0].videoTitle, "Example video");
    assert.equal(rows[0].startDate, "2026-12-10");
    assert.equal(rows[0].finishDate, "");
    assert.equal(rows[0].watchTimeShare.B, 0.51);
    assert.equal(rows[0].highestShareVariant, "B");
    assert.equal(rows[1].finishDate, "2026-12-14");
    assert.deepEqual(rows[1].watchTimeShare, { A: 0, B: 0.4, C: 0.6 });
    assert.equal(rows[1].status, "result_logged");
    assert.equal(rows[2].status, "running");
    assert.equal(rows[2].effectiveFinishDate, "");
  }
});

test("changing a declared count persists even without variant text or shares", () => {
  const parse = count => parseSheetRecords({
    sheetName: "AB Title Test - Test", sourceKind: "title", today,
    values: [tracker, tracked.slice(0, 7).with(0, count)]
  })[0];
  const two = parse("A-B");
  const three = parse("A-B-C");
  assert.equal(three.sourcePayload.configuredVariantCount, 3);
  assert.notEqual(two.sourcePayloadHash, three.sourcePayloadHash);
  assert.equal(two.testRunId, three.testRunId);
  assert.deepEqual(three.options, {});
  assert.equal(three.status, "running");
});

test("count-only title rows need a valid count, designated video and actual start date", () => {
  const title = "AB Title Test - Test";
  const invalid = [
    tracked.with(0, "3"), tracked.with(0, ""), tracked.with(4, ""), tracked.with(4, "2026-02-30"),
    tracked.with(2, "Example video").with(3, video), tracked.with(2, "https://youtu.be/short1"),
    tracked.with(2, "https://youtu.be/abcdefghijkl"), tracked.with(2, video + " https://youtu.be/other_video"),
    tracked.with(2, "https://notyoutube.com/watch?v=abcdefghijk"),
    tracked.with(2, "https://www.youtube.com/watch?notv=abcdefghijk"),
    tracked.with(2, "https://www.youtube.com/watch?v=abcdefghijk&v=other_video")
  ];
  const values = [tracker, ...invalid];
  assert.equal(findHeaderRow(values, "title", title).issue.code, "unreadable_title_tracker");
  assert.deepEqual(parseSheetRecords({ values, sourceKind: "title", sheetName: title, today }), []);
  const good = tracked.slice(0, 7).with(5, "2026-12-14");
  const rows = parseSheetRecords({ values: [...values, good], sourceKind: "title", sheetName: title, today });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "needs_review");
  assert.equal(rows[0].startDate, "2026-12-10");
});

test("generic counts, conflicting context and incomplete headers stay untyped", () => {
  for (const [title, sourceKind, headers] of [
    ["Current", "", tracker], ["Current", "thumbnail", tracker], ["Thumbnail tests", "title", tracker],
    ["Current", "title", tracker.slice(0, -1)], ["Current", "title", tracker.with(1, "Other")],
    ["Current", "title", [...tracker, "Option A", "Option B"]]
  ]) {
    const values = [headers, tracked];
    const [info] = inspectWorkbookSheets({ sourceKind, sheets: [{ title, values }] });
    assert.equal(info.recognized, false);
    assert.equal(info.testType, "");
    assert.equal(info.likelyTestData, true);
    assert.equal(info.headerIssue.code, "untyped_variant_tracker");
    assert.deepEqual(parseSheetRecords({ values, sourceKind, sheetName: title, today }), []);
    assert.equal(detectTestType(headers, sourceKind, title), null);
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
  assert.equal("configuredVariantCount" in record.sourcePayload, false);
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

test("live comparison tabs stay out of native tests and inaccessible references retry on the next read", async () => {
  const linked = "linked_workbook_123456789";
  let privateLink = true;
  const read = () => readWorkbookGraph({ spreadsheetId: "root", sourceKind:"thumbnail",
    readWorkbook: async id => {
      if (id === linked && privateLink) throw new Error("Workbook metadata HTTP 401");
      if (id === linked) return [{title:"Live", values:[["Video URL","Thumbnail A","Thumbnail B"]],identityVerified:true}];
      return [{title:"Manual",values:[comparison,compared],identityVerified:true},
        {title:"Reference",values:[["https://docs.google.com/spreadsheets/d/"+linked+"/edit"]],identityVerified:true}];
    }});
  const first = await read();
  assert.equal(first[0].manualComparison,true);
  assert.equal(first.readWarnings.length,1);
  assert.match(first.readWarnings[0],/No cached rows available/);
  privateLink = false;
  const next = await read();
  assert.equal(next.readIncomplete,false);
  assert.equal(next[2].title,"Live");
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
