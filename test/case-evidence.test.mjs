import test from "node:test";
import assert from "node:assert/strict";
import { caseEvidence } from "../lib/case-evidence.mjs";
import { parseStudioNotification } from "../lib/finish-events.mjs";
import { evidenceTiming } from "../lib/finish-evidence.mjs";
import { scanEntry, refreshWarning } from "../lib/check-activity.mjs";

const target = "XgdUcA-kzrc";
const signal = parseStudioNotification({
  rawText: "A/B test inconclusive Example: Not enough views to determine a winner.",
  notificationAge: "3 weeks ago", observedAt: "2026-07-13T06:00:00Z"
});
const title = { testId: "t", videoId: target, testType: "title", status: "sheet_marked_done",
  startDate: "2026-06-02", finishDate: "2026-06-16", sheetShares: { A: "no_clear_winner" },
  currentYoutubeTitle: "Example B", options: { A: "Example", B: "Example B" }, updatedAt: "2026-11-12" };
const thumb = { testId: "p", videoId:target, testType:"thumbnail", startDate: "2026-04-16",
  status: "sheet_marked_done", updatedAt: "2026-11-05", sheetShares: { A:0.6709999999999999, B:0.329 } };
const evidence = rows => caseEvidence(rows,signal,target,false);

test("a blank copy cannot replace a real start date, in either row order", () => {
  const old = { ...thumb, startDate: "", updatedAt:"2026-11-01", currentYoutubeTitle:"Old title" };
  for (const rows of [[thumb,old],[old,thumb]]) {
    const { tests, advice } = evidence([...rows,title]);
    assert.equal(tests.length,2);
    assert.equal(tests[0].startDate,thumb.startDate);
    assert.equal(tests[0].decision,null);
    assert.equal(tests[0].sheetLabel,"No explicit result");
    assert.deepEqual(tests[0].variants.map(v=>v.percent),["67.10%","32.90%"]);
    assert.equal(tests[1].sheetLabel,"No clear winner");
    assert.equal(tests[1].bestFit,true);
    assert.equal(advice.currentTitle,"Example B");
    assert.equal(advice.studioResult,"Not enough views");
    assert.equal(advice.action,"Already handled");
    assert.equal(advice.from,"2026-06-15");
    assert.equal(advice.until,"2026-06-22");
    assert.deepEqual(evidenceTiming({queueStatus:"possible_finish",recommendation:advice}),
      [["Estimated Studio window","2026-06-15 to 2026-06-22"]]);
  }
});

test("a missing year, conflicting dates, disagreeing results, partial shares and ties cannot invent a conclusion", () => {
  assert.equal(evidence([{...thumb,startDate:"2001-04-16"}]).tests[0].startDate,"");
  const partial = evidence([{...thumb,sheetShares:{ A:0, B:1, C:1.2 }}]).tests[0];
  assert.deepEqual(partial.variants.map(v=>v.percent),["0.00%","100.00%"]);
  assert.equal(partial.winner,"");
  for (const other of [
    {...title,finishDate:"2026-06-17"}, {...title,sheetShares:{A:"winner"}},
    {...title,testId:"another"}, {...thumb,status:"running"}, {...thumb,videoId:"other"},
    {...title,status:"running"}
  ]) assert.equal(evidence([title,other]).advice.action,"Open Studio");
  assert.equal(evidence([thumb]).advice.action,"Open Studio");
  assert.equal(caseEvidence([title],signal,target,true).advice.action,"Open Studio");
  assert.equal(caseEvidence([title],signal,"",false).advice.action,"Open Studio");
  assert.equal(evidence([{...title,finishDate:"2026-06-14"}]).advice.action,"Open Studio");
});

test("an explicit winner is distinguished from a reviewer choice and does not override a conflict", () => {
  const reviewerDecision = { action:"B", label:"Selected B", actor:"QA", at:"2026-06-18" };
  const row = {...title,reviewerDecision,sheetShares:{A:"winner"}};
  const {tests:[test],advice} = evidence([row]);
  assert.equal(test.sheetLabel,"Winner A");
  assert.deepEqual(test.decision,reviewerDecision);
  assert.match(test.problems.join(" "),/differs/);
  assert.equal(advice.action,"Open Studio");
});

test("activity separates preserved records from missed signals and strips raw errors", () => {
  const warnings=["1 active legacy yearless-date row has no deterministic dated twin and was left unchanged.",
    "28 missing source rows require review. Dry run only; no rows retired. SECRET"];
  const counts={dateExamples:[["Title",12]], missingByTab:[["Apps",8],["Notes",0]]};
  const {issues}=scanEntry({status:"ok",warnings,progress:{counts}});
  assert.deepEqual(issues.map(i=>i.sources),[["Title · row 12"],["Apps · 8"]]);
  assert.match(refreshWarning(warnings),/1 older date.*28 saved rows/);
  assert.doesNotMatch(JSON.stringify(issues),/SECRET/);
  assert.match(issues[1].fix,/Nothing was deleted/);
});
