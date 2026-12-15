import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repairCommand } from "../scripts/finish-repair.mjs";
import { isolatedRepairCopy } from "../scripts/finish-repair-copy.mjs";
import {
  snapshotFinishRepairs, previewFinishRepairs, rehearseFinishRepairs,
  applyFinishRepairs, rollbackFinishRepairs
} from "../lib/finish-repair.js";

const channel = "UC0123456789012345678901";
const picker = "UqmjcMjaH08";
const birth = "dLqYabkbM6U";
const title = "How to Add a Date Picker to Your Form";
const wrong = "How to Add a Birth Date Picker Widget to Your Form";
const eventId = "picker-bell";
const run = id => "run-" + id;

async function seed(sql) {
  for (const [id,video,name,choice] of [["picker",picker,title,"B"], ["birth",birth,wrong,"A"]]) {
    await sql`INSERT INTO logical_tests(test_id,primary_test_run_id,video_id,test_type)
      VALUES (${id},${run(id)},${video},'title')`;
    await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,youtube_channel_id,source_kind,
        spreadsheet_id,sheet_name,row_number,test_type,status,start_date,finish_date,
        video_title,options,option_fingerprint,current_youtube_title)
      VALUES(${run(id)},${id},${video},${channel},'title','sheet','Apps',1,'title','running',
        '2026-11-10','2026-11-25',${name},${JSON.stringify({A:name,B:name+" alternate"})}::jsonb,
        ${"variants-" + id},'New name')`;
    await sql`INSERT INTO test_source_links(test_run_id,test_id) VALUES(${run(id)},${id})`;
    await sql`INSERT INTO test_identity_aliases(alias_id,test_id,alias_type,alias_value)
      VALUES(${id},${id},'video',${video})`;
    await sql`INSERT INTO test_actions(action_id,test_id,test_run_id,action,actor_name,note,metadata)
      VALUES(${"choice-"+id},${id},${run(id)},${choice},'reviewer',${"note-"+id},
        ${JSON.stringify({undoHash:"protected-"+id})}::jsonb)`;
  }
  const payload = {evidenceVideoId:picker, videoId:picker, explicitTestType:"title", channelId:channel,
    optionFingerprint:"variants-picker", occurrencePrecision:"exact"};
  await sql`INSERT INTO finish_events(event_id,event_hash,test_id,test_run_id,source,raw_text,processing_status,
      matched_confidence,video_id,channel_id,occurred_at,observed_at,payload)
    VALUES(${eventId},'hash','birth','run-birth','notification_row',
      ${"A/B test performed well for all " + title + ": Results with very similar performance."},
      'matched','title_channel_id',${picker},${channel},'2026-11-24T10:00Z','2026-11-25T10:00Z',
      ${JSON.stringify(payload)}::jsonb)`;
  await sql`INSERT INTO alert_outbox(kind,item_key,method,destination,status)
    VALUES ('immediate',${"event:"+eventId},'email','test-destination','sent')`;
}

async function prepare(sql, repairId) {
  const backup = await snapshotFinishRepairs(sql);
  const plan = previewFinishRepairs(backup, repairId, [eventId]);
  const input = {plan,backup,approved:[eventId],confirm:"apply:"+plan.checksum};
  const copy = await isolatedRepairCopy(backup);
  try {
    input.rehearsal = await rehearseFinishRepairs(copy.sql,input);
  } finally { await copy.close(); }
  return input;
}

const reverse = (sql,input) => rollbackFinishRepairs(sql,{...input,confirm:"rollback:"+input.plan.checksum});
const status = async promise => (await promise)[0].status;
const choices = sql => sql`SELECT DISTINCT ON (t.test_run_id) t.test_run_id,a.action_id,a.action,a.note,
    t.options->>a.action AS meaning,a.test_run_id AS undo_run,a.metadata->>'undoHash' AS undo_hash
  FROM test_runs t JOIN test_actions a ON TRUE JOIN test_runs s ON s.test_run_id=a.test_run_id
  WHERE COALESCE(t.test_id,t.test_run_id)=COALESCE(a.test_id,s.test_id,a.test_run_id) AND a.undone_at IS NULL
  ORDER BY t.test_run_id,a.created_at DESC,a.action_id DESC`;

test("Date Picker: isolated restore, redirect, late edits and idempotent rollback preserve decisions", async t => {
  const {sql,close} = await isolatedRepairCopy();
  t.after(close);
  await seed(sql);
  const input = await prepare(sql,"repair-picker");
  await assert.rejects(rehearseFinishRepairs({},input), /isolated copy/);
  const [item] = input.plan.cases;
  assert.equal(item.kind,"redirect");
  assert.equal(item.after.test_id,"picker");
  const before = await choices(sql);
  assert.deepEqual(before.map(a => a.meaning),[wrong,title+" alternate"]);
  assert.deepEqual(item.protectedDecisions.effective.map(d => d.shownVariant),before.map(a => a.meaning));
  await assert.rejects(applyFinishRepairs(sql,{...input,rehearsal:null}), /rehearse/);
  await assert.rejects(applyFinishRepairs(sql,{...input,confirm:"apply"}), /Confirm/);
  const tampered = structuredClone(input.backup);
  tampered.tables.test_actions[0].note = "forged";
  await assert.rejects(applyFinishRepairs(sql,{...input,backup:tampered}),/checksum/);
  assert.equal(await status(applyFinishRepairs(sql,input)), "applied");
  assert.equal(await status(applyFinishRepairs(sql,input)), "already_applied");
  assert.deepEqual(await choices(sql),before);
  assert.equal((await sql`SELECT test_id FROM effective_finish_events`)[0].test_id,"picker");
  assert.equal((await sql`SELECT test_id FROM finish_events`)[0].test_id,"birth");
  await sql`INSERT INTO test_actions(action_id,test_id,test_run_id,action,actor_name,metadata)
    VALUES ('later','picker','run-picker','A','reviewer','{"undoHash":"later-hash"}')`;
  await sql`UPDATE test_actions SET undone_at=now(),undone_by='reviewer' WHERE action_id='choice-birth'`;
  await sql`UPDATE test_runs SET row_number=17,updated_at=now() WHERE test_id='birth'`;
  await sql`INSERT INTO finish_events(event_id,event_hash,source) VALUES('independent','independent','studio_bell')`;
  const late = await snapshotFinishRepairs(sql);
  const effective = await choices(sql);
  assert.deepEqual(effective.map(a => [a.action_id,a.undo_run,a.undo_hash]),[["later","run-picker","later-hash"]]);
  assert.equal(await status(reverse(sql,input)), "reversed");
  assert.equal(await status(reverse(sql,input)), "already_reversed");
  assert.equal(await status(applyFinishRepairs(sql,input)), "already_reversed");
  const after = await snapshotFinishRepairs(sql);
  for (const table of Object.keys(late.tables).filter(name => !name.startsWith("finish_repair") && name !== "finish_link_repairs")) {
    assert.deepEqual(after.tables[table],late.tables[table],table);
  }
  assert.deepEqual(await choices(sql),effective);
  assert.deepEqual(after.tables.finish_repair_audit.map(a=>a.operation),["apply","rollback"]);
  assert.deepEqual(await sql`SELECT test_id,repair_history FROM effective_finish_events WHERE NOT repair_history`,
    [{test_id:null,repair_history:false}]);
  assert.deepEqual(after.tables.alert_outbox,input.backup.tables.alert_outbox);
  assert.deepEqual(after.tables.alert_cases.map(c => c.case_id).sort(),
    [...input.backup.tables.alert_cases.map(c => c.case_id),"event:independent"].sort());
});

test("manual, fuzzy, conflicting and ambiguous cases cannot redirect or move actions", async t => {
  const {sql,close} = await isolatedRepairCopy();
  t.after(close);
  await seed(sql);
  const state = async () => previewFinishRepairs(await snapshotFinishRepairs(sql),"guard-test").cases[0];
  await sql`UPDATE finish_events SET matched_confidence='manual'`;
  assert.equal((await state()).kind,"blocked");
  await sql`UPDATE finish_events SET matched_confidence='video_id',payload=payload || '{"youtubeResolution":{"source":"youtube_search"}}'`;
  assert.equal((await state()).kind,"possible");
  await sql`UPDATE finish_events SET payload=payload - 'youtubeResolution'`;
  await sql`UPDATE test_runs SET finish_date='2026-11-19' WHERE test_id='picker'`;
  assert.equal((await state()).kind,"detach");
  await sql`UPDATE test_runs SET finish_date='2026-11-25' WHERE test_id='picker'`;
  await sql`UPDATE test_actions SET test_id='birth' WHERE action_id='choice-picker'`;
  assert.equal((await state()).reason,"moving_decision");
  await sql`UPDATE test_actions SET test_id='picker' WHERE action_id='choice-picker'`;
  await sql`INSERT INTO review_resolutions(resolution_id,target_type,target_id,action,undone_at)
    VALUES ('manual','finish_event',${eventId},'match',now())`;
  assert.equal((await state()).reason,"manual_resolution");
});

test("a competing attempt inserted after preview invalidates redirect and a stale copy fails before rehearsal", async t => {
  const {sql,close} = await isolatedRepairCopy();
  t.after(close);
  await seed(sql);
  const input = await prepare(sql,"new-attempt");
  await sql`INSERT INTO test_runs(test_run_id,test_id,video_id,youtube_channel_id,source_kind,
    spreadsheet_id,sheet_name,row_number,test_type,status,start_date,finish_date)
    VALUES('retest','retest',${picker},${channel},'title','other','Apps',8,'title','running',
      '2026-11-22','2026-11-26')`;
  await assert.rejects(rehearseFinishRepairs(sql,input), /differs from backup/);
  assert.equal(await status(applyFinishRepairs(sql,input)), "stale");
  assert.equal((await sql`SELECT * FROM finish_link_repairs`).length,0);
  const replacement = previewFinishRepairs(await snapshotFinishRepairs(sql),"new-attempt-2");
  assert.equal(replacement.cases[0].kind,"detach");
  assert.equal(replacement.cases[0].after.test_run_id,"");
});

test("stale plan skips edits; unresolved attempt detaches, later raw or overlay changes block reversal", async t => {
  const {sql,close} = await isolatedRepairCopy();
  t.after(close);
  await seed(sql);
  await sql`UPDATE test_runs SET possible_retest=true WHERE test_id='picker'`;
  const stale = await prepare(sql,"repair-stale");
  assert.equal(stale.plan.cases[0].kind,"detach");
  await sql`UPDATE test_actions SET note='later' WHERE action_id='choice-picker'`;
  assert.equal(await status(applyFinishRepairs(sql,stale)),"stale");
  assert.equal((await sql`SELECT * FROM finish_link_repairs`).length,0);
  const fresh = await prepare(sql,"repair-fresh");
  assert.equal(await status(applyFinishRepairs(sql,fresh)),"applied");
  assert.deepEqual(await sql`SELECT test_id,test_run_id,processing_status FROM effective_finish_events`,
    [{test_id:"",test_run_id:"",processing_status:"possible"}]);
  await sql`UPDATE finish_link_repairs SET applied_at=applied_at+interval '1 second'`;
  assert.equal(await status(reverse(sql,fresh)),"conflict");
  assert.equal((await sql`SELECT repair_kind FROM effective_finish_events`)[0].repair_kind,null);
  await sql`UPDATE finish_link_repairs SET applied_at=applied_at-interval '1 second'`;
  await sql`UPDATE finish_events SET matched_confidence='manual',updated_at=now()`;
  assert.equal(await status(reverse(sql,fresh)),"conflict");
  assert.equal((await sql`SELECT matched_confidence FROM effective_finish_events`)[0].matched_confidence,"manual");
});

test("private command: no default connection, explicit approvals, checked restore, late case action", async t => {
  const temp = await mkdtemp(join(tmpdir(),"repair-fixture-"));
  t.after(() => rm(temp,{recursive:true,force:true}));
  const dir = join(temp,"private");
  const {sql,close} = await isolatedRepairCopy();
  t.after(close);
  await seed(sql);
  const connect = () => sql;
  const offline = () => assert.fail("offline commands cannot connect");
  await repairCommand(["snapshot",dir],connect);
  await assert.rejects(repairCommand(["snapshot",dir],offline), /EEXIST/);
  const result = await repairCommand(["preview",dir,eventId],offline);
  assert.equal(result.cases,1);
  assert.equal((await stat(dir)).mode & 0o777,0o700);
  for (const file of ["backup.json","preview.json"]) assert.equal((await stat(join(dir,file))).mode & 0o777,0o600);
  const proof = await repairCommand(["rehearse",dir,eventId],offline);
  assert.equal(JSON.parse(await readFile(join(dir,proof.file))).report.count,1);
  await assert.rejects(repairCommand(["apply",dir,"bad",eventId],offline), /Confirmation/);
  const apply = await repairCommand(["apply",dir,"apply:"+result.checksum,eventId],connect);
  assert.deepEqual(apply.counts,{applied:1});
  await sql`INSERT INTO finish_case_actions(resolution_id,operation_id,event_id,case_id,revision,actor_name,action,previous,correction)
    VALUES ('id','op',${eventId},${"event:"+eventId},1,'reviewer','already_handled','{}','{}')`;
  const rollback = await repairCommand(["rollback",dir,"rollback:"+result.checksum,eventId],connect);
  assert.deepEqual(rollback.counts,{conflict:1});
  assert.equal((await sql`SELECT * FROM finish_link_repairs`).length,1);
});
