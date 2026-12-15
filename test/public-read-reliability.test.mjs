import test from "node:test";
import assert from "node:assert/strict";
import ExcelJS from "exceljs";
import { readSpreadsheetValues, readWorkbookGraph, downloadPublicSpreadsheetBuffer } from "../lib/sheets.js";
import { ScanCancelledError } from "../lib/scan-cancellation.mjs";

const root = "https://docs.google.com/spreadsheets/d/book";
const title = "Jotform";
const headers = ["Test Start Date", "Video URL", "Title A", "Title B"];
const rows = (count, prefix = "A") => [headers, ...Array.from({ length: count }, (_, i) =>
  ["2026-12-01", "https://youtu.be/" + prefix + String(i).padStart(10, "0"), "Original", "Alternate"])];
const prior = { spreadsheet_id: "book", current_title: title, external_tab_id: "42",
  previously_active: true, test_rows: 335, headers };
const tab = values => ({ title, externalTabId: "42", identityVerified: true, values });
const caption = (name, gid) => '<div class="docs-sheet-tab-caption" data-gid="' + gid + '">' + name + "</div>";
const csv = values => new Response(values.join("\n"), { headers: { "content-type": "text/csv" } });
const grid = (values, gid = "42") => new Response('<table class="waffle">' + values.map((row, i) =>
  '<tr><th id="' + gid + 'R' + i + '">' + (i + 1) + "</th>" +
  row.map(value => "<td>" + value + "</td>").join("") + "</tr>").join("") + "</table>");
const manifest = 'items.push({name:"Jotform",pageUrl:"' + root + '/htmlview/sheet?headers=true&gid=42",gid:"42"});';

function read(routes, calls, options = {}) {
  return readSpreadsheetValues({
    spreadsheetId: "book", sourceKind: "title", config: {}, knownTabs: [prior], ...options,
    request: async url => {
      const path = url.slice(root.length);
      calls.push(path);
      if (path === "/edit?usp=sharing") return new Response(caption("Other", "0") + caption(title, "42"));
      if (path === "/htmlview") return new Response(manifest);
      if (path === "/export?format=csv&gid=0") return csv(rows(16, "B"));
      if (path === "/export?format=csv&gid=42") return routes.direct();
      if (path.includes("sheet=") && routes.named) return routes.named();
      if (path.includes("/gviz/")) return csv(rows(16, "B"));
      if (path === "/htmlview/sheet?headers=true&gid=42") return routes.grid();
      if (path === "/export?format=xlsx") return routes.xlsx();
      throw Error("Unexpected fixture path: " + path);
    }
  });
}

test("title uses the requested GID, not the 16-row default chart response", async () => {
  const calls = [];
  const result = await read({ direct: () => csv(rows(335)) }, calls);
  assert.equal(result.readIncomplete, false);
  assert.deepEqual(result[1].values, rows(335));
  assert.deepEqual(calls, ["/edit?usp=sharing", "/export?format=csv&gid=0", "/export?format=csv&gid=42"]);
});

test("the exact HTML manifest can recover Jotform by gid when edit metadata is unavailable", async () => {
  const calls = [];
  const result = await readSpreadsheetValues({ spreadsheetId: "book", config: {}, sourceKind: "title",
    request: async url => {
      calls.push(url);
      if (url.includes("/edit?")) return new Response("", { status: 503 });
      if (url.endsWith("/htmlview")) return new Response(manifest);
      if (url.endsWith("/export?format=csv&gid=42")) return csv(rows(335));
      throw Error("Unexpected request");
    } });
  assert.equal(result.readIncomplete, false);
  assert.equal(result[0].externalTabId, "42");
  assert.deepEqual(result[0].values, rows(335));
  assert.equal(calls.length, 3);
});

test("redirects to another workbook or gid cannot vouch for a partial export", async () => {
  for (const url of [root + "/export?gid=0", root.replace("book", "wrong") + "/export?gid=42"]) {
    const result = await read({
      direct: () => Object.defineProperty(csv(rows(335)), "url", { value: url }),
      grid: () => grid(rows(335)), xlsx: () => new Response("", { status: 403 })
    }, [], { skipSheetNames: ["Other"] });
    assert.equal(result.readIncomplete, true);
    assert.deepEqual(result[1].values, []);
  }
});

test("first-tab replay recovers only the exact, manifest-verified worksheet via bounded XLSX", async () => {
  const workbook = new ExcelJS.Workbook();
  workbook.addWorksheet("Other").addRows(rows(16, "B"));
  workbook.addWorksheet(title).addRows(rows(335));
  const buffer = await workbook.xlsx.writeBuffer();
  const calls = [];
  const result = await read({ direct: () => new Response("", { status: 503 }),
    grid: () => grid(rows(16, "B"), "0"), xlsx: () => new Response(buffer) }, calls);
  assert.equal(result.readIncomplete, false);
  assert.deepEqual(result[0].values, rows(16, "B"));
  assert.deepEqual(result[1].values, rows(335));
  assert.equal(result[1].externalTabId, "42");
  assert.equal(calls.filter(path => path.endsWith("xlsx")).length, 1);
});

test("an exact caption verified against all 335 gid rows avoids downloading an oversized workbook", async () => {
  const calls = [];
  const result = await read({
    direct: () => new Response("", { status: 503 }), grid: () => grid(rows(335)), named: () => csv(rows(335))
  }, calls);
  assert.equal(result.readIncomplete, false);
  assert.deepEqual(result[1].values, rows(335));
  assert.ok(calls.some(path => path.endsWith("sheet=Jotform")));
  assert.ok(!calls.some(path => path.endsWith("xlsx")));
});

test("a skipped first tab cannot hide a wrong chart fallback, even on a new workbook", async () => {
  const calls = [];
  const result = await read({
    direct: () => new Response("", { status: 503 }), grid: () => grid(rows(335)),
    xlsx: () => new Response("too big", { headers: { "content-length": String(300 * 1024 * 1024) } })
  }, calls, { knownTabs: [], skipSheetNames: ["Other"] });
  assert.equal(result.readIncomplete, true);
  assert.equal(result[1].identityVerified, false);
  assert.deepEqual(result[1].values, []);
  assert.ok(calls.includes("/htmlview/sheet?headers=true&gid=42"));
  assert.ok(!calls.includes("/export?format=csv&gid=0"));
});

test("same valid-looking 16-row direct export twice cannot override a 335-row grid", async () => {
  const calls = [];
  const result = await read({
    direct: () => csv(rows(16)), grid: () => grid(rows(335)),
    xlsx: () => new Response("", { status: 403 })
  }, calls);
  assert.equal(result.readIncomplete, true);
  assert.match(result[1].readError, /335 to 16/);
  assert.deepEqual(result[1].values, []);
  assert.equal(result[0].readStatus, "fresh");
  assert.equal(calls.filter(path => path.endsWith("gid=0")).length, 1);
});

test("a second verified grid can confirm a real shrink or recover full coverage", async () => {
  for (const count of [16, 335]) {
    const calls = [];
    let attempt = 0;
    const result = await read({ direct: () => csv(rows(attempt++ ? count : 16)), grid: () => grid(rows(count)) }, calls);
    assert.equal(result.readIncomplete, false);
    assert.equal(attempt, 2);
    assert.deepEqual(result[1].values, rows(count));
  }
});

test("legacy workbook totals trigger a retry only when all visible siblings together are short", async () => {
  const knownTabs = [{ ...prior, headers: undefined, test_rows: undefined, cached_rows: 335 }];
  for (const otherCount of [16, 320]) {
    let reads = 0;
    const result = await readWorkbookGraph({ spreadsheetId: "book", sourceKind: "title", knownTabs,
      readWorkbook: async () => {
        if (++reads > 1) throw Error("retry unavailable");
        return [tab(rows(16)), { ...tab(rows(otherCount, "B")), title: "Other", externalTabId: "0" }];
      }
    });
    assert.equal(reads, otherCount === 16 ? 2 : 1);
    assert.equal(result.readIncomplete, otherCount === 16);
    assert.equal(result[1].readStatus, "fresh");
  }
});

test("a changed header must be confirmed against the same cells, not merely the same count", async () => {
  const changed = rows(2).with(0, headers.with(0, "Start Date"));
  for (const stable of [false, true]) {
    let reads = 0;
    const result = await readWorkbookGraph({ spreadsheetId: "book", sourceKind: "title",
      knownTabs: [{ ...prior, test_rows: 2, cached_rows: 9000 }],
      readWorkbook: async () => [tab(++reads === 1 || stable ? changed : changed.with(2, rows(2, "B")[2]))] });
    assert.equal(reads, 2);
    assert.equal(result.readIncomplete, !stable);
    assert.deepEqual(result[0].values, stable ? changed : []);
  }
});

test("replacement and a copy reusing the old name cannot inherit a renamed tab's history", async () => {
  const result = await readWorkbookGraph({ spreadsheetId: "book", knownTabs: [prior],
    readWorkbook: async () => [{ ...tab(rows(1)), title: "Renamed" }, { ...tab(rows(1)), externalTabId: "83" }] });
  assert.equal(result.readIncomplete, true);
  assert.equal(result[0].identityVerified, true);
  assert.equal(result[1].identityVerified, false);
  assert.deepEqual(result[1].values, []);
});

test("missing linked scope is stale; cancellation during coverage retry escapes", async () => {
  const result = await readWorkbookGraph({ spreadsheetId: "book", knownTabs: [{ ...prior, spreadsheet_id: "linked" }],
    readWorkbook: async () => [tab(rows(1))] });
  assert.equal(result.readIncomplete, true);
  assert.equal(result.missingLinkedWorkbooks[0].spreadsheetId, "linked");
  let reads = 0;
  await assert.rejects(readWorkbookGraph({ spreadsheetId: "book", knownTabs: [prior], sourceKind: "title",
    readWorkbook: async () => {
      if (++reads > 1) throw new ScanCancelledError();
      return [tab(rows(1))];
    } }), ScanCancelledError);
});

test("workbook limit also applies mid-stream when no size is declared", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(1024)); },
    cancel() { cancelled = true; }
  });
  await assert.rejects(downloadPublicSpreadsheetBuffer({ spreadsheetId: "book", maxBytes: 1500,
    request: async () => new Response(body) }), { status: 413 });
  assert.equal(cancelled, true);
});
