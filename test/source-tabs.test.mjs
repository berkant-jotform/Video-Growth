import assert from "node:assert/strict";
import { test } from "node:test";
import {
  changedSourceTabPolicies,
  inactiveSourceTabs,
  parseExcludedSheetTabs,
  parseSourceTabPolicies,
  sourceTabExclusion,
  sourceTabPolicy,
  stringifyExcludedSheetTabs,
  stringifySourceTabPolicies,
  sourceTabKey,
  verifiedSourceScopes
} from "../lib/source-tabs.mjs";
import { inspectWorkbookSheets, parseWorkbookRecords } from "../lib/domain.mjs";
import { filterMixedInventory } from "../lib/mixed-inventory.mjs";

const ads = "Published Videos With Ads (Existing videos)";
const truncated = ads.slice(0, 31);

test("parses and normalizes configured source-tab exclusions", () => {
  const value = stringifyExcludedSheetTabs([{ sourceKind: "TITLE", sheetName: "Archive" }]);
  assert.deepEqual(parseExcludedSheetTabs(value), [{ sourceKind: "title", sheetName: "Archive" }]);
  assert.equal(sourceTabExclusion({ sourceKind: "title", sheetName: "archive" }, value).source, "settings");
});

test("mixed inventory is readable by default and respects saved exclusions", () => {
  for (const sheetName of [ads, truncated, "Published Videos With Ads (Existing)"]) {
    const tab = { sourceKind: "title", sheetName };
    assert.equal(sourceTabExclusion(tab).excluded, false);
    assert.equal(sourceTabPolicy(tab).mode, "active");
    assert.equal(sourceTabExclusion(tab, [tab]).source, "settings");
    assert.equal(sourceTabPolicy(tab, [], [tab]).source, "legacy");
    assert.equal(sourceTabPolicy(tab, [{ ...tab, mode: "active" }], [tab]).mode, "active");
  }
});

test("keeps normal A/B tabs included", () => {
  assert.equal(sourceTabExclusion({ sourceKind: "title", sheetName: "AI Agents AB Test" }, []).excluded, false);
});

test("supports active, archive, and ignore lifecycle policies", () => {
  const value = stringifySourceTabPolicies([
    { sourceKind: "thumbnail", sheetName: "Current tests", mode: "active" },
    { sourceKind: "thumbnail", sheetName: "2025 archive", mode: "archive" },
    { sourceKind: "title", sheetName: "Notes", mode: "ignore" }
  ]);
  assert.deepEqual(parseSourceTabPolicies(value), [
    { sourceKind: "thumbnail", sheetName: "Current tests", mode: "active" },
    { sourceKind: "thumbnail", sheetName: "2025 archive", mode: "archive" },
    { sourceKind: "title", sheetName: "Notes", mode: "ignore" }
  ]);
  assert.equal(sourceTabPolicy(
    { sourceKind: "thumbnail", sheetName: "2025 ARCHIVE" },
    value
  ).mode, "archive");
  assert.deepEqual(inactiveSourceTabs(value, [], "thumbnail"), [
    { sourceKind: "thumbnail", sheetName: "2025 archive", mode: "archive" }
  ]);
});

test("explicit active policy can reactivate a legacy excluded tab", () => {
  const result = sourceTabPolicy(
    { sourceKind: "thumbnail", sheetName: "Current tests" },
    [{ sourceKind: "thumbnail", sheetName: "Current tests", mode: "active" }],
    [{ sourceKind: "thumbnail", sheetName: "Current tests" }]
  );
  assert.equal(result.mode, "active");
  assert.equal(result.source, "settings");
  assert.deepEqual(inactiveSourceTabs(
    [{ sourceKind: "thumbnail", sheetName: "Current tests", mode: "active" }],
    [{ sourceKind: "thumbnail", sheetName: "Current tests" }],
    "thumbnail"
  ), []);
});

test("workbook and GID settings survive an XLSX-truncated inventory name", () => {
  const tab = { sourceKind: "title", sheetName: truncated, spreadsheetId: "W", externalTabId: "0" };
  for (const mode of ["ignore", "archive", "active"]) {
    const policy = { ...tab, sheetName: ads, mode };
    const result = sourceTabPolicy(tab, [policy]);
    assert.equal(result.mode, mode);
    assert.equal(result.source, "settings");
    assert.equal(sourceTabPolicy({ ...tab, spreadsheetId: "other" }, [policy]).source, "default");
  }
});

test("an ignored inventory is not a cleanup baseline on its first active scan", () => {
  const tab = { spreadsheet_id: "W", source_tab_key: "ads", current_title: ads,
    mode: "active", test_rows: 1, recognized: true, read_status: "fresh", identity_verified: true };
  const scopes = verifiedSourceScopes({
    scanId: "new", reports: [{ spreadsheet_id: "W", read_status: "fresh" }], currentTabs: [tab],
    previous: [{ ...tab, mode: "ignore", last_seen_scan_id: "old" }]
  });
  assert.equal(scopes[0].hasBaseline, false);
});

const video = "https://youtu.be/abc123XYZ_9";
function parse(sheet, sourceKind = "title") {
  return parseWorkbookRecords({ sheets: [sheet], spreadsheetId: "W", sourceKind, today: "2026-12-15" });
}

test("only Published Videos With Ads and explicit inventory tabs get stricter row checks", () => {
  const values = [["Test Start Date", "Video URL", "Title A", "Title B"], ["", video, "Original", ""]];
  for (const [title, expected] of [
    ["Published Videos wout Ads (Exis", 1],
    ["Published Videos Without Ads (Existing videos)", 1],
    ["Google Ads", 1], ["Ads", 1], ["Ads channel A/B tests", 1],
    [ads, 0], [truncated, 0], ["  PUBLISHED videos  WITH Ads", 0],
    ["Video Inventory", 0], ["Ads Inventory", 0]
  ]) {
    const sheet = { title, values };
    const records = parse(sheet);
    assert.equal(records.length, 1, title);
    assert.equal(filterMixedInventory(records, sheet).length, expected, title);
    assert.equal(filterMixedInventory(records).length, expected, title);
  }
});

test("mixed inventories require distinct populated A/B variants, an ID and a real start, even on completed rows", () => {
  const sheet = { title: truncated, identityVerified: true, values: [
    ["Ad coverage report"],
    ["Test Start Date", "Video URL", "Title A", "Title B", "Done", "Test Finish Date"],
    ["2026-01-01", video, "Original", "#Shorts Alternative"],
    ["2022-02-01", video, "First", "Second", "yes"],
    ["", video, "First", "Second", "yes", "2026-01-02"],
    ["2026-02-30", video, "First", "Second"],
    ["Jan 4", video, "First", "Second"],
    ["2026-01-01", "", "First", "Second", "yes"],
    ["2026-01-01", "https://youtu.be/shortid", "First", "Second"],
    ["2026-01-01", video, "First", "", "yes"],
    ["2026-01-01", video, "First", " First "],
    ["2026-01-01", video, "First", "=A1"],
    ["2026-01-01", video, "First", "#REF!"],
    ["2026-01-01", video, "First", "N/A"],
    ["2026-01-01", video, "", ""]
  ] };
  const records = parse(sheet);
  const before = structuredClone(records);
  const [inspection] = inspectWorkbookSheets({ sourceKind: "title", sheets: [sheet] });
  for (const context of [sheet, inspection, { title: ads }, { providerTitle: ads }, undefined]) {
    const kept = filterMixedInventory(records, context);
    assert.deepEqual(kept.map(item => item.rowNumber), [3, 4]);
    assert.equal(kept[0], records[0]);
    assert.equal(kept[1].status, "sheet_marked_done");
  }
  assert.deepEqual(records, before);
  assert.deepEqual(filterMixedInventory(records, { ...inspection, recognized: false }), []);
  assert.deepEqual(filterMixedInventory(records, { ...inspection, skippedByPolicy: true }), []);
  const ordinary = { ...sheet, title: "Regular title tests" };
  const all = parse(ordinary);
  assert.deepEqual(filterMixedInventory(all, ordinary), all);
});

test("only test-start headers qualify; published dates and thumbnail inventory alone do not", () => {
  for (const [header, count] of [["Published Date", 0], ["Publish Date", 0],
    ["Published Date/ Test Start Date", 1], ["Test Start / Published Date", 1], ["Start Date", 1]]) {
    const sheet = { title: ads, values: [
      [header, "Video URL", "Thumbnail A", "Thumbnail B"],
      ["2024-02-29", video, "old.png", "new.png"]
    ] };
    const records = parse(sheet, "thumbnail");
    assert.equal(records.length, 1);
    assert.equal(filterMixedInventory(records, sheet).length, count);
  }
  const sheet = { title: ads, values: [
    ["Published Date", "Video URL", "Title A", "Title B", "Test Start Date"],
    ["2026-01-01", video, "First", "Second", ""],
    ["2026-01-01", video, "First", "Second", "2026-01-08"]
  ] };
  assert.deepEqual(filterMixedInventory(parse(sheet), sheet).map(row => row.startDate), ["2026-01-08"]);
  const inventory = { title: ads, values: [["Video URL", "Spend"], [video, 200]] };
  assert.deepEqual(filterMixedInventory(parse(inventory), inventory), []);
});

test("workbook-scoped policies keep same-named tabs independent", () => {
  const policies = [{
    sourceKind: "thumbnail",
    spreadsheetId: "workbook-a",
    externalTabId: "101",
    sheetName: "August",
    mode: "archive"
  }];
  assert.equal(sourceTabPolicy({
    sourceKind: "thumbnail",
    spreadsheetId: "workbook-a",
    externalTabId: "101",
    sheetName: "Renamed August"
  }, policies).mode, "archive");
  assert.equal(sourceTabPolicy({
    sourceKind: "thumbnail",
    spreadsheetId: "workbook-b",
    externalTabId: "101",
    sheetName: "August"
  }, policies).mode, "active");
  assert.notEqual(
    sourceTabKey("thumbnail", "August", "workbook-a", "101"),
    sourceTabKey("thumbnail", "August", "workbook-b", "101")
  );
});

test("legacy name-only policies remain compatible", () => {
  assert.equal(sourceTabPolicy(
    { sourceKind: "thumbnail", spreadsheetId: "workbook-a", externalTabId: "101", sheetName: "Archive" },
    [{ sourceKind: "thumbnail", sheetName: "Archive", mode: "archive" }]
  ).mode, "archive");
});

test("a common gid without a workbook cannot disable another tab and unchanged policies are not reapplied", () => {
  const policy = { sourceKind: "thumbnail", externalTabId: 0, sheetName: "Archive", mode: "ignore" };
  assert.equal(sourceTabPolicy({ sourceKind: "thumbnail", spreadsheetId: "W", externalTabId: "0", sheetName: "New" }, [policy]).mode, "active");
  assert.deepEqual(changedSourceTabPolicies([policy], [policy]), []);
});

test("policy changes preserve workbook and stable tab identity", () => {
  assert.deepEqual(changedSourceTabPolicies([{
    sourceKind: "thumbnail",
    spreadsheetId: "workbook-a",
    externalTabId: "101",
    sheetName: "July",
    mode: "archive"
  }], [{
    sourceKind: "thumbnail",
    spreadsheetId: "workbook-a",
    externalTabId: "101",
    sheetName: "August",
    mode: "ignore"
  }]), [{
    sourceKind: "thumbnail",
    spreadsheetId: "workbook-a",
    externalTabId: "101",
    sheetName: "August",
    mode: "ignore"
  }]);
});
