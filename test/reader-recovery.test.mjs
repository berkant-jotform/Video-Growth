import test from "node:test";
import assert from "node:assert/strict";
import { readWorkbookGraph, applyLinkedDates, readSpreadsheetValuesFromPublicCsvTabs } from "../lib/sheets.js";
import { parseSheetRecords } from "../lib/domain.mjs";
import { enrichWithYouTubeMetadata } from "../lib/youtube.js";

test("an unavailable candidate reference is optional only while it has no known test history", async () => {
  const id = "1234567890abcdefghijklmno";
  const sheet = { title: "Potencial Videos for A/B Thumbnail Test", identityVerified: true,
    values: [["Studio URL", "Title / URL", "Notes"], ["https://docs.google.com/spreadsheets/d/" + id + "/edit"]] };
  let visible = false;
  const scan = (knownTabs = []) => readWorkbookGraph({ spreadsheetId: "root", sourceKind: "thumbnail",
    knownTabs, readWorkbook: async book => {
      if (book === "root") return [sheet];
      if (visible) return [{ title: "Parent", values: [] }];
      throw Error("HTTP 401");
    } });
  const first = await scan();
  assert.equal(first.readIncomplete, false);
  assert.equal(first.optionalLinks[0].spreadsheetId, id);
  assert.equal((await scan([{ spreadsheet_id:id, cached_rows:1 }])).readIncomplete,true);
  visible = true;
  assert.equal((await scan()).length,2);
  visible = false;
  sheet.values.push(["Test Start Date","Thumbnail A","Thumbnail B"]);
  assert.equal((await scan()).readIncomplete,true);
});

test("typed dates must match the same video and displayed test date, not the current year", () => {
  const url = "https://youtu.be/abcdefghijk";
  const headers = ["URL","Thumbnail","Thumbnail B","Title","Test Start Date"];
  const tab = {values: [headers, [url,"","","Forms","March 6"]]};
  const cells = [{v:url},null,null,{v:"Forms"},{v:"Date(2025,2,6)",f:"March 6"}];
  const raw = {status:"ok", table:{rows:[{}, {c:cells}],cols:[{},{},{},{},{type:"date"}]}};
  const copy = structuredClone(tab);
  applyLinkedDates(tab,{headers,rowIndex:0},raw);
  assert.equal(tab.values[1][4],"2025-03-06");
  assert.equal(tab.displayStarts[2],"March 6");
  cells[0].v = "https://youtu.be/xxxxxxxxxxx";
  assert.throws(() => applyLinkedDates(copy,{headers,rowIndex:0},raw),/changed/);
});

test("a failed direct CSV read uses chart data only as a degraded snapshot", async () => {
  const result = await readSpreadsheetValuesFromPublicCsvTabs({ spreadsheetId:"book", sourceKind:"thumbnail",
    request:async url => {
      if (url.includes("/edit?")) return new Response('<div class="docs-sheet-tab-caption" data-gid="0">Tests</div>');
      if (url.includes("/export?")) return new Response("",{status:503});
      return new Response("Video URL,Thumbnail A,Thumbnail B");
    }});
  assert.equal(result.readIncomplete,true);
  assert.equal(result[0].values[0][1],"Thumbnail A");
  assert.match(result.readWarnings[0],/numeric columns/);
});

test("conflicting Apps links require two verified videos and just one exact option match", async t => {
  const url = "https://youtu.be/Vk9UALlQeXk https://youtu.be/7kHvn12JPsQ";
  const orig = globalThis.fetch;
  t.after(() => {globalThis.fetch = orig;});
  for (const [other,expected] of [["Replit vs Lovable","Vk9UALlQeXk"],["Klaviyo vs Mailchimp",""],[null,""]]) {
    globalThis.fetch = async input => Response.json({items: String(input).includes("/videos?") ?
      [{id:"Vk9UALlQeXk",snippet:{title:"Klaviyo vs Mailchimp",channelId:"one",channelTitle:"Jotform AI Agents"}},
        ...(other ? [{id:"7kHvn12JPsQ",snippet:{title:other,channelId:"two",channelTitle:"Jotform Apps"}}] : [])] : []});
    const records = parseSheetRecords({ spreadsheetId:"book",sheetName:"Apps AB Test",sourceKind:"title",today:"2026-12-15",
      values:[["Test Start Date","Video URL","Title A","Title B"],[],["2026-11-21",url,"Klaviyo vs Mailchimp","Comparison"]] });
    await enrichWithYouTubeMetadata(records,{youtubeApiKey:"fixture"},"2026-12-15");
    const [row] = records;
    assert.equal(row.videoId,expected);
    assert.equal(row.rowNumber,3);
    assert.equal(row.sourcePayload.row[1],url);
    if (expected) {
      assert.equal(row.channel,"AI Agents");
      assert.equal(row.videoUrl,"https://youtu.be/Vk9UALlQeXk");
    } else assert.equal(row.status,"missing_data");
  }
});
