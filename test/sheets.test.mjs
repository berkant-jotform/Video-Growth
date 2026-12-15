import assert from "node:assert/strict";
import test from "node:test";
import { ScanCancelledError } from "../lib/scan-cancellation.mjs";
import {
  extractLinkedSpreadsheetIds,
  extractPublicSheetTabs,
  extractPublicSheetTitles,
  normalizeSheetCellValue,
  parsePublicCsvValues,
  readSpreadsheetValuesFromPublicCsvTabs,
  verifyApiRanges,
  readWorkbookGraph
} from "../lib/sheets.js";

test("extracts and decodes public Google Sheet tab captions", () => {
  const html = [
    '<div class="goog-inline-block docs-sheet-tab-caption">Jotform - A/B</div>',
    '<div class="goog-inline-block docs-sheet-tab-caption">Apps &amp; Sign</div>',
    '<div class="goog-inline-block docs-sheet-tab-caption">Apps &amp; Sign</div>'
  ].join("");
  assert.deepEqual(extractPublicSheetTitles(html), ["Jotform - A/B", "Apps & Sign"]);
});

test("extracts more than forty public sheet tabs without truncation", () => {
  const html = Array.from({ length: 45 }, (_, index) =>
    `<div class="goog-inline-block docs-sheet-tab-caption">Tab ${index + 1}</div>`
  ).join("");
  const titles = extractPublicSheetTitles(html);
  assert.equal(titles.length, 45);
  assert.equal(titles[44], "Tab 45");
});

test("extracts stable public tab IDs when Google exposes gids", () => {
  const html = [
    '<div data-sheet-id="101"><div class="goog-inline-block docs-sheet-tab-caption">Current</div></div>',
    '<div data-sheet-id="202"><div class="goog-inline-block docs-sheet-tab-caption">Archive</div></div>'
  ].join("");
  assert.deepEqual(extractPublicSheetTabs(html), [
    { title: "Current", externalTabId: "101" },
    { title: "Archive", externalTabId: "202" }
  ]);
});

test("public captions keep exact whitespace and do not borrow a sibling gid", () => {
  const caption = (title) => `<div class="docs-sheet-tab-caption">${title}</div>`;
  const html = `<div data-sheet-id="0">${caption("A  B ")}</div><div>${caption(" New ")}</div>`;
  assert.deepEqual(extractPublicSheetTabs(html), [
    { title: "A  B ", externalTabId: "0" }, { title: " New ", externalTabId: "" }
  ]);
  const duplicate = ["A", "B"].map((name) => `<div data-gid="7">${caption(name)}</div>`).join("");
  assert.deepEqual(extractPublicSheetTabs(duplicate).map((tab) => tab.externalTabId), ["", ""]);
});

test("exact CSV requests preserve provider names and quarantine first-tab replay", async () => {
  const titles = ["2 - Jotform -  A/B ", "Manuel Podo A/B ", "Copy "];
  const requested = [];
  const request = async (url) => {
    const name = new URL(url).searchParams.get("sheet");
    if (!name) return new Response(titles.map((title) => `<div class="docs-sheet-tab-caption">${title}</div>`).join(""));
    requested.push(name);
    return new Response(name === titles[1] ? "Old,New\n14 Dec,3 Jan" : "Title A,Title B\nOne,Two",
      { headers: { "Content-Type": "text/csv; charset=UTF-8" } });
  };
  const graph = await readWorkbookGraph({
    spreadsheetId: "W", readWorkbook: (spreadsheetId) => readSpreadsheetValuesFromPublicCsvTabs({ spreadsheetId, request })
  });
  assert.deepEqual(requested, titles);
  assert.equal(graph[1].title, "Manuel Podo A/B");
  assert.equal(graph[1].providerTitle, titles[1]);
  assert.equal(graph[1].values[1][0], "14 Dec");
  assert.equal(graph[2].readStatus, "failed");
  assert.match(graph[2].readError, /replay/);
  assert.deepEqual(graph[2].values, []);
  assert.equal(graph.readIncomplete, true);
  assert.equal(graph.workbookReports[0].status, "partial");
});

test("API ranges match exact names, not offsets; missing and duplicate ranges fail closed", () => {
  const names = ["First", "A's ", "Third"];
  const range = { range: "First!A1:B2", values: [["wrong"]] };
  const result = verifyApiRanges(names.map((title) => ({ title })), names,
    [{ range: "'A''s '!A1:B1", values: [["correct"]] }, range, range], "W");
  assert.deepEqual(result.map((tab) => tab.readStatus), ["failed", "fresh", "failed"]);
  assert.deepEqual(result[1].values, [["correct"]]);
});

test("workbook-level partial health survives even without a failed tab", async () => {
  const workbook = [{ title: "Main", values: [] }];
  workbook.readIncomplete = true;
  const graph = await readWorkbookGraph({ spreadsheetId: "W", readWorkbook: async () => workbook });
  assert.equal(graph.readIncomplete, true);
  assert.equal(graph.workbookReports[0].status, "partial");
});

test("cancellation stops public tab batches and is not converted into a linked-workbook warning", async () => {
  const labels = Array.from({ length: 8 }, (_, i) => `<div class="docs-sheet-tab-caption">T${i}</div>`);
  let reads = 0;
  await assert.rejects(readSpreadsheetValuesFromPublicCsvTabs({
    spreadsheetId: "W",
    request: async (url) => url.includes("/edit?")
      ? new Response(labels.join("")) : new Response("A,B\n" + ++reads + ",test"),
    checkpoint: () => { if (reads) throw new ScanCancelledError(); }
  }), { code: "SCAN_CANCELLED" });
  assert.equal(reads, 6);
  await assert.rejects(readWorkbookGraph({
    spreadsheetId: "W",
    readWorkbook: async (id) => {
      if (id !== "W") throw new ScanCancelledError();
      return Object.assign([{ title: "root", values: [] }], { linkedSpreadsheetIds: ["linked"] });
    }
  }), { code: "SCAN_CANCELLED" });
});

test("HTTP 206, even with a valid CSV body, never becomes a fresh sheet", async () => {
  const [tab] = await readSpreadsheetValuesFromPublicCsvTabs({
    spreadsheetId: "W",
    request: async (url) => url.includes("/edit?")
      ? new Response('<div class="docs-sheet-tab-caption">A</div>')
      : new Response("Title A,Title B\nX,Y", { status: 206, headers: { "content-type": "text/csv" } })
  });
  assert.equal(tab.readStatus, "failed");
  assert.deepEqual(tab.values, []);
});

test("lost stable IDs quarantine only the affected workbook and never follow links from failed tabs", async () => {
  const knownTabs = [{ spreadsheet_id: "W", external_tab_id: "0", current_title: "Main " }];
  const visited = [];
  const graph = await readWorkbookGraph({
    knownTabs, spreadsheetId: "W",
    readWorkbook: async (id) => {
      visited.push(id);
      return [
        { title: "Main", values: [["https://docs.google.com/spreadsheets/d/blocked_1234567890123456"]] },
        { title: "Renamed", externalTabId: 0, values: [["ok"]], identityVerified: true }
      ];
    }
  });
  assert.deepEqual(visited, ["W"]);
  assert.equal(graph[0].readStatus, "failed");
  assert.deepEqual(graph[0].values, []);
  assert.equal(graph[1].externalTabId, "0");
  assert.equal(graph[1].readStatus, "fresh");
  assert.equal(graph.workbookReports[0].status, "partial");
  const other = await readWorkbookGraph({ knownTabs, spreadsheetId: "B",
    readWorkbook: async () => [{ title: "Main", values: [] }] });
  assert.equal(other.readIncomplete, false);
});

test("invalid workbook identity and explicit partial tabs cannot feed a new graph", async () => {
  const graph = await readWorkbookGraph({ spreadsheetId: "W", readWorkbook: async () => [
    { spreadsheetId: "other", title: "one", values: [["x"]] },
    { title: "two", readStatus: "partial", values: [["x"]] },
    { title: "three", identityVerified: false, values: [["x"]] }
  ] });
  assert.equal(graph.workbookReports[0].status, "failed");
  assert.equal(graph.tabReadFailures.length, 3);
  assert.ok(graph.every((sheet) => sheet.values.length === 0));
});

test("duplicate references at the discovery cap are not mistaken for a truncated graph", async () => {
  const graph = await readWorkbookGraph({ spreadsheetId: "root", maxWorkbooks: 2,
    readWorkbook: async (id) => Object.assign([{ title: "A", values: [] }],
      { linkedSpreadsheetIds: id === "root" ? ["child", "child"] : ["root"] })
  });
  assert.equal(graph.readIncomplete, false);
  assert.equal(graph.workbookReports.length, 2);
});

test("same-title replacement is partial; renaming the same gid is not", async () => {
  const knownTabs = [{ spreadsheet_id: "W", external_tab_id: "17", current_title: "Main", previously_active: true }];
  const read = (title, externalTabId) => readWorkbookGraph({
    knownTabs, spreadsheetId: "W", readWorkbook: async () => [{ title, externalTabId, values: [] }]
  });
  assert.equal((await read("Renamed", "17")).readIncomplete, false);
  const replaced = await read("Main", "19");
  assert.equal(replaced.readIncomplete, true);
  assert.match(replaced.workbookReports[0].error, /Previously active tabs not found/);
});

test("extracts linked workbook IDs from reference tabs", () => {
  const values = Array.from({ length: 20 }, () => []);
  values[18][24] = "URL: https://docs.google.com/spreadsheets/d/EXAMPLE_RESOURCE_06_0000000000000000/edit?gid=1";
  assert.deepEqual(extractLinkedSpreadsheetIds(values), ["EXAMPLE_RESOURCE_06_0000000000000000"]);
});

test("parses quoted public CSV values without breaking commas", async () => {
  const values = await parsePublicCsvValues('"Title","Notes"\n"A/B test","two, values"');
  assert.deepEqual(values, [["Title", "Notes"], ["A/B test", "two, values"]]);
});

test("normalizes supported spreadsheet cell objects without leaking object text", () => {
  assert.equal(normalizeSheetCellValue({ richText: [{ text: "No clear " }, { text: "winner" }] }), "No clear winner");
  assert.equal(normalizeSheetCellValue({ formula: "=A1", result: "42%" }), "42%");
  assert.equal(normalizeSheetCellValue({ error: "#N/A" }), "");
});

test("workbook graph follows nested links, avoids cycles, and isolates failures", async () => {
  const link = (id) => `https://docs.google.com/spreadsheets/d/${id}/edit`;
  const workbooks = {
    root_workbook_1234567890: [{ title: "Root", values: [[link("child_workbook_123456789")]] }],
    child_workbook_123456789: [{ title: "Child", values: [[link("root_workbook_1234567890"), link("missing_workbook_1234567")]] }]
  };
  const result = await readWorkbookGraph({
    spreadsheetId: "root_workbook_1234567890",
    readWorkbook: async (id) => {
      if (!workbooks[id]) throw new Error("blocked");
      return workbooks[id];
    }
  });
  assert.deepEqual(result.map((sheet) => sheet.title), ["Root", "Child"]);
  assert.equal(result.missingLinkedWorkbooks.length, 1);
  assert.equal(result.readIncomplete, true);
  assert.equal(result.workbookReports.length, 3);
});

test("workbook graph follows links discovered from formulas or hyperlinks", async () => {
  const root = [["No visible URL"]];
  root.linkedSpreadsheetIds = ["linked_workbook_123456789012345"];
  const linked = [["Video URL", "Title A", "Title B"], ["https://youtu.be/abc123XYZ_9", "A", "B"]];
  const graph = await readWorkbookGraph({
    spreadsheetId: "root_workbook_123456789012345",
    readWorkbook: async (spreadsheetId) => {
      const sheets = spreadsheetId.startsWith("root")
        ? [{ title: "Index", values: root }]
        : [{ title: "Tests", values: linked }];
      sheets.linkedSpreadsheetIds = spreadsheetId.startsWith("root") ? root.linkedSpreadsheetIds : [];
      return sheets;
    }
  });
  assert.deepEqual(graph.map((sheet) => sheet.spreadsheetId), [
    "root_workbook_123456789012345",
    "linked_workbook_123456789012345"
  ]);
  assert.equal(graph.workbookReports[1].parentSpreadsheetId, "root_workbook_123456789012345");
});
