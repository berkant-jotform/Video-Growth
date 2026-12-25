import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { PGlite } from "@electric-sql/pglite";

// Run repository SQL against isolated PostgreSQL, including Neon's lazy batch semantics.
const db = new PGlite();
let observedQueries;
function query(statement, params = []) {
  const execute = async client => {
    observedQueries?.push(statement);
    return (await client.query(statement, params)).rows;
  };
  execute.then = (ok, fail) => execute(db).then(ok, fail);
  return execute;
}
function sql(strings, ...params) {
  return query(strings.reduce((s, part, i) => s + "$" + i + part), params);
}
sql.query = query;
sql.transaction = statements => db.transaction(async tx => {
  const results = [];
  for (const stmt of typeof statements === "function" ? statements(sql) : statements) results.push(await stmt(tx));
  return results;
});
process.env.DATABASE_URL = "memory-only";
globalThis.pgTestClient = sql;
registerHooks({resolve(spec, context, next) {
  if (spec === "@neondatabase/serverless") return {shortCircuit: true,
    url: "data:text/javascript,export const neon=()=>globalThis.pgTestClient"};
  if (spec.startsWith("@/")) spec = new URL("../" + spec.slice(2), import.meta.url).href;
  return next(spec, context);
}});
const repo = await import("../lib/repository.js");
const { queueStamp } = await import("../lib/queue-stamp.js");
const event = {
  channel: "Jotform", channelId: "UC0123456789012345678901", videoId: "abc12345678",
  source: "notification_row", notificationId: "native:17", observedAt: "2026-12-03T08:00:00Z",
  notificationAge: "1 day ago",
  rawText: "A/B test performed well for all Creating forms with Claude: Results with very similar performance"
};
test.after(() => db.close());

test("report wins over a replayed views bell in both orders, including after review", async () => {
  await repo.lastScanRun();
  for (const first of [true,false]) {
    const videoId = first ? "2oiTyXJ_Wyw" : "sample00001";
    await sql`INSERT INTO logical_tests (test_id, video_id) VALUES (${videoId},${videoId})`;
    await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,
      row_number,test_type,status,channel,youtube_channel_id,video_title,start_date)
      VALUES (${videoId},${videoId},${videoId},'title','report-test',${videoId},3,'title','running',
        'AI Agents',${event.channelId},'How to Delay Instagram DM Replies','2026-06-03')`;
    const base = {videoId,channel:"AI Agents",channelId:event.channelId,explicitTestType:"title"};
    const bell = {...base, source:"notification_row",observedAt:"2026-06-18T12:00:00Z",notificationAge:"1 day ago",
      rawText:"A/B test inconclusive How to Delay Instagram DM Replies: Not enough views to determine a winner"};
    const report = {...base,source:"studio_page_status",verifiedStatusElement:true,structuredStatus:true,
      url:"https://studio.youtube.com/video/" + videoId + "/edit",observedAt:"2026-12-15T00:00:00Z",
      rawText:"Title test finished. Ran from June 3, 2026 at 4:16 PM to June 17, 2026 at 4:28 PM. Not enough impressions to declare a winner."};
    const send = async item => {
      const [res] = await repo.recordConnectorEvents({events:[item]});
      assert.equal(res.testRunId,videoId);
    };
    await send(first ? report : bell);
    const queue = async () => (await repo.listQueue()).find(r=>r.testRunId===videoId);
    assert.equal((await queue())?.inconclusiveReason,first ? "insufficient_impressions" : "insufficient_views");
    if (first) {
      await send(bell);
    } else {
      await repo.completeTestRun({testRunId:videoId,actorName:"QA",action:"NO_CLEAR"});
      const repair = {...report,testType:"title",testId:videoId,actorName:"QA"};
      await assert.rejects(repo.recordReviewedStudioReport({...repair,testId:"different-test"}));
      const saved = await repo.recordReviewedStudioReport(repair);
      assert.equal((await repo.recordReviewedStudioReport(repair)).eventId,saved.eventId);
      const [audit] = await sql`SELECT payload->>'reportProvenance' AS provenance FROM finish_events WHERE event_id=${saved.eventId}`;
      assert.equal(audit.provenance,"reviewer_supplied_transcription");
      await send({...report,notificationId:"page:real-capture"});
    }
    await send({...bell,notificationId:"native:retry:"+videoId});
    const [choice] = await sql`SELECT inconclusive_reason FROM logical_tests WHERE test_id=${videoId}`;
    assert.equal(choice.inconclusive_reason,"insufficient_impressions");
    if (first) {
      assert.equal((await queue()).reportFinishDate,"2026-06-17");
      await repo.completeTestRun({testRunId:videoId,actorName:"QA",action:"NO_CLEAR"});
    }
    assert.equal(await queue(),undefined);
    const prior = (await repo.listHistory({})).find(r=>r.testRunId===videoId);
    assert.equal(prior.action.action,"NO_CLEAR");
    assert.deepEqual(prior.watchTimeShare,{});
    assert.equal(prior.inconclusiveReason,"insufficient_impressions");
    await sql`DELETE FROM finish_events WHERE test_id=${videoId}`;
    await sql`DELETE FROM test_actions WHERE test_id=${videoId}`;
    await sql`DELETE FROM test_runs WHERE test_id=${videoId}`;
    await sql`DELETE FROM logical_tests WHERE test_id=${videoId}`;
  }
});

test("verified tabs project missing rows and corrected dates without retiring history on a partial scan", async () => {
  const { shadowedSheetRuns, unparsedSourceRows } = await import("../lib/scan-projection.js");
  const { parseSheetRecords } = await import("../lib/domain.mjs");
  await repo.lastScanRun();
  const scanId = "per-tab";
  const sourceKind = "thumbnail";
  const title = "2 - Jotform -  A/B";
  const manual = "Manuel Podo A/B";
  const tab = { sourceKind, spreadsheetId: "projection-root", externalTabId: "234522420", title,
    providerTitle: title + " ", mode: "active", recognized: true, identityVerified: true, readStatus: "fresh",
    testRows: 1, unparsedRows: unparsedSourceRows([["URL"], ["video"], [], ["unparsed"]], [{ rowNumber: 2 }]) };
  assert.deepEqual(tab.unparsedRows, [1, 4]);
  const legacy = { ...tab, externalTabId: "" };
  const archive = { ...legacy, title: manual, providerTitle: manual + " ", mode: "archive", manualComparison: true, testRows: 0 };
  const child = { ...tab, title: "YouTube A/B", providerTitle: "YouTube A/B", spreadsheetId: "projection-child",
    externalTabId: "0", testRows: 8, unparsedRows: [1] };
  const tabs = [tab, archive, child];
  const counts = { scope: { channels: [], testType: "all" }, channelFiltered: false,
    sourceReadIncomplete: true, sheetTabs: tabs };
  const progress = () => JSON.stringify({ stage: "finish_signals", counts });
  await sql`INSERT INTO scan_runs(scan_id, started_at, status, progress) VALUES
    ('per-tab-old', now()-interval '2 days','ok','{}'), (${scanId},now(),'running',${progress()}::jsonb)`;
  await repo.syncSourceInventory({ sourceKind, scanId: "per-tab-old", tabs: [legacy],
    workbookReports: [{ spreadsheetId: tab.spreadsheetId, status: "fresh" }] });
  await repo.syncSourceInventory({ sourceKind, scanId, tabs, workbookReports: [
    { spreadsheetId: tab.spreadsheetId, status: "partial" },
    { spreadsheetId: child.spreadsheetId, status: "fresh" },
    { spreadsheetId: "unrelated", status: "failed" }
  ] });
  const insert = (key, location, number, video, start, fresh = false, payload = {}, owner = key) =>
    sql`INSERT INTO test_runs(test_run_id,test_id,content_hash,video_id,source_kind,spreadsheet_id,
        sheet_name,external_tab_id,row_number,test_type,status,start_date,last_seen_scan_id,source_payload)
      VALUES (${key},${owner},${owner + "-hash"},${video},'thumbnail',${location.spreadsheetId},
        ${location.title},${location.externalTabId},${number},'thumbnail','running',${start}::date,
        ${fresh ? scanId : "per-tab-old"},${JSON.stringify(payload)}::jsonb)`;
  await insert("gone", legacy, 37, "DYOoTEDqUyk", "2020-01-01");
  await insert("comparison-copy", archive, 37, "DYOoTEDqUyk", "2020-01-01", false, {}, "gone");
  await insert("skipped-cell", tab, 4, "Skipped0001", "2020-01-02");
  await insert("incomplete-cell", tab, 5, "Missing0001", null);
  await insert("moved", tab, 6, "Moved000001", "2020-01-01");
  await insert("current", tab, 2, "Moved000001", "2020-01-01", true);
  const headers = ["URL","Thumbnail","Thumbnail B","Title","Publish Date","Organic Views",
    "Impression","Impression CTR","Watch Time","Average View Duration","Notes",
    "Test Start Date","Thumbnail A","Thumbnail B"];
  const values = [headers, ...Array.from({length:8}, (_, i) => [
    "https://youtu.be/" + (i === 0 || i === 7 ? "dgVaB2olgA4" : "ChildTest0" + i),
    "","","Title " + i,"2020-01-01","123","","","","","",
    i === 7 ? "2020-03-07" : "2020-03-06","53.9%","46.1%"
  ])];
  const parsed = parseSheetRecords({ values, sourceKind, spreadsheetId: child.spreadsheetId,
    sheetName: child.title, externalTabId: "0", today: "2020-03-07" });
  assert.equal(parsed.length, 8);
  for (const run of parsed) {
    const displayStart = run.rowNumber === 9 ? "March 7" : "March 6";
    assert.equal(run.startDate, run.rowNumber === 9 ? "2020-03-07" : "2020-03-06");
    const published = run.rowNumber % 2 ? "2020-01-01" : "";
    const oldPayload = { headers, row: run.sourcePayload.row.with(4, published).with(11, displayStart) };
    await insert("prior-" + run.rowNumber, child, run.rowNumber, run.videoId, published || null, false, oldPayload);
    await insert("fixed-" + run.rowNumber, child, run.rowNumber, run.videoId, run.startDate, true,
      { ...run.sourcePayload, displayStart });
  }
  await sql`UPDATE test_runs SET status='missing_data', troubles='[{"code":"missing_start_date"}]'
    WHERE test_run_id LIKE 'prior-%' AND start_date IS NULL`;
  await sql`UPDATE test_runs SET status='result_logged' WHERE test_run_id LIKE 'fixed-%'`;
  const hidden = async (active = "") => [...await shadowedSheetRuns(sql, active)].sort();
  const expected = ["comparison-copy", "gone", ...parsed.map(r => "prior-" + r.rowNumber)];
  assert.deepEqual(await hidden(), []);
  assert.deepEqual(await hidden(scanId), expected);
  await sql`UPDATE scan_runs SET status='ok' WHERE scan_id=${scanId}`;
  assert.deepEqual(await hidden(), expected);
  await sql`UPDATE source_tabs SET external_tab_id='different' WHERE last_seen_scan_id='per-tab-old'`;
  assert.ok(!(await hidden()).includes("gone"));
  await sql`UPDATE source_tabs SET external_tab_id='' WHERE last_seen_scan_id='per-tab-old'`;
  await sql`UPDATE test_runs SET external_tab_id='different' WHERE test_run_id='gone'`;
  assert.ok(!(await hidden()).includes("gone"));
  await sql`UPDATE test_runs SET external_tab_id='' WHERE test_run_id='gone'`;
  assert.equal((await repo.listQueue()).some(row => row.videoId === "DYOoTEDqUyk"), false);
  assert.equal((await repo.listConnectorActiveRuns()).some(row => row.videoId === "DYOoTEDqUyk"), false);
  assert.equal((await repo.listFinishSignalMatchCandidates()).some(row => row.videoId === "DYOoTEDqUyk"), false);
  assert.equal((await sql`SELECT 1 FROM test_runs WHERE last_seen_scan_id='per-tab-old'
    AND status IN ('running','missing_data')`).length, 13);

  const publish = () => sql`UPDATE scan_runs SET progress=${progress()}::jsonb WHERE scan_id=${scanId}`;
  for (const changes of [{ testRows: 2 }, { identityVerified: false }, { readStatus: "partial" },
    { readError: "unreadable" }, { unparsedRows: [37] }, { unparsedRows: undefined }, { externalTabId: "2" }]) {
    tabs[0] = { ...tab, ...changes };
    await publish();
    const result = await hidden();
    assert.ok(!result.includes("gone"), JSON.stringify(changes));
    assert.ok(result.includes("prior-2"));
  }
  tabs[0] = tab;
  tabs.push(tab);
  await publish();
  assert.ok(!(await hidden()).includes("gone"));
  tabs.pop();
  counts.channelFiltered = true;
  await publish();
  assert.ok(!(await hidden()).includes("gone"));
  counts.channelFiltered = false;
  await publish();
  await sql`INSERT INTO scan_runs(scan_id,started_at,status,progress)
    VALUES ('per-tab-filtered',now()+interval '1 minute','ok','{"counts":{"channelFiltered":true}}')`;
  await sql`UPDATE test_runs SET last_seen_scan_id='per-tab-filtered' WHERE test_run_id IN ('current','fixed-2')`;
  assert.deepEqual(await hidden(), expected);
  await sql`UPDATE test_runs SET source_payload=jsonb_set(source_payload,'{row,11}','"March 7"')
    WHERE test_run_id='prior-2'`;
  await sql`UPDATE test_runs SET start_date='2019-03-06' WHERE test_run_id='prior-5'`;
  await sql`INSERT INTO finish_events(event_id,event_hash,source,processing_status,test_run_id,test_id)
    VALUES ('protect-signal','protect-signal','studio_bell','matched','prior-4','prior-4')`;
  await sql`INSERT INTO test_actions(action_id, test_run_id, test_id, actor_name, action)
    VALUES ('protect-prior','prior-3','prior-3','Reviewer','A')`;
  assert.deepEqual(await hidden(), expected.filter(id => !["prior-2","prior-3","prior-4","prior-5"].includes(id)));
  await sql`UPDATE scan_runs SET status='failed' WHERE scan_id=${scanId}`;
  assert.deepEqual(await hidden(scanId), []);
  await db.exec(`DELETE FROM finish_events WHERE event_id='protect-signal';
    DELETE FROM test_actions WHERE action_id='protect-prior';
    DELETE FROM test_runs WHERE last_seen_scan_id IN ('per-tab','per-tab-old','per-tab-filtered');
    DELETE FROM source_tabs WHERE last_seen_scan_id IN ('per-tab','per-tab-old');
    DELETE FROM source_workbooks WHERE last_seen_scan_id='per-tab';
    DELETE FROM scan_runs WHERE scan_id IN ('per-tab','per-tab-old','per-tab-filtered')`);
});

test("independent verification starts once, never writes finish events and stops after 21 days",async()=>{
  await repo.lastScanRun();
  const {recordStudioAudit,getStudioAudit} = await import("../lib/studio-audit.js");
  const scope = {testType:"all"};
  const scan = {scanId:"probe",scope,receipts:[{channel:"Jotform",checkedAt:new Date().toISOString(),
    scope,expectedChannelId:event.channelId,observedChannelId:event.channelId,scanId:"probe",
    readMethod:"rows",readVerified:true,status:"checked",committed:true}],
    witnesses:[{channelId:event.channelId,readable:false,items:[]}]};
  await recordStudioAudit("dev",scan);
  assert.equal((await getStudioAudit()).state,"waiting");
  scan.witnesses[0].readable=true;
  scan.witnesses[0].items.push({text:event.rawText,age:"1 day ago"});
  const receipt=await recordStudioAudit("dev",scan);
  assert.equal(receipt.scanId,scan.scanId);
  assert.ok(receipt.endsAt);
  await recordStudioAudit("dev",scan);
  const report=await getStudioAudit();
  assert.equal(report.state,"running");
  assert.equal(report.totals.pending,1);
  assert.equal(report.channels[0].verifiedHours,1);
  assert.equal((await sql`SELECT 1 FROM finish_events`).length,0);
  await sql`INSERT INTO finish_events(event_id,event_hash,source,channel_id,raw_text,notification_age)
    VALUES ('audit_event','audit_hash','studio_accessibility_label',${event.channelId},${event.rawText},'1 day ago')`;
  assert.equal((await getStudioAudit()).totals.unlinked,1);
  await db.exec("UPDATE finish_events SET processing_status='matched',test_run_id='audit_run' WHERE event_id='audit_event'");
  const linked=await getStudioAudit();
  assert.equal(linked.totals.newlyLinked,1);
  assert.equal(linked.totals.linked,1);
  await db.exec("DELETE FROM finish_events WHERE event_id='audit_event'");
  await db.exec("UPDATE studio_audit_window SET started_at=NOW()-interval '22 days',ends_at=NOW()-interval '1 day'");
  scan.receipts[0].scanId=scan.scanId="another";
  await recordStudioAudit("dev",scan);
  assert.equal((await sql`SELECT 1 FROM studio_audit_reads`).length,1);
  assert.equal((await getStudioAudit()).state,"complete");
  await db.exec("TRUNCATE studio_audit_reads,studio_audit_window");
});
test("cold start repairs a missing release table despite an installed schema marker", async () => {
  await repo.lastScanRun();
  const { getStudioAudit } = await import("../lib/studio-audit.js");
  await db.exec("DROP TABLE studio_audit_releases");
  const cold = await import("../lib/db.js?missing-audit-release");
  await cold.ensureSchema();
  assert.equal((await sql`SELECT count(*)::integer AS n FROM studio_audit_releases`)[0].n, 0);
  assert.ok((await getStudioAudit()).state);
});
test("schema startup leaves a live scan intact and activity reads never claim it",async()=>{
  await repo.lastScanRun();
  await db.exec(`
    DELETE FROM detector_schema_versions;
    INSERT INTO scan_runs(scan_id,started_at,status,progress)
    VALUES('ongoing',now()-interval '20 minutes','running',jsonb_build_object('updatedAt',now()));
  `);
  const cold = await import("../lib/db.js?cold-start");
  const second = await import("../lib/db.js?second-start");
  await Promise.all([cold.ensureSchema(),second.ensureSchema()]);
  assert.equal((await repo.scanActivity()).find(e=>e.scanId==="ongoing").status,"running");
  await db.exec("DELETE FROM scan_runs WHERE scan_id='ongoing'");
});
test("Studio-only lifecycle, delivery, review, later sheet linking and aggregation", async () => {
  assert.deepEqual(await repo.listQueue(), []);
  const payload = {lastStudioScan:{scanId:"s1"}, channelReceipts:{}};
  const heartbeat = () => repo.recordConnectorHeartbeat({connectorId:"dev",payload});
  assert.equal((await heartbeat()).firstObservation, true);
  assert.equal((await heartbeat()).firstObservation, false);

  const ingest = item => repo.recordConnectorEvents({events:[item]});
  const before = await queueStamp();
  const [first] = await ingest(event);
  const accepted = await queueStamp();
  assert.notEqual(accepted,before);
  observedQueries = [];
  let replay;
  try {
    [replay] = await ingest({...event, observedAt:"2026-12-04T08:00:00Z", notificationAge:"2 days ago"});
    assert.equal(replay.processingStatus, "duplicate");
    assert.equal(replay.eventId, first.eventId);
    assert.equal(observedQueries.some(query => query.includes("decision.created_at AS reviewed_at")), false);
  } finally {
    observedQueries = undefined;
  }
  assert.equal(await queueStamp(),accepted);
  const queue = await repo.listQueue();
  assert.equal(queue.length, 1);
  const run = queue[0];
  assert.equal(run.testRunId, first.testRunId);
  assert.equal(run.sourceKind, "app_registry");
  assert.equal(run.testType, "unknown");
  assert.equal(run.result, "performed_same");
  assert.equal(run.finishEventNotificationAge, "1 day ago");
  assert.equal(repo.summarizeQueue(queue, queue).newlyFinished, 0);
  const input = {testRunId:run.testRunId, actorName:"BG", action:"A", operationId:"one"};
  const saved = await repo.completeTestRun(input);
  const afterDecision = await queueStamp();
  assert.notEqual(afterDecision,accepted);
  assert.ok(saved.undoToken);
  assert.equal((await repo.completeTestRun(input)).duplicate,true);
  await assert.rejects(repo.completeTestRun({...input, actorName:"AB", action:"B"}));
  assert.deepEqual(await repo.listQueue(), []);
  await repo.undoTestAction({...saved,actorName:"BG"});
  assert.notEqual(await queueStamp(),afterDecision);
  assert.equal((await repo.listQueue()).length,1);
  await sql`INSERT INTO logical_tests (test_id) VALUES ('sheet')`;
  await sql`INSERT INTO test_runs (test_run_id, test_id, video_id, source_kind, spreadsheet_id,
    sheet_name, row_number, test_type, status, channel, video_title, start_date)
    VALUES ('r1','sheet','abc12345678','thumbnail','workbook','Examples',5,'thumbnail','running',
      'Jotform','Creating forms with Claude','2026-11-26')`;
  assert.equal((await repo.reconcileAppManagedRunsWithSheets()).length, 1);
  const [linked] = await repo.listQueue();
  assert.equal(linked.testRunId, "r1");
  assert.equal(linked.queueStatus, "confirmed_finished");
  const metadata = [{...linked,matchedThumbnailOption:"B"}];
  assert.equal((await repo.recordAppliedChangeEvents(metadata)).length, 1);
  assert.equal((await repo.recordAppliedChangeEvents(metadata)).length, 0);
  assert.equal((await repo.listQueue())[0].result,"performed_same");
});

test("scoped heartbeat keeps other channels and resists delayed updates", async () => {
  const send = (scanId, channel, checkedAt) => {
    const receipt = {channel, checkedAt};
    return repo.recordConnectorHeartbeat({connectorId:"other",payload:{
      lastStudioScan:{scanId, receipts:[receipt]}, channelReceipts:{[channel]:receipt}
    }});
  };
  await send("a","Apps","2026-12-03T09:00:00Z");
  await send("b","Jotform","2026-12-03T09:04:00Z");
  const {status} = await send("c","Apps","2026-12-03T08:00:00Z");
  const device = status.find(r=>r.connectorId==="other");
  assert.deepEqual(device.scanHistory, []);
  const dashboard = await repo.getConnectorStatus({ includeHistory: true });
  assert.equal(dashboard.find(d => d.connectorId === "other").scanHistory.length, 3);
  assert.equal(device.payload.channelReceipts.Apps.checkedAt,"2026-12-03T09:00:00Z");
  assert.equal(device.payload.channelReceipts.Jotform.channel,"Jotform");
});

test("neither title nor thumbnail requires a sheet; review survives delivery retries", async () => {
  for (const type of ["title", "thumbnail"]) {
    const item = {...event, videoId:"other000003", explicitTestType:type, notificationId:"native:" + type};
    const ingest = scope => repo.recordConnectorEvents({events:[item], testTypeScope:scope});
    assert.equal((await ingest(type==="title" ? "thumbnail":"title"))[0].processingStatus, "ignored");
    const [first] = await ingest(type);
    const row = (await repo.listQueue()).find(r=>r.testRunId===first.testRunId);
    assert.equal(row?.testType, type);
    assert.equal(row.queueStatus, "confirmed_finished");
    await repo.completeTestRun({testRunId:first.testRunId, actorName:"BG", action:"A", operationId:"review-" + type});
    assert.equal((await ingest(type))[0].processingStatus,"duplicate");
    assert.ok(!(await repo.listQueue()).some(r=>r.testRunId===first.testRunId));
  }
});

test("concurrent tests never receive an undifferentiated finish, even after rematch", async () => {
  await sql`INSERT INTO logical_tests (test_id) VALUES ('title2'),('thumb2')`;
  await sql`INSERT INTO test_runs (test_run_id, test_id, video_id, source_kind, spreadsheet_id,
    sheet_name, row_number, test_type, status, channel, video_title, start_date)
    SELECT id,id,'other000004',kind,'book','Z',n,kind,'running','Jotform','Creating forms with Claude','2026-11-25'
    FROM (VALUES ('title2','title',1),('thumb2','thumbnail',2)) AS v(id,kind,n)`;
  const fresh = {...event,videoId:"other000004", notificationId:"native:multi"};
  const [first] = await repo.recordConnectorEvents({events:[fresh]});
  assert.equal(first.processingStatus,"unmatched");
  await repo.rematchUnmatchedFinishEvents();
  assert.ok((await repo.listUnmatchedFinishEvents()).some(e=>e.eventId===first.eventId));
  assert.ok(!(await repo.listQueue()).some(r=>r.videoId===fresh.videoId && r.queueStatus==="confirmed_finished"));
  const title = {...fresh, explicitTestType:"title", notificationId:"native:title2"};
  const [match] = await repo.recordConnectorEvents({events:[title]});
  assert.equal(match.testRunId,"title2");
  await repo.recordConnectorEvents({events:[{...title,notificationId:"native:title2-conflict",
    rawText:"A/B test won Creating forms with Claude: We updated your video to use the winner"}]});
  const disputed = (await repo.listQueue()).find(r=>r.testRunId==="title2");
  assert.equal(disputed.evidenceDisputed,true);
  assert.equal(disputed.result,"unknown");
});

test("a reviewed Studio finish follows a matching row, never replaces another decision", async () => {
  for (const existing of [false, true]) {
    const id = existing ? "merge000001" : "merge000002";
    const input = {...event,videoId:id,explicitTestType:"thumbnail",notificationId:"native:"+id};
    const [created] = await repo.recordConnectorEvents({events:[input]});
    const saved = await repo.completeTestRun({testRunId:created.testRunId, actorName:"BG", action:"B"});
    await sql`INSERT INTO logical_tests (test_id) VALUES (${id})`;
    await sql`INSERT INTO test_runs (test_run_id,test_id,video_id,source_kind,spreadsheet_id,
      sheet_name,row_number,test_type,status,channel,video_title,start_date)
      VALUES (${id},${id},${id},'thumbnail','book','Late',${existing?2:3},'thumbnail','running',
        'Jotform','Creating forms with Claude','2026-11-26')`;
    if (existing) await repo.completeTestRun({testRunId:id,actorName:"CD",action:"A"});
    const outside = await repo.reconcileAppManagedRunsWithSheets({freshRunIds:new Set(["other"])});
    assert.equal(outside.length, 0);
    const merged = await repo.reconcileAppManagedRunsWithSheets({freshRunIds:new Set([id])});
    assert.equal(merged.some(m=>m.sheetRunId===id),!existing);
    const [decision] = await sql`SELECT test_run_id FROM test_actions WHERE action_id=${saved.actionId}`;
    assert.equal(decision.test_run_id,existing ? created.testRunId : id);
    assert.ok(!(await repo.listQueue()).some(run=>run.videoId===id));
  }
});

test("a legacy reviewed bell replay stays closed after a partial scan and later age changes", async () => {
  const videoId = "hrkMU4oXRgk";
  const rawText = "A/B test performed well for all How to Add a Barcode Scanner to Your Form: Results with very similar performance.";
  const input = {...event, videoId, rawText, notificationId:"aria:demo", notificationAge:"3 weeks ago",
    observedAt:new Date(Date.now()-86400000).toISOString()};
  const [first] = await repo.recordConnectorEvents({events:[input]});
  await repo.completeTestRun({testRunId:first.testRunId, actorName:"BG", action:"B"});
  await sql`UPDATE test_runs SET test_type='title' WHERE test_run_id=${first.testRunId}`;
  // Seed a pre-upgrade duplicate without using the new ingress guard.
  await sql`INSERT INTO logical_tests (test_id) VALUES ('replayed')`;
  await sql`INSERT INTO test_runs (test_run_id,test_id,video_id,source_kind,spreadsheet_id,
      sheet_name,row_number,test_type,status,channel,video_title)
      VALUES ('duplicate','replayed',${videoId},'app_registry','','App registry',0,'unknown','needs_review',
        'Jotform','How to Add a Barcode Scanner to Your Form')`;
  await sql`INSERT INTO finish_events(event_id,event_hash,source,channel_id,raw_text,notification_age,
    test_id,test_run_id,processing_status,video_id)
    VALUES ('copy','hash-copy','studio_accessibility_label',${input.channelId},${rawText},
      '3 weeks ago','replayed','duplicate','matched',${videoId})`;
  assert.deepEqual(await repo.consolidateDuplicateAppManagedRuns({channels:["Apps"]}), []);
  assert.equal((await repo.consolidateDuplicateAppManagedRuns({channels:["Jotform"],testType:"thumbnail"})).length, 1);
  assert.deepEqual(await repo.consolidateDuplicateAppManagedRuns(), []);
  const [link] = await sql`SELECT e.test_run_id,e.processing_status,a.action FROM finish_events e
    JOIN test_actions a USING(test_id,test_run_id) WHERE e.event_id='copy'`;
  assert.deepEqual(link, {test_run_id:first.testRunId,processing_status:"superseded",action:"B"});
  const [again] = await repo.recordConnectorEvents({events:[{...input,observedAt:new Date().toISOString()}]});
  assert.equal(again.processingStatus,"duplicate");
  assert.equal(again.testRunId,first.testRunId);
  assert.ok(!(await repo.listQueue()).some(run=>run.videoId===videoId));
});

test("same-cell corrections supersede only incomplete copies and never erase evidence", async () => {
  const { shadowedSheetRuns } = await import("../lib/scan-projection.js");
  await sql`INSERT INTO scan_runs(scan_id,started_at,status) VALUES
    ('old-copy',now()-interval '2 days','ok'), ('new-copy',now(),'failed')`;
  await sql`INSERT INTO test_runs(test_run_id,video_id,source_kind,spreadsheet_id,sheet_name,
      row_number,test_type,start_date,status,options,troubles,last_seen_scan_id)
    VALUES ('old-incomplete','','title','W','S',55,'title','2026-11-01','missing_data',
        '{"A":"One","B":"Two"}','[{"code":"missing_video_id"}]','old-copy'),
      ('new-complete','abcd1234567','title','W','S',55,'title','2026-11-01','running',
        '{"A":"One","B":"Two"}','[]','new-copy')`;
  const hidden = async () => (await shadowedSheetRuns(sql)).has("old-incomplete");
  assert.equal(await hidden(),false);
  await sql`UPDATE scan_runs SET status='ok' WHERE scan_id='new-copy'`;
  assert.equal(await hidden(),true);
  await sql`UPDATE test_runs SET start_date='2026-11-02' WHERE test_run_id='new-complete'`;
  assert.equal(await hidden(),false);
  await sql`UPDATE test_runs SET video_id='abcd1234567',options='{"A":"One"}',
    troubles='[{"code":"missing_options"}]' WHERE test_run_id='old-incomplete'`;
  assert.equal(await hidden(),true);
  await sql`UPDATE test_runs SET options='{"A":"Different","B":"Two"}' WHERE test_run_id='new-complete'`;
  assert.equal(await hidden(),false);
  await sql`UPDATE test_runs SET options='{"A":"One","B":"Two"}',status='running' WHERE test_run_id='old-incomplete'`;
  await sql`UPDATE test_runs SET video_id='',start_date='2026-11-01',status='missing_data',options='{"A":"One","B":"Two"}',
    troubles='[{"code":"conflicting_video_ids"}]' WHERE test_run_id='new-complete'`;
  assert.equal(await hidden(),true);
  await sql`UPDATE test_runs SET finish_date='2026-11-12' WHERE test_run_id='old-incomplete'`;
  assert.equal(await hidden(),false);
  assert.equal((await sql`SELECT * FROM test_runs WHERE spreadsheet_id='W'`).length,2);
});

test("an old search-only Date Picker suggestion does not supply the card link or thumbnail",async()=>{
  const item = {...event,videoId:"dLqYabkbM6U",notificationId:"aria:picker",
    rawText:"A/B test performed well for all How to Add a Date Picker to Your Form: Results with very similar performance."};
  const [created] = await repo.recordConnectorEvents({events:[item]});
  const title = "How to Add a Birth Date Picker Widget to Your Form";
  await sql`UPDATE test_runs SET current_youtube_title=${title},current_youtube_thumbnail_url='https://fixture/wrong'
    WHERE test_run_id=${created.testRunId}`;
  await sql`UPDATE finish_events SET payload=payload || ${JSON.stringify({youtubeResolution:{
    source:"youtube_search",title,channelId:event.channelId}})}::jsonb WHERE event_id=${created.eventId}`;
  const run = (await repo.listQueue()).find(r=>r.testRunId===created.testRunId);
  assert.equal(run.queueStatus,"confirmed_finished");
  assert.equal(run.uncertainVideo,true);
  assert.deepEqual([run.videoId,run.studioUrl,run.currentYoutubeThumbnailUrl],["","",""]);
});

test("recovered dates retire only stale previous-day aliases in this scan", async () => {
  const { retireShiftedAliases } = await import("../lib/scan-projection.js");
  await sql`INSERT INTO logical_tests(test_id) VALUES ('ads-row')`;
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,
      row_number,test_type,status,start_date,last_seen_scan_id,source_payload)
    VALUES ('ads-new','ads-row','AdTest00001','title','book','Inventory',2,'title','result_logged',
        '2025-10-22','restore','{"datePrecision":{"start":"explicit"}}'),
      ('ads-older',null,'AdTest00001','title','book','Other',5,'title','running','2025-10-21','earlier','{}')`;
  await sql`INSERT INTO test_identity_aliases(alias_id,test_id,alias_type,alias_value)
    VALUES ('shifted','ads-row','video-date','video-date:AdTest00001:title:2025-10-21'),
           ('correct','ads-row','video-date','video-date:AdTest00001:title:2025-10-22')`;
  assert.equal(await retireShiftedAliases(sql,"restore"),0);
  await sql`UPDATE test_runs SET status='source_removed' WHERE test_run_id='ads-older'`;
  assert.equal(await retireShiftedAliases(sql,"unrelated"),0);
  assert.equal(await retireShiftedAliases(sql,"restore"),1);
  assert.equal(await retireShiftedAliases(sql,"restore"),0);
  assert.deepEqual(await sql`SELECT alias_id,active FROM test_identity_aliases WHERE test_id='ads-row' ORDER BY alias_id`,
    [{alias_id:"correct",active:true},{alias_id:"shifted",active:false}]);
});

test("a previously reviewed title shields only a replay, not a new test or an undone choice", async () => {
  const { historicalReplayIds } = await import("../lib/historical-replay-projection.js");
  const channel = "UC_history_fixture";
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,
    row_number,test_type,status,first_seen_at,video_title,youtube_channel_id)
    VALUES ('actual','actual-id','TitleX00001','app_registry','','',0,'title','needs_review',
      '2026-11-20','A complete title before changing it',${channel}),
      ('repeated','repeated-id','OtherX00001','app_registry','','',0,'unknown','needs_review',
      '2026-12-15','A complete title before changing it',${channel})`;
  await sql`INSERT INTO test_actions(action_id,test_run_id,test_id,actor_name,action,created_at)
    VALUES ('old-choice','actual','actual-id','Q','B','2026-11-25T12:12:00Z')`;
  await sql`INSERT INTO finish_events(event_id,event_hash,source,processing_status,test_run_id,test_id,
      channel_id,video_id,matched_confidence,raw_text,notification_age,observed_at,notification_url,payload)
    VALUES ('old-page','old-page','studio_page_status','ignored','',null,${channel},'TitleX00001',
        'filtered_noise','A/B Testing titles Results ready','','2026-11-25T10:36:00Z',
        'https://studio.youtube.com/video/TitleX00001/edit','{}'),
      ('repeat','repeat','studio_bell','matched','repeated','repeated-id',${channel},'OtherX00001',
        'search','A/B test performed well for all A complete title before changing it: Results with very similar performance.',
        '3 weeks ago','2026-12-15T07:00:00Z','','{"evidenceVideoId":"","youtubeResolution":{"source":"youtube_search","title":"Another video"}}')`;
  const hidden = async () => (await historicalReplayIds(sql,[{testRunId:"repeated"}])).has("repeated");
  assert.equal(await hidden(),true);
  await sql`UPDATE finish_events SET notification_age='1 day ago' WHERE event_id='repeat'`;
  assert.equal(await hidden(),false);
  await sql`UPDATE finish_events SET notification_age='3 weeks ago' WHERE event_id='repeat'`;
  await sql`UPDATE test_actions SET undone_at=NOW() WHERE action_id='old-choice'`;
  assert.equal(await hidden(),false);
});

test("Jotform Studio-only title finishes reach Review, close and stay closed on replay", async () => {
  const { checkJotformStudioFinish } = await import("./fixtures/jotform-studio-finish.mjs");
  await checkJotformStudioFinish(repo, sql);
});

test("unavailable Blob falls back to deduplicated authenticated previews without inline queue bytes", async () => {
  const sharp = (await import("sharp")).default;
  const { createHash } = await import("node:crypto");
  const { createPreviewStore, previewHash, readCachedPreview } = await import("../lib/preview-cache.js");
  const buffer = await sharp({ create: { width: 1280, height: 720, channels: 3, background: "red" } }).png().toBuffer();
  const imageSha256 = createHash("sha256").update(buffer).digest("hex");
  let attempts = 0;
  const store = createPreviewStore(async () => { attempts++; throw Error("access denied"); });
  const url = await store.store({ buffer, imageSha256 });
  assert.equal(await store.store({ buffer, imageSha256 }), url);
  assert.equal(attempts, 1);
  assert.equal(previewHash(url), imageSha256);
  assert.equal(previewHash(url + "&url=bad"), "");
  assert.equal(await store.persist([{ url }, { url }]), 1);
  const bytes = await readCachedPreview(imageSha256);
  const meta = await sharp(bytes).metadata();
  assert.deepEqual([meta.width, meta.height, meta.format], [640, 360, "webp"]);
  assert.equal(await readCachedPreview("../bad"), null);
});

test("historical anonymous notifications remain linked to their retired source", async () => {
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,
    row_number,test_type,status,updated_at) VALUES ('old-sheet','retired-test','Review12345','thumbnail',
    'prior','Archive',3,'thumbnail','source_removed','2026-07-10')`;
  await sql`INSERT INTO finish_events(event_id,event_hash,test_run_id,test_id,source,matched_confidence,
    raw_text,processing_status,observed_at) VALUES ('old-anonymous','old-anonymous','old-sheet','retired-test',
    'studio_bell','title','A/B test performed well for all How to Add Google Reviews to WordPress: Results with very similar performance',
    'matched','2026-06-30')`;
  await repo.revalidateMatchedFinishEvents();
  const [old] = await sql`SELECT processing_status,test_run_id FROM finish_events WHERE event_id='old-anonymous'`;
  assert.deepEqual(old, { processing_status:"matched", test_run_id:"old-sheet" });
});

test("unlinked bells navigate to the shared video only when candidate tests agree", async () => {
  const { classifyUnlinked } = await import("../lib/inbox.js");
  const { digestRows } = await import("../lib/notifications.js");
  const { studioDestination } = await import("../lib/studio-url.mjs");
  const signal = { youtubeChannelId: "UC" + "a".repeat(22), channel: "Jotform", firstObservedAt: "2026-12-10T00:00:00Z" };
  const event = { eventId: "bell", channelId: signal.youtubeChannelId, channel: signal.channel,
    source: "notification_row", observedAt: signal.firstObservedAt, notificationAge: "1 day ago",
    rawText: "A/B test inconclusive What is a Chatbot: Not enough views to determine a winner" };
  const candidate = { videoTitle: "What is a Chatbot", videoId: "krJaN6fP6uw", channel: signal.channel,
    currentYoutubeThumbnailUrl: "https://i.ytimg.com/vi/krJaN6fP6uw/mqdefault.jpg",
    youtubeChannelId: event.channelId, testType: "thumbnail", testRunId: "old", testId: "old" };
  for (const videoId of [candidate.videoId, "XgdUcA-kzrc"]) {
    const run = classifyUnlinked({ ...signal, videoId: "" }, event, [candidate,
      { ...candidate, testRunId: "other", testId: "other", videoId }], new Map());
    assert.equal(run.queueStatus, "possible_finish");
    assert.equal(run.candidateTestRunIds.length, 2);
    assert.equal(run.videoId, "");
    const expected = videoId === candidate.videoId ? "https://studio.youtube.com/video/krJaN6fP6uw/edit" :
      `https://studio.youtube.com/channel/${event.channelId}/videos`;
    assert.equal(studioDestination(run), expected);
    assert.equal(run.inspectionThumbnailUrl, videoId === candidate.videoId ? candidate.currentYoutubeThumbnailUrl : "");
    assert.equal(digestRows({ queue: [{ ...run, verificationStatus: "unresolved" }] })[0].studioUrl, expected);
  }
});

test("previous reviewer details follow the logical test, exclude undone changes and never leak free text", async () => {
  await repo.lastScanRun();
  await sql`INSERT INTO logical_tests(test_id) VALUES ('decision-copy')`;
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,
    row_number,test_type,status,channel) VALUES
    ('copy-a','decision-copy','abc12345678','title','copies','A',2,'title','source_removed','Apps'),
    ('copy-b','decision-copy','abc12345678','title','copies','B',9,'title','sheet_marked_done','Apps')`;
  await sql`INSERT INTO test_actions(action_id,test_id,test_run_id,action,actor_name,created_at,note,undone_at) VALUES
    ('prior-copy','decision-copy','copy-a','NO_CLEAR','QA','2026-01-03',${"Review reason: Not enough impressions\nPRIVATE"},null),
    ('undone-copy','decision-copy','copy-b','B','XX','2026-01-04','',now())`;
  const candidate=(await repo.listFinishSignalMatchCandidates()).find(r=>r.testRunId==="copy-b");
  assert.equal(candidate.reviewerDecision.label,"Not enough impressions");
  assert.equal(candidate.reviewerDecision.actor,"QA");
  assert.doesNotMatch(JSON.stringify(candidate),/PRIVATE/);
  await sql`DELETE FROM test_runs WHERE test_id='decision-copy'`;
  await sql`DELETE FROM logical_tests WHERE test_id='decision-copy'`;
});

test("fresh bell on a closed, undated attempt: one shared case, reviewer wins over late worker, undo and replay",async () => {
  process.env.SESSION_SECRET = crypto.randomUUID();
  const {listInbox}=await import("../lib/inbox.js");
  const {resolveCase,undoCase}=await import("../lib/case-actions.js");
  const {verifyCase}=await import("../lib/verify-case.js");
  const {buildReviewQueue}=await import("../lib/review-session.mjs");
  const {digestRows}=await import("../lib/notifications.js");
  const channelId="UC7777777777777777777777", videoId="freshCase08";
  const title="How to Add New Confirmations";
  await sql`INSERT INTO logical_tests(test_id) VALUES ('closed8')`;
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,
    row_number,test_type,status,start_date,channel,youtube_channel_id,video_title)
    VALUES ('old8','closed8',${videoId},'title','sheet8','July',3,'title','sheet_marked_done','2026-01-01','Apps',${channelId},${title})`;
  const input={events:[{...event,notificationId:"native:release8",videoId,channel:"Apps",channelId,
    rawText:"A/B test performed well for all "+title+": Results with very similar performance",
    observedAt:"2026-12-03T08:00:00.000Z",notificationAge:"1 hour ago"}]};
  const [saved]=await repo.recordConnectorEvents(input);
  assert.equal(saved.processingStatus,"unmatched");
  const inbox=await listInbox();
  const r=inbox.find(r=>r.finishEventId===saved.eventId);
  assert.equal(r.queueStatus,"possible_finish");
  assert.equal(r.verificationStatus,"unresolved");
  assert.equal(r.possibleRetest,true);
  assert.equal(buildReviewQueue(inbox).filter(i=>i.caseId===r.caseId).length,1);
  assert.equal(digestRows({queue:inbox}).filter(i=>i.caseId===r.caseId).length,1);
  assert.equal(repo.summarizeQueue(inbox,inbox).newlyFinished,0);
  const device="test-watch-8";
  const claim=()=>verifyCase({connectorId:device,action:"claim",channelIds:[channelId]},device,[channelId]);
  const {job}=await claim();
  assert.equal(job.caseId,r.caseId);
  assert.equal((await claim()).job,null);
  const complete={...job,connectorId:device,action:"complete",status:"verified"};
  await assert.rejects(verifyCase({...complete,leaseToken:"wrong"},device,[channelId]),{status:400});
  const body={operationId:crypto.randomUUID(),action:"already_handled",targetId:r.caseId,expectedRevision:r.caseRevision};
  const receipt=await resolveCase(body,"QA");
  assert.deepEqual(await resolveCase(body,"QA"),receipt);
  await assert.rejects(resolveCase({...body,operationId:crypto.randomUUID()},"Other"),{status:409});
  assert.equal((await verifyCase(complete,device,[channelId])).status,"stale");
  assert.equal((await verifyCase(complete,device,[channelId])).duplicate,true);
  await repo.rematchUnmatchedFinishEvents();
  await repo.recordConnectorEvents(input);
  const read=async()=>(await listInbox()).find(i=>i.caseId===r.caseId);
  assert.equal(await read(),undefined);
  await assert.rejects(undoCase({...receipt,actorName:"Other"}),{status:403});
  await undoCase({...receipt,actorName:"QA"});
  const restored=await read();
  assert.equal(restored.queueStatus,"possible_finish");
  assert.notEqual(restored.caseRevision,r.caseRevision);
  const edit=async action=>resolveCase({...body,action,operationId:crypto.randomUUID(),expectedRevision:(await read()).caseRevision},"QA");
  const running=await edit("still_running");
  assert.equal(await read(),undefined);
  await undoCase({...running,actorName:"QA"});
  const fresh=await edit("new_test");
  assert.equal((await read()).queueStatus,"confirmed_finished");
  await repo.resolveReviewItem({targetType:"finish_event",targetId:saved.eventId,action:"A",actorName:"QA",operationId:crypto.randomUUID()});
  await assert.rejects(undoCase({...fresh,actorName:"QA"}),{status:409});
  assert.equal(await read(),undefined);
  assert.ok((await repo.listHistory({})).some(i=>i.caseId===r.caseId && i.action.action==="NEW_TEST"));
});

test("explicit reviewer correction survives title drift and revalidation, and can be undone", async()=>{
  const {listInbox}=await import("../lib/inbox.js");
  const {resolveCase,undoCase}=await import("../lib/case-actions.js");
  const videoId="verified008",channelId="UC1111111111111111111111";
  await sql`INSERT INTO logical_tests(test_id) VALUES ('correction8')`;
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,
    row_number,test_type,status,start_date,channel,youtube_channel_id,video_title)
    VALUES ('correct8','correction8',${videoId},'title','sheet8','August',10,'title','running','2026-01-01','Apps',${channelId},'Changed title')`;
  await sql`INSERT INTO finish_events(event_id,event_hash,channel,channel_id,source,raw_text,matched_confidence,
    detected_outcome,observed_at,notification_age,payload)
    VALUES ('fix8','fix8','Apps',${channelId},'studio_bell',${event.rawText},'ambiguous',
    'no_clear','2026-12-03','1 day ago','{"videoTitle":"Creating forms with Claude"}')`;
  const get=async()=> (await listInbox()).find(r=>r.caseId==="event:fix8");
  const old=await get();
  const receipt=await resolveCase({targetId:old.caseId,expectedRevision:old.caseRevision,action:"correct",
    operationId:crypto.randomUUID(),videoId,channel:"Apps",testType:"title",testRunId:"correct8"},"QA");
  await repo.rematchUnmatchedFinishEvents();
  await repo.revalidateMatchedFinishEvents();
  const linked=await get();
  assert.equal(linked.testRunId,"correct8");
  assert.equal(linked.queueStatus,"confirmed_finished");
  await undoCase({...receipt,actorName:"QA"});
  assert.equal((await get()).queueStatus,"possible_finish");
});

test("a page status must prove target, timing and type before a possible retest can be upgraded",async()=>{
  const {evaluateVerification}=await import("../lib/verify-case.js");
  const run={verificationVideoId:event.videoId,youtubeChannelId:event.channelId,testType:"unknown",firstObservedAt:event.observedAt,
    finishEventNotificationAge:"1 hour ago",candidateTestRunIds:["old8"],possibleRetest:true,
    candidateRanges:[{testType:"title",startDate:"2026-01-01",finishDate:"",closed:true}]};
  const page={source:"studio_page_status",videoId:event.videoId,channelId:event.channelId,
    url:"https://studio.youtube.com/video/"+event.videoId+"/edit",verifiedStatusElement:true,structuredStatus:true,
    rawText:"Title test finished. Ran from 2026-11-28 06:30 UTC to 2026-12-03 06:30 UTC.",explicitTestType:"title"};
  const check=changes=>evaluateVerification(run,{...page,...changes},new Date("2026-12-04T00:00Z"));
  assert.equal(check({})?.finishDate,"2026-12-03");
  for(const change of [{channelId:"other"},{verifiedStatusElement:false},{url:"https://studio.youtube.com/"},
    {rawText:"Test running"},{explicitTestType:""},{rawText:page.rawText.replace("12-03","11-29")}]){
    assert.equal(check(change),null);
  }
});

test("a scan YouTube did not answer keeps the last known title and thumbnail", async () => {
  const { parseSheetRecords } = await import("../lib/domain.mjs");
  const scan = async (scanId, title, troubles = []) => {
    const [record] = parseSheetRecords({ values: [["Video URL", "Title A", "Title B", "Start Date"],
      ["https://youtu.be/quotaVideo1", "One", "Two", "2026-12-01"]], sourceKind: "title", spreadsheetId: "quota",
      sheetName: "Quota", externalTabId: "7", today: "2026-12-05" });
    await repo.upsertScannedRuns({ scanId, records: [{ ...record, troubles, currentYoutubeTitle: title,
      currentYoutubeThumbnailUrl: title && "https://i.ytimg.com/" + title }] });
    const [row] = await sql`SELECT current_youtube_title title, current_youtube_thumbnail_url image, last_seen_scan_id scan
      FROM test_runs WHERE video_id='quotaVideo1'`;
    return row;
  };
  await scan("answered", "One");
  assert.deepEqual(await scan("quota", "", [{ code: "youtube_check_failed" }]),
    { title: "One", image: "https://i.ytimg.com/One", scan: "quota" });
  assert.equal((await scan("deleted", "", [{ code: "youtube_video_unavailable" }])).title, "");
});

test("watch-time shares read from Studio's report reach review by title, even for a report stored earlier", async () => {
  const { listInbox } = await import("../lib/inbox.js");
  const channelId = "UCshareReport0000000000A", videoId = "shareRepor1";
  await sql`INSERT INTO logical_tests(test_id) VALUES ('shares')`;
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,source_kind,spreadsheet_id,sheet_name,row_number,test_type,
    status,start_date,channel,youtube_channel_id,options) VALUES ('shares','shares',${videoId},'title','shares','S',2,'title',
    'running','2026-06-03','Apps',${channelId},'{"A":"First title","B":"Second title"}')`;
  const report = reportShares => repo.recordConnectorEvents({ events: [{ source: "studio_page_status", structuredStatus: true,
    verifiedStatusElement: true, explicitTestType: "title", videoId, channelId, channel: "Apps", observedAt: "2026-06-18T00:00:00Z",
    url: "https://studio.youtube.com/video/" + videoId + "/edit",
    rawText: "title test finished. Ran from June 3, 2026 to June 17, 2026. No clear winner.", reportShares }] });
  const review = async () => (await listInbox()).find(run => run.testRunId === "shares");
  await report([{ title: "First title", share: 0.4 }, { title: "Second title", share: 5 }]);
  assert.deepEqual((await review()).watchTimeShare, {});
  await report([{ title: "Second title", share: 0.6 }, { title: "First title", share: 0.4 }]);
  let run = await review();
  assert.equal(run.queueStatus, "confirmed_finished");
  assert.deepEqual([run.watchTimeShare, run.sharesFromStudio], [{ A: 0.4, B: 0.6 }, true]);
  await sql`UPDATE test_runs SET watch_time_share='{"A":0.41,"B":0.59}' WHERE test_run_id='shares'`;
  run = await review();
  assert.deepEqual([run.watchTimeShare, run.sharesFromStudio], [{ A: 0.41, B: 0.59 }, undefined]);
});

test("the sheet copy fills only result cells that were empty in the latest scan", async () => {
  const payload = (headers, row) => JSON.stringify({ headers, row });
  const headers = ["Video URL", "Title A", "Title B", "Test Start Date", "Test Finish Date", "A - Watch-Time Share", "B - Watch-Time Share", "Done"];
  await sql`INSERT INTO test_runs(test_run_id,test_id,source_kind,spreadsheet_id,sheet_name,row_number,test_type,status,source_payload)
    VALUES ('cells','shares','title','cells','S',9,'title','running',${payload(headers, ["u", "a", "b", "2026-12-01", "2026-12-14", "", ""])}::jsonb)`;
  assert.deepEqual((await repo.getTestRun("cells")).emptyResultColumns, { A: 5, B: 6 });
  await sql`UPDATE test_runs SET source_payload='{}' WHERE test_run_id='cells'`;
  assert.deepEqual((await repo.getTestRun("cells")).emptyResultColumns, {});
});

test("only tests between two and three weeks old without a Studio signal are due", async () => {
  const run = (testRunId, startDate, videoId = "v") => ({ testRunId, startDate, videoId });
  await sql`INSERT INTO finish_events(event_id,event_hash,test_run_id,source,processing_status) VALUES
    ('due-e','due-e','told','studio_page_status','matched'),('due-m','due-m','older','metadata','matched')`;
  const due = await repo.listDueRuns([run("older", "2026-12-04"), run("newer", "2026-12-11"), run("told", "2026-12-10"),
    run("young", "2026-12-12"), run("old", "2026-12-03"), run("undated", ""), run("no-video", "2026-12-10", "")], new Date("2026-12-25T09:00:00Z"));
  assert.deepEqual(due.map(item => item.testRunId), ["newer", "older"]);
});
