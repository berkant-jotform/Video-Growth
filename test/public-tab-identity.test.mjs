import test from "node:test";
import assert from "node:assert/strict";
import { readSpreadsheetValuesFromPublicCsvTabs } from "../lib/sheets.js";
import { parseSheetRecords } from "../lib/domain.mjs";
import { ScanCancelledError } from "../lib/scan-cancellation.mjs";

const root = "https://docs.google.com/spreadsheets/d/book";
const title = " A/B Title Test - Test  ";
const headers = ["Test", "Publish Date", "Videos", "Views", "Test Start Date", "Test Finish Date",
  "Test Duration", "A - Watch-Time Share", "B - Watch-Time Share", "C - Watch-Time Share"];
const row = ["A-B", "2026-08-20", "Forms &  Tables", "119", "2026-12-10", ""];
const link = "https://youtu.be/oa1u2VoujZs";
const csv = [headers, row].join("\n");
const target = root + "/htmlview/sheet?headers=true&gid=";
const caption = (name, gid = "") =>
  '<div class="docs-sheet-tab-caption" data-gid="' + gid + '">' + name + "</div>";
const item = (name, gid, page = target + gid) =>
  'items.push({name: ' + JSON.stringify(name) + ', pageUrl: ' +
    JSON.stringify(page).replaceAll("=", "\\x3d") + ', gid: "' + gid + '"});';
const tr = (gid, number, cells) => '<tr><th id="' + gid + "R" + (number - 1) + '">' + number + "</th>" +
  cells.map(cell => "<td>" + cell + "</td>").join("") + "</tr>";
const anchor = (href, text = "Forms &amp;  Tables") => '<a href="' + href + '">' + text + "</a>";
const grid = (cells = row.with(2, anchor(link)), gid = "42", number = 2) =>
  '<table class="waffle">' + tr(gid, 1, headers) + tr(gid, number, cells) + "</table>";

async function read({ edit = caption(title), manifest = item(title, "42"), body = csv,
  html = grid(), calls = [], ...options } = {}) {
  return readSpreadsheetValuesFromPublicCsvTabs({
    spreadsheetId: "book", ...options,
    request: async url => {
      calls.push(url);
      if (url === root + "/edit?usp=sharing") return new Response(edit);
      if (url === root + "/htmlview") return new Response(manifest);
      if (url.startsWith(root + "/gviz/tq?") || url.startsWith(root + "/export?format=csv&")) {
        const gid = new URL(url).searchParams.get("gid");
        return new Response(typeof body === "function" ? body(gid) : body, { headers: { "Content-Type": "text/csv" } });
      }
      if (url === target + "42") return html instanceof Response ? html : new Response(html);
      throw new Error("Unexpected request " + url);
    }
  });
}

test("public tab manifest matches by title, preserves provider spaces and gid zero, never by position", async () => {
  const calls = [];
  const tabs = await read({ edit: caption(" A  B ") + caption(title),
    manifest: item(title, "42") + item("A  B", "0"), calls,
    body: gid => gid === "0" ? "Video URL,Thumbnail A,Thumbnail B" : csv.replace(row[2], link) });
  assert.deepEqual(tabs.map(t => [t.title, t.externalTabId, t.readStatus]),
    [[" A  B ", "0", "fresh"], [title, "42", "fresh"]]);
  assert.deepEqual(calls.slice(1), [root + "/htmlview", root + "/export?format=csv&gid=0",
    root + "/export?format=csv&gid=42"]);
});

test("generic tab names require title source context before recovering hidden links", async () => {
  const edit = caption("Current", "42");
  const [tracker] = await read({ edit, sourceKind: "title" });
  assert.match(tracker.values[1][2], /watch\?v=oa1u2VoujZs/);
  for (const sourceKind of ["thumbnail", ""]) {
    const calls = [];
    const [other] = await read({ edit, sourceKind, calls });
    assert.equal(other.values[1][2], row[2]);
    assert.equal(calls.length, 2);
    if (sourceKind === "thumbnail") assert.equal(calls[1], root + "/export?format=csv&gid=42");
  }
});

test("no extra requests for known thumbnail IDs or already linked trackers; gid policy applies before CSV", async () => {
  const calls = [];
  await read({ edit: caption("Thumbnails", "0"), calls, body: "Video URL,Thumbnail A,Thumbnail B" });
  assert.equal(calls.length, 2);
  const [skipped] = await read({ calls, skipTabs: [{ spreadsheetId: "book", externalTabId: "42" }] });
  assert.equal(skipped.readStatus, "skipped");
  assert.equal(calls.length, 4);
});

test("missing, duplicate and cross-workbook identities cannot supply a grid or CSV", async () => {
  for (const manifest of [item("Other", "42"), item(title, "42") + item(title.trim(), "7"),
    item(title, "42") + item("Other", "42"), item(title, "42", target.replace("book", "wrong") + "42")]) {
    const calls = [];
    const [tab] = await read({ manifest, calls });
    assert.equal(tab.readStatus, "failed");
    assert.deepEqual(tab.values, []);
    assert.equal(calls.length, 2);
  }
});

test("first-tab CSV replay is quarantined before hyperlink recovery even with distinct gids", async () => {
  const calls = [];
  const tabs = await read({ edit: caption("Other") + caption(title), manifest: item("Other", "0") + item(title, "42"), calls });
  assert.equal(tabs[0].readStatus, "fresh");
  assert.match(tabs[1].readError, /replay/);
  assert.equal(calls.includes(target + "42"), false);
});

test("a verified Videos link survives the public title tracker parser with its exact start and row", async () => {
  for (const href of [link, "https://www.google.com/url?q=" + encodeURIComponent(link) + "&amp;sa=D",
    "https://studio.youtube.com/video/oa1u2VoujZs/edit"]) {
    const [tab] = await read({ html: grid(row.with(2, anchor(href))) });
    assert.equal(tab.readStatus, "fresh", tab.readError);
    const [run] = parseSheetRecords({ ...tab, sheetName: tab.title, sourceKind: "title", today: "2026-12-15" });
    assert.equal(run.videoId, "oa1u2VoujZs");
    assert.equal(run.videoTitle, row[2]);
    assert.equal(run.rowNumber, 2);
    assert.equal(run.startDate, row[4]);
  }
});

test("wrong grid, row, title, dates, conflicting or untrusted links and partial responses fail closed", async () => {
  const linked = row.with(2, anchor(link));
  for (const html of [grid(linked, "0"), grid(linked, "42", 3), grid(linked.with(1, "2026-08-21")),
    grid(linked.with(4, "2026-12-11")), grid(linked.with(5, "2026-12-14")),
    grid(row.with(2, anchor(link, "Forms &amp; Tables"))), grid(row),
    grid(row.with(2, anchor(link) + anchor("https://youtu.be/abcdefghijk", ""))),
    grid(row.with(2, anchor("https://notyoutube.com/watch?v=oa1u2VoujZs"))),
    grid() + grid(), new Response(grid(), { status: 206 })]) {
    const [tab] = await read({ html });
    assert.equal(tab.readStatus, "failed");
    assert.equal(tab.identityVerified, false);
    assert.deepEqual(tab.values, []);
  }
});

test("cancellation before hyperlink lookup propagates without requesting a grid", async () => {
  const calls = [];
  await assert.rejects(read({ calls, checkpoint: () => {
    if (calls.some(url => url.includes("/export?format=csv"))) throw new ScanCancelledError();
  } }), { code: "SCAN_CANCELLED" });
  assert.equal(calls.includes(target + "42"), false);
});
