import test from "node:test";
import assert from "node:assert/strict";
import { auditSamples,compareAudit } from "../lib/studio-audit.mjs";
import { channelReceipts,scanWitnesses } from "../extension/reliability-core.js";

const HOUR = 3600000;
const start = Date.parse("2026-12-24T08:00:00Z");
const at = n => new Date(start+n*HOUR).toISOString();
const period = {started_at:at(0),ends_at:at(504)};
const id = "UC12345678901234567890Ab";
const title = "AI in Sheets: Tutorial";
const text = "A/B test performed well for all "+title+": Results with very similar performance";
const observed = {text,age:"1 hour ago"};
function scan(readMethod="rows") {
  const scope = {testType:"all",channels:["Jotform"]};
  const options = {scope,scanId:"scan",watcherTabs:[{label:"Jotform",url:"https://studio.youtube.com/channel/"+id}]};
  const tabs = [{ok:true,captureVerified:true,expectedChannelId:id,diagnostics:{readMethod,channelId:id,
    checkedAt:at(0),witness:{readable:true,truncated:false,items:[observed]}}}];
  return {...options,receipts:channelReceipts(tabs,options),witnesses:scanWitnesses(tabs,options)};
}
const event = {channel_id:id,observed_at:at(0),created_at:at(0),test_id:"one",processing_status:"matched",
  raw_text:"New notification. Title "+text+". 1 hour ago",notification_age:"1 hour ago"};
const samples = auditSamples(scan(),start);
const compare = (events=[],hours=3,reads=samples)=>compareAudit(period,reads,events,start+hours*HOUR);

test("real extension receipt and separate witness compare without trusting primary parser",()=>{
  assert.equal(samples[0].verified,true);
  assert.equal(compare([event]).totals.linked,1);
  const missed = auditSamples(scan("unread"),start);
  assert.equal(missed[0].verified,false);
  assert.equal(compare([],1,missed).totals.pending,1);
  assert.equal(compare([],2,missed).examples[0].title,title);
  const recovered = compare([{...event,created_at:at(2.5)}],3,missed);
  assert.equal(recovered.totals.lateArrivals,1);
  assert.equal(recovered.channels[0].verifiedHours,0);
  assert.equal(recovered.channels[0].stale,true);
});

test("wrong account, scoped, stale, conflicting, duplicate receipts cannot certify a read",()=>{
  const s = scan();
  for(const patch of [{scope:{testType:"title"}},{scanId:"other"},{cancelled:true},{status:"failed"},{receipts:[...s.receipts,...s.receipts]}])
    assert.deepEqual(auditSamples({...s,...patch},start),[]);
  for(const patch of [{identityConflict:true},{observedChannelId:id.toLowerCase()}]) {
    const [r] = auditSamples({...s,receipts:[{...s.receipts[0],...patch}]},start);
    assert.equal(r.verified,false);
    assert.equal(r.items.length,0);
  }
  assert.deepEqual(auditSamples(s,start+3*HOUR),[]);
  assert.equal(compare([{...event,channel_id:id.toLowerCase()}]).totals.missing,1);
  assert.equal(compare([{...event,raw_text:text.replace(title,"Tutorial")}]).totals.missing,1);
});

test("noise and clipped observations cannot create green checks",()=>{
  const s = scan();
  s.witnesses[0].items.push({text:"private note"},{text:"A/B test won Unconfirmed: The test completed with no winner"});
  const [r] = auditSamples(s,start);
  assert.equal(r.verified,false);
  assert.deepEqual(r.items,[{title,outcome:"same",age:"1 hour ago"}]);
  assert.equal(compare([],5,[{...r,items:[]}]).totals.seen,0);
});

test("separate new from historic, ambiguous, ignored and unlinked; no double credit",()=>{
  const next = {...samples[0],at:at(1),items:[{...samples[0].items[0],age:"2 hours ago"}]};
  const reads = [...samples,...samples,next];
  const real = compare([{...event,created_at:at(-1)}],5,reads);
  assert.equal(real.totals.previouslyLinked,1);
  assert.equal(real.totals.seen,1);
  assert.equal(real.channels[0].verifiedHours,2);
  assert.equal(real.channels[0].expectedHours,6);
  assert.equal(compare([{...event,processing_status:"unmatched"}]).totals.unlinked,1);
  assert.equal(compare([{...event,processing_status:"ignored"}]).totals.excluded,1);
  assert.equal(compare([{...event,notification_age:""}]).totals.uncertain,1);
  assert.equal(compare([event,{...event,test_id:"two"}]).totals.uncertain,1);
  assert.equal(compare([event],12,[...reads,{...samples[0],at:at(9)}]).totals.missing,1);
});

test("21 day clock spans year boundaries and has a final grace interval",()=>{
  assert.equal(compareAudit(null).state,"waiting");
  assert.equal(compare([],503).day,21);
  assert.equal(compare([],504).state,"settling");
  assert.equal(compare([],506).state,"complete");
  assert.equal(compare([],506).channels[0].expectedHours,504);
});
