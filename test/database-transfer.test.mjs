import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { PGlite } from "@electric-sql/pglite";

// December 2026: idle browsers re-read every active test once a minute and used up the
// monthly database transfer. Keep one idle minute small, through the real routes.
const db = new PGlite();
let bytes = 0;
function query(statement, params = []) {
  const run = async client => {
    const { rows } = await client.query(statement, params);
    bytes += Buffer.byteLength(JSON.stringify(rows.map(Object.values)));
    return rows;
  };
  run.then = (ok, fail) => run(db).then(ok, fail);
  return run;
}
const sql = (parts, ...params) => query(parts.reduce((text, part, i) => text + "$" + i + part), params);
sql.query = query;
sql.transaction = list => db.transaction(async tx => {
  const out = [];
  for (const item of typeof list === "function" ? list(sql) : list) out.push(await item(tx));
  return out;
});
process.env.DATABASE_URL = "memory-only";
globalThis.egressClient = sql;
registerHooks({ resolve(spec, context, next) {
  if (spec === "@neondatabase/serverless") return { shortCircuit: true,
    url: "data:text/javascript,export const neon=()=>globalThis.egressClient" };
  if (spec === "next/server") spec = "next/server.js";
  if (spec.startsWith("@/")) spec = new URL("../" + spec.slice(2), import.meta.url).href;
  return next(spec, context);
} });
test.after(() => db.close());

test("one idle browser minute reads a few kilobytes, not every active test", async () => {
  const { ensureSchema } = await import("../lib/db.js");
  const { createConnectorDeviceToken } = await import("../lib/connector-tokens.js");
  const { GET: config } = await import("../app/api/connector/config/route.js");
  const { POST: claim } = await import("../app/api/connector/jobs/claim/route.js");
  const { POST: verify } = await import("../app/api/connector/verify/route.js");
  await ensureSchema();
  const channelId = "UC0123456789012345678901";
  const title = "How to Create an Online Order Form in Minutes with Jotform";
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,row_number,
      test_type,status,channel,youtube_channel_id,video_title,current_youtube_title,start_date,options)
    SELECT 'run-' || n,'test-' || n,'vid' || lpad(n::text,8,'0'),'title','sheet','Jotform AB Test',n,
      'title','running','Jotform',${channelId},${title},${title},CURRENT_DATE - 3,
      ${JSON.stringify({ A: title, B: title + " (No Code)" })}::jsonb FROM generate_series(1,300) n`;
  await sql`INSERT INTO app_settings(key,value) VALUES
    ('CONNECTOR_WATCHER_TABS',${"Jotform | https://studio.youtube.com/channel/" + channelId})`;
  const { token } = await createConnectorDeviceToken({ connectorId: "device-1", version: "2.2.5" });
  const headers = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const cost = async (route, { search = "", body } = {}) => {
    bytes = 0;
    const response = await route(new Request("http://fixture.invalid/" + search,
      { headers, ...(body && { method: "POST", body: JSON.stringify(body) }) }));
    assert.equal(response.status, 200);
    return { bytes, payload: await response.json() };
  };
  // A current extension never asks for the list. An installed older one still gets it for a deep scan.
  const light = await cost(config, { search: "?tests=0" });
  assert.deepEqual(light.payload.activeTests, []);
  assert.deepEqual(light.payload.connectorStatus, [{ connectorId: "device-1" }]);
  assert.equal(light.payload.watcherTabs[0].label, "Jotform");
  const first = await cost(config);
  assert.equal(first.payload.activeTests.length, 300);
  assert.ok(first.bytes > 100000, "the fixture must be big enough to notice a regression");
  let idle = 0;
  for (const call of [[claim, { body: { connectorId: "device-1" } }], [config],
      [verify, { body: { action: "claim", connectorId: "device-1", channelIds: [channelId] } }]]) idle += (await cost(...call)).bytes;
  assert.ok(idle < 10000, `an idle minute read ${idle} bytes`);
});

test("an unlinked signal reads only the tests it could match, with the same match as a full read", async () => {
  const repo = await import("../lib/repository.js");
  const { matchFinishEventToRun, parseStudioNotification } = await import("../lib/finish-events.mjs");
  const channelId = "UC0123456789012345678901";
  // [sheet title, option B, current title, video id, title in the bell]
  const cases = [
    ["Forms & Surveys: What's New?", "", "", "caseAmpersn", "Forms and Surveys - whats new"],
    ["Café Order Form", "", "", "caseAccents", "Cafe Order Form"],
    ["Sheet name nobody sees", "Build a Booking Form Fast", "", "caseOptionB", "Build a Booking Form Fast"],
    ["Another sheet name", "", "🔥 Best Form Builder", "caseLiveTtl", "Best Form Builder"],
    ["Renamed since the bell", "", "", "caseVideoId", "Some old title nobody kept"]
  ];
  for (const [sheet, optionB, live, videoId] of cases) {
    await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,row_number,
        test_type,status,channel,youtube_channel_id,video_title,current_youtube_title,start_date,options)
      VALUES (${videoId},${videoId},${videoId},'title','sheet','Jotform AB Test',900,'title','running','Jotform',
        ${channelId},${sheet},${live},'2026-12-01',${JSON.stringify({ A: sheet, ...(optionB && { B: optionB }) })}::jsonb)`;
  }
  bytes = 0;
  const everything = await repo.listFinishSignalMatchCandidates();
  const full = bytes;
  for (const [, , , videoId, bell] of cases) {
    const event = { eventId: videoId, source: "notification_row", channel: "Jotform", channelId,
      videoId: videoId === "caseVideoId" ? videoId : "", observedAt: "2026-12-15T08:00:00Z", notificationAge: "1 day ago",
      rawText: `A/B test inconclusive ${bell}: Not enough views to determine a winner` };
    bytes = 0;
    const narrow = await repo.listFinishSignalMatchCandidates({ events: [event] });
    assert.ok(bytes < full / 20, `${bell}: read ${bytes} of ${full} bytes`);
    const signal = parseStudioNotification(event);
    const expected = matchFinishEventToRun(signal, everything);
    const actual = matchFinishEventToRun(signal, narrow);
    assert.equal(actual.run?.testRunId, expected.run?.testRunId, bell);
    assert.equal(actual.matchedConfidence, expected.matchedConfidence, bell);
    assert.ok(narrow.some(run => run.testRunId === videoId), bell + " must stay a candidate");
  }
});

test("insights read each finished test once, without running tests, removed rows or duplicate tabs", async () => {
  const { listFinishedTests } = await import("../lib/insights-data.js");
  const add = (run, id, status, shares, changes = {}) => sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,
      spreadsheet_id,sheet_name,row_number,test_type,status,channel,start_date,finish_date,options,watch_time_share,result)
    VALUES (${run},${id},'insightVid1','title',${run},'Tab',1,'title',${status},'Apps','2026-06-01',${changes.finish || null},
      '{"A":"One","B":"Two"}',${JSON.stringify(shares)}::jsonb,${changes.result || "unknown"})`;
  await sql`INSERT INTO logical_tests(test_id,result) VALUES ('ins-1','unknown'),('ins-2','inconclusive'),('ins-3','unknown'),('ins-4','unknown')`;
  await add("ins-1a", "ins-1", "sheet_marked_done", {});
  await add("ins-1b", "ins-1", "result_logged", { A: 0.4, B: 0.6 }, { finish: "2026-06-20" });
  await add("ins-2", "ins-2", "running", { A: null, B: null });
  await add("ins-3", "ins-3", "running", {});
  await add("ins-4", "ins-4", "source_removed", { A: 0.4, B: 0.6 });
  await sql`INSERT INTO finish_events(event_id,event_hash,test_run_id,test_id,source,processing_status,payload,observed_at)
    VALUES ('ins-e','ins-e','ins-2','ins-2','studio_page_status','matched',
      ${JSON.stringify({ reportShares: [{ title: "Two", share: 0.7 }, { title: "One", share: 0.3 }] })}::jsonb,now())`;
  const rows = (await listFinishedTests()).filter(row => row.id.startsWith("ins-"));
  assert.deepEqual(rows.map(({ id, finished, result, shares }) => [id, finished, result, shares]), [
    ["ins-1", "2026-06-20", "unknown", { A: 0.4, B: 0.6 }],
    ["ins-2", "2026-06-15", "inconclusive", { A: 0.3, B: 0.7 }]
  ]);
});

test("each scan keeps one view count per video and day for recent tests", async () => {
  const { recordDailyViews } = await import("../lib/daily-views.js");
  const record = (videoId, youtubeViews, startDate = "2026-12-01") => ({ videoId, youtubeViews, startDate });
  const day = text => new Date(text + "T06:00:00Z");
  assert.equal(await recordDailyViews([record("one", 10), record("one", 10), record("old", 9, "2026-01-01"), record("unknown", NaN), record("", 3)], day("2026-12-25")), 1);
  await recordDailyViews([record("one", 14)], day("2026-12-25"));
  await recordDailyViews([record("one", 20)], day("2026-12-26"));
  const rows = await sql`SELECT video_id, day::text AS day, views::int AS views FROM video_daily_views ORDER BY day`;
  assert.deepEqual(rows.map(row => [row.video_id, row.day, row.views]), [["one", "2026-12-25", 14], ["one", "2026-12-26", 20]]);
  assert.equal(await recordDailyViews([], day("2026-12-26")), 0);
});
