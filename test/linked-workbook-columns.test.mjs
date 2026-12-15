import assert from "node:assert/strict";
import test from "node:test";
import { parseSheetRecords } from "../lib/domain.mjs";
import { planPublicThumbnailTab, readGrid } from "../lib/public-thumbnail-grid.js";

const headers = ["URL", "Thumbnail", "Thumbnail B", "Title", "Publish Date", "Organic Views",
  "Impression", "Impression CTR", "Watch Time", "Average View Duration", "Notes", "Test Start Date",
  "Thumbnail A", "Thumbnail B"];
const row = ["https://youtu.be/dgVaB2olgA4", "", "", "EMR vs EHR", "", "759", "7473", "6.60%",
  "27.7", "2:11", "notes", "March 6", "53.90%", "46.10%"];
const today = "2026-12-15";
const parse = (values, sourceKind = "thumbnail", sheetName = "Apps") => parseSheetRecords({
  spreadsheetId: "linked", externalTabId: "25", sourceKind, sheetName, values, today
});

test("linked tracker distinguishes image options from trailing shares without inferring winners", () => {
  const [record] = parse([headers, row]);
  assert.equal(record.videoId, "dgVaB2olgA4");
  assert.equal(record.videoTitle, "EMR vs EHR");
  assert.equal(record.startDate, "2026-03-06");
  assert.deepEqual(record.options, {});
  assert.deepEqual(record.watchTimeShare, { A: 0.539, B: 0.461 });
  assert.equal(record.configuredVariantCount, 2);
  assert.equal(record.shareQuality, "valid");
  assert.equal(record.status, "result_logged");
  assert.equal(record.result, "unknown");
  assert.equal(record.suggestedWinner, "");
  assert.equal(record.explicitWinnerVariant, "");
  assert.equal(record.highestShareVariant, "A");
  const [pending] = parse([headers, row.slice(0, 12)]);
  assert.equal(pending.status, "running");
  assert.equal(pending.testRunId, record.testRunId);
  assert.equal(pending.contentHash, record.contentHash);
  assert.notEqual(pending.rowFingerprint, record.rowFingerprint);
  const [text] = parse([headers, row.with(1, "old image").with(2, "new image")]);
  assert.deepEqual(text.options, { A: "old image", B: "new image" });
});

test("test start wins by column, never by which date is populated", () => {
  const published = row.with(4, "2025-08-09");
  assert.equal(parse([headers, published])[0].startDate, "2026-03-06");
  const [missing] = parse([headers, published.with(11, "")]);
  assert.equal(missing.startDate, "");
  assert.ok(missing.troubles.some(t => t.code === "missing_start_date"));
  const standard = ["Video URL", "Published Date", "Title A", "Title B"];
  const data = [row[0], "2025-08-09", "Original", "New"];
  assert.equal(parse([standard, data], "title")[0].startDate, "2025-08-09");
  for (const name of ["Test Start Date", "Start Date"]) {
    const [blank] = parse([[...standard, name], data], "title");
    assert.equal(blank.startDate, "");
    assert.equal(blank.status, "missing_data");
  }
});

test("repeated header is not a completed test; row numbers and lost-link history survive", () => {
  const labels = ["Video URL", "Current Title", "Views", "Impressions", "Impressions click-through rate",
    "Watch time (hours)", "Duration of video (Minutes)", "Average View Duration (AVD)",
    "Average Percentage Viewed (APV)", "Title Suggestions", "Reasons to Select", "Title A", "Title B", "", "Done"];
  const real = Array(labels.length).fill("").with(0, row[0]).with(11, "Original").with(12, "New").with(14, "Done");
  const records = parse([labels, real, labels, real.with(0, "Lost URL"), labels.map(label => label.toUpperCase()),
    labels.with(2, "Organic Views")],
    "title", "Published Videos wout Ads");
  assert.deepEqual(records.map(r => r.rowNumber), [2, 4]);
  assert.ok(records.every(r => r.status === "sheet_marked_done"));
});

const src = key => "https://docs.google.com/sheets-images-rt/" + key;
const image = key => '<img src="' + src(key) + '">';
function grid(labels, cells) {
  const html = [labels, cells].map((values, i) => '<tr><th id="25R' + i + '">' + (i + 1) + "</th>" +
    values.map(value => "<td>" + value + "</td>").join("") + "</tr>").join("");
  return '<table class="waffle">' + html + "</table>";
}

test("verified grid attaches only images in columns 2/3 and rejects ambiguous or shifted images", () => {
  const records = parse([headers, row]);
  const images = row.with(1, image("original")).with(2, image("variant"));
  const plan = (cells, labels = headers) => planPublicThumbnailTab({ html:grid(labels, cells), gid:"25", records, today });
  assert.deepEqual(plan(images), [{ record:records[0], variants:[
    { option:"A", src:src("original") }, { option:"B", src:src("variant") }
  ] }]);
  for (const cells of [images.with(1, ""), images.with(2, ""), images.with(1, "").with(12, image("A")),
    images.with(13, image("extra")), images.with(11, ""), images.with(11, "March 7"),
    images.with(0, "https://youtu.be/abcdefghijk")]) assert.deepEqual(plan(cells), []);
  for (const labels of [headers.with(1, "Thumbnail A"), headers.with(5, "Thumbnail B"), headers.with(5, "ThumbnailB"),
    headers.with(11, "Notes")]) assert.throws(() => plan(images, labels), /Ambiguous/);
});

const metrics = '<td colspan="14" rowspan="2">\u2191 February 15 - 28 | 14 Days Metrics \u2191</td>';
const numbered = (n, contents) => '<tr><th id="25R' + (n-1) + '">' + n + '</th>' + contents + '</tr>';
const withFooter = (html, footer = metrics, covered = "", after = "") =>
  html.replace("</table>", numbered(3, footer) + numbered(4, covered) + after + "</table>");

test("an isolated metrics footer cannot shift any grid cell or authorize merged data", () => {
  const images = row.with(1, image("original")).with(2, image("variant"));
  const html = grid(headers, images);
  const records = parse([headers, row]);
  const plan = html => planPublicThumbnailTab({html, records, gid:"25", today});
  assert.deepEqual(plan(withFooter(html)), plan(html));
  const {values} = readGrid(withFooter(html, metrics, "<td></td>", numbered(5, "<td>X</td><td>Y</td>")), "25");
  assert.deepEqual(values.slice(2), [[], [], ["X","Y"]]);
  for (const bad of [
    withFooter(html, metrics.replace('rowspan="2"', 'rowspan="3"')),
    withFooter(html, metrics.replace("Days Metrics", "Days Data")),
    withFooter(html, metrics + "<td>" + image("extra") + "</td>"),
    withFooter(html, metrics, "<td>" + row[0] + "</td>"),
    withFooter(html, metrics, "<td>" + image("extra") + "</td>"),
    withFooter(html.replace("<td>", '<td rowspan="2">')),
    html.replace("<td>" + image("original"), '<td rowspan="2">' + image("original"))
  ]) assert.throws(() => plan(bad), /Unsupported/);
});

test("linked rows 8-12 preserve merged no-clear shares, the metrics footer and separate notes", () => {
  const data = row.with(1, image("original")).with(2, image("variant")).slice(0, 12);
  const reason = "Not enough impressions to declare a winner";
  const tds = cells => cells.map(value => "<td>" + value + "</td>").join("");
  const html = '<table class="waffle">' + numbered(1, tds(headers)) +
    numbered(8, tds(data) + '<td colspan="2">' + reason + '</td>') + numbered(9, "") +
    numbered(10, metrics).replace(">10</th>", '><a href="#row10">10</a></th>') +
    numbered(11, "") + numbered(12, '<td>Notes</td><td><a href="https://example.invalid/">More</a></td>') +
    "</table>";
  const {values, cells} = readGrid(html, "25");
  assert.deepEqual(values[7].slice(12), [reason, ""]);
  assert.deepEqual(values.slice(9), [[], [], ["Notes", "More"]]);
  assert.equal(cells.get(12)[1].querySelector("a").text, "More");
  const input = [headers];
  input[7] = row.with(12, reason).with(13, "");
  const records = parse(input);
  assert.equal(records[0].result, "inconclusive");
  assert.equal(records[0].explicitWinnerVariant, "");
  assert.equal(planPublicThumbnailTab({html, gid:"25", records, today})[0].variants.length, 2);
});

test("hydrated linked date survives 2027 only with the original raw cell, video and row", () => {
  const [record] = parse([headers, row.with(11, "2026-03-06")]);
  record.sourcePayload.displayStart = "March 6";
  const images = row.with(1, image("original")).with(2, image("variant"));
  const plan = (cells, target = record, date = "2027-12-15") => planPublicThumbnailTab({
    html:withFooter(grid(headers, cells)), gid:"25", records:[target], today:date
  });
  assert.equal(plan(images)[0].record, record);
  for (const date of [today, "2027-12-15"]) {
    for (const display of ["March 06", " March 6 ", "2026-03-06", "March 7", ""]) {
      assert.deepEqual(plan(images.with(11, display), record, date), []);
    }
    assert.deepEqual(plan(images.with(0, "https://youtu.be/abcdefghijk"), record, date), []);
    assert.deepEqual(plan(images, {...record,rowNumber:3}, date), []);
    assert.deepEqual(plan(images, {...record,sourcePayload:{displayStart:"March 7"}}, date), []);
    assert.deepEqual(plan(images, {...record,contentHash:"changed"}, date), []);
  }
  assert.deepEqual(plan(images, {...record,sourcePayload:{}}), []);
});
