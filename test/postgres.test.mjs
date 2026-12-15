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
    const merged = await repo.reconcileAppManagedRunsWithSheets();
    assert.equal(merged.some(m=>m.sheetRunId===id),!existing);
    const [decision] = await sql`SELECT test_run_id FROM test_actions WHERE action_id=${saved.actionId}`;
    assert.equal(decision.test_run_id,existing ? created.testRunId : id);
    assert.ok(!(await repo.listQueue()).some(run=>run.videoId===id));
  }
});
