import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { PGlite } from "@electric-sql/pglite";

// Run repository SQL against isolated PostgreSQL, including Neon's lazy batch semantics.
const db = new PGlite();
function query(statement, params = []) {
  const execute = async client => (await client.query(statement, params)).rows;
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
  await ingest({...event, observedAt:"2026-12-04T08:00:00Z", notificationAge:"2 days ago"});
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
