import {test} from "node:test";
import assert from "node:assert/strict";
import {scanEntry,studioEntry,staleScan} from "../lib/check-activity.mjs";
import {runFinishCheckWorkflow} from "../lib/finish-check-workflow.mjs";

const time = Date.parse("2027-01-01T00:04:00Z");
const at = minutes => new Date(time-minutes*60000).toISOString();
test("a long scan is recoverable only when its progress also stalls, across year rollover",()=>{
  const s={startedAt:at(17),status:"running",progress:{updatedAt:at(1)}};
  assert.equal(staleScan(s,time),false);
  assert.equal(staleScan(s,time+5*60000),true);
  assert.equal(staleScan({...s,status:"ok"},time+7*86400000),false);
});

test("activity never exports provider strings or unrelated raw workbook context",()=>{
  const entry=scanEntry({status:"failed",progress:{counts:{scope:{channels:["Apps"],testType:"title"},sourceHealth:["SECRET"]}},
    summary:{error:"Not publicly readable: SECRET"},warnings:["test SECRET"]});
  assert.equal(entry.state,"failed");
  assert.deepEqual(entry.channels,["Apps"]);
  assert.ok(entry.issues.some(i=>i.href==="/settings"));
  assert.ok(!JSON.stringify(entry).includes("SECRET"));
  assert.equal(scanEntry({status:"ok",warnings:["new unrecognized warning"]}).state,"partial");
});
test("activity validates old proof at completion, not today, and distinguishes lost deliveries",()=>{
  const row={scanId:"s",jobId:"a",readVerified:true,expectedChannelId:"UC123",observedChannelId:"UC123",
    channel:"Apps",status:"checked",committed:true,readMethod:"rows",checkedAt:at(1),accepted:1,candidates:1};
  const job={jobId:"a",status:"completed",requestedAt:at(2),completedAt:at(0),channels:["Apps"],result:{scanId:"s",coverage:[row]}};
  assert.equal(studioEntry(job).state,"complete");
  assert.equal(studioEntry({...job,result:{}}).state,"partial");
  assert.equal(studioEntry({...job,result:{...job.result,coverage:[{...row,deferred:1}]}}).issues[0].title,"Delivery pending");
  assert.equal(studioEntry({...job,passive:true,receipts:[{...row,jobId:""}]}).state,"complete");
});
test("a later dashboard read cannot hide a partial sheet refresh",async()=>{
  let finish;
  const studio=new Promise(resolve=>{finish=resolve});
  const {operation}=await runFinishCheckWorkflow({checkSignals:()=>studio,refreshQueue:async mark=>{
    mark();finish({ok:true});return {ok:true,payload:{warnings:["partial"]}};
  },refreshDashboard:async()=>({ok:true})});
  assert.equal(operation.warnings,1);
  assert.match(operation.message,/Activity/);
});
