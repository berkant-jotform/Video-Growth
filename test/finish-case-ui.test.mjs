import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as review from "../lib/review-session.mjs";
import * as cases from "../lib/case-review.mjs";
import { studioDestination } from "../lib/studio-url.mjs";
import { evidenceTiming, finishEvidence } from "../lib/finish-evidence.mjs";
import { filterHistoryItems } from "../lib/history-filters.mjs";
import { countNewToday, matchesFinishWindow } from "../lib/detector-dates.mjs";
import { matchesDetectorScope, notificationDelta, runFinishCheckWorkflow } from "../lib/finish-check-workflow.mjs";

const signal = {
  caseId: "event:bell", caseRevision: 90, firstObservedAt: "2026-12-10T00:00:00Z",
  verificationStatus: "pending", queueStatus: "possible_finish", testType: "title",
  channel: "Jotform", videoTitle: "Daily review", caseReason: "Two earlier tests could match.",
  youtubeChannelId: "UC" + "a".repeat(22)
};
const confirmed = { ...signal, queueStatus: "confirmed_finished", testRunId: "attempt",
  caseRevision: 4, verificationStatus: "verified", firstConfirmedAt: "2026-12-14T22:30:00Z" };

test("a case can be reviewed without an attempt and retains focus across verification", () => {
  const thumb = { ...signal, caseId: "thumbnail", testType: "thumbnail" };
  const before = review.buildReviewQueue([signal, thumb]);
  assert.deepEqual(before, [thumb, signal]);
  assert.equal(matchesDetectorScope(signal, "all", "actionable"), true);
  assert.equal(matchesDetectorScope(signal, "thumbnail", "possible_finish"), false);
  assert.equal(review.reviewResultLabel({ ...signal, result: "winner" }), "Possible finish");
  assert.equal(finishEvidence(signal).warning, true);
  const after = review.buildReviewQueue([signal, thumb, confirmed]);
  assert.deepEqual(after, [confirmed, thumb]);
  const key = review.reviewKey(signal);
  assert.equal(review.reviewCursor(after, before, key), review.reviewKey(confirmed));
  assert.deepEqual(review.retainedReviewSkips(before, after, [key]), []);
  assert.equal(review.reviewSession(after, {}, [], [signal]).handled, 0);
});

test("confirmation counts use first confirmation, not observation, replay or reappearance", async () => {
  const old = { ...confirmed, caseId: "old", firstConfirmedAt: signal.firstObservedAt };
  const before = Object.assign([signal], { revision: Date.parse("2026-12-14T22:00:00Z") });
  assert.equal(matchesFinishWindow(signal, "1", "2026-12-10"), true);
  assert.equal(countNewToday([signal, confirmed, old], "2026-12-15"), 1);
  assert.equal(countNewToday([signal, confirmed], "2026-12-10"), 0);
  const result = await runFinishCheckWorkflow({
    initialRuns: before, channels: ["Jotform"], testType: "title",
    checkSignals: async () => ({ ok: true }),
    refreshQueue: async () => ({ ok: true, runs: [confirmed, confirmed, old,
      { ...confirmed, caseId: "other", channel: "Apps" }, { ...signal, caseId: "unresolved" }] })
  });
  assert.equal(result.operation.newlyFinished, 1);
});

test("case alerts wait for verification, deduplicate retries and allow a first upgrade", () => {
  const possible = { ...signal, verificationStatus: "unresolved" };
  const alerts = (before, after) => notificationDelta(before, after, [{ enabled: true, displayName: "Me" }], "me");
  assert.equal(alerts([], [signal]).length, 0);
  assert.equal(alerts([signal], [possible, possible]).length, 1);
  assert.equal(alerts([possible], [possible]).length, 0);
  assert.equal(alerts([possible], [confirmed]).length, 1);
  assert.equal(alerts([confirmed], [{ ...confirmed, testRunId: "linked" }]).length, 0);
  assert.equal(alerts([], [{ ...confirmed, caseResolutionId: "manual" }]).length, 0);
});

test("Studio updates publish before a slow, failed preview rebuild", async () => {
  const scan = Promise.withResolvers();
  let reads = 0;
  const workflow = runFinishCheckWorkflow({
    initialRuns: [], checkSignals: async () => ({ ok: true }),
    refreshQueue: () => scan.promise, publishStudio: () => { reads++; },
    refreshDashboard: async () => ({ ok: true, runs: [confirmed] })
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 1);
  scan.resolve({ ok: false });
  assert.equal((await workflow).operation.refresh, "error");
});

test("quick actions send only this case and reuse the operation on an ambiguous retry", async () => {
  for (const action of ["already_handled", "new_test", "still_running"]) {
    const retry = { current: null }, requests = [];
    const save = () => cases.resolveFinishCase(signal, action, { videoId: "never" }, retry, async (url, init) => {
      assert.equal(url, "/api/resolutions");
      requests.push(JSON.parse(init.body));
      if (requests.length === 1) throw new Error("offline");
      return Response.json({ ok: true, resolution: { targetId: signal.caseId, action }, resolutionId: "receipt", undoToken: "undo" });
    });
    await assert.rejects(save(), /offline/);
    assert.equal((await save()).undoToken, "undo");
    assert.deepEqual(requests[0], requests[1]);
    assert.ok(requests[0].operationId);
    assert.deepEqual(requests[0], { targetType: "case", targetId: signal.caseId, action,
      operationId: requests[0].operationId, expectedRevision: 90 });
  }
});

test("save notices distinguish an accepted edit from a visible, correct attempt", () => {
  assert.match(cases.caseSaveNotice(signal, "new_test", null, [signal]), /not visible/);
  assert.match(cases.caseSaveNotice(signal, "new_test", null, [confirmed]), /needs a decision/);
  assert.match(cases.caseSaveNotice(signal, "correct", { testRunId: "different" }, [confirmed]), /not reflected/);
  assert.equal(cases.caseSaveNotice(signal, "correct", { testRunId: "attempt" }, [confirmed]), "");
  assert.match(cases.caseSaveNotice(signal, "already_handled", null, null), /Reload/);
});

test("stale revisions and wrong case receipts cannot acknowledge a save", async () => {
  const save = response => cases.resolveFinishCase(signal, "still_running", null, {}, async () => response);
  await assert.rejects(save(Response.json({}, { status: 409 })), { stale: true });
  await assert.rejects(save(Response.json({ ok: true, resolution: { targetId: "wrong" },
    undoToken: "token", resolutionId: "id" })), /verify/);
});

test("an explicit correction needs the exact video, channel, type and undecided attempt", () => {
  const target = { videoId: "abc_DEF-123", testRunId: "second", channel: "Jotform", testType: "title" };
  const options = [target, { ...target, testRunId: "old", latestActionId: "handled" },
    { ...target, testRunId: "removed", status: "source_removed" }];
  assert.deepEqual(cases.eligibleAttempts(options, target.videoId), [target]);
  assert.deepEqual(cases.caseCorrection(signal, { ...target, note: "  checked  " }, options), { ...target, note: "checked" });
  for (const patch of [{ videoId: "bad" }, { channel: "Apps" }, { testType: "unknown" }, { testRunId: "old" }]) {
    assert.throws(() => cases.caseCorrection(signal, { ...target, ...patch }, options));
  }
  assert.throws(() => cases.caseCorrection(signal, target, [{ ...target, youtubeChannelId: "different" }]));
  assert.throws(() => cases.eligibleAttempts([target, target], target.videoId));
  const item = { ...signal, resolutionId: "receipt-4", action: { action: "CORRECT" } };
  for (const search of [item.caseId, item.resolutionId, "earlier tests"]) {
    assert.deepEqual(filterHistoryItems([item], { search, action: "CORRECT" }), [item]);
  }
});

async function loadCases() {
  const require = createRequire(import.meta.url);
  const { core, presetReact } = require("next/dist/compiled/babel/bundle");
  const scope = { React, ...React, ...require("lucide-react"), ...cases, ...review, studioDestination, finishEvidence, evidenceTiming };
  async function compile(name, output = name) {
    const source = await readFile(new URL("../components/" + name + ".jsx", import.meta.url), "utf8");
    const { code } = core().transformSync(source.replace(/^import [^;]+;/gm, "").replace(/^export (default )?/gm, ""),
      { configFile: false, babelrc: false, presets: [presetReact()] });
    return vm.runInNewContext(code + "\n" + output, scope);
  }
  scope.CaseHistory = await compile("CaseHistory");
  scope.FinishEvidence = await compile("FinishEvidence");
  return compile("FinishCase", "({PossibleCard, CaseDecision, CaseFacts})");
}

test("possible finishes show the decision before collapsed history, source and correction", async () => {
  const { CaseDecision, PossibleCard, CaseFacts } = await loadCases();
  const match = { testType:"title", bestFit:true, closed:true, finishDate:"2026-06-16",
    sheetLabel:"No clear winner", variants:[], problems:[] };
  const run = { ...signal, verificationStatus:"unresolved", verificationVideoId:"XgdUcA-kzrc",
    recommendation:{ action:"Already handled", studioResult:"Not enough views" },
    candidateRanges:[{...match,bestFit:false,testType:"thumbnail"}, match] };
  const render = (Component, props) => renderToStaticMarkup(React.createElement(Component, {run:{...run,...props}}));
  const html = render(CaseDecision);
  assert.match(html,/Likely already handled.*Title test ended Jun 16, 2026.*Studio: Not enough views.*Sheet: No clear winner/);
  assert.match(html,/Why am I seeing this\?.*2 tests could match.*timing and result point to this title test.*Already handled.*<details/);
  assert.match(render(CaseFacts),/2 tests could match.*matching result.*No later test/);
  assert.match(html,/Only if there was no later test.*Still running.*Compare 2 tests.*Source and verification.*Advanced correction/);
  assert.doesNotMatch(html, /<details[^>]* open/);
  assert.match(render(PossibleCard), /Likely already handled.*2 tests could match.*Title test ended Jun 16.*No later test/);
  for (const patch of [{possibleRetest:true},{uncertainVideo:true},{verificationStatus:"pending"},
    {candidateRanges:[match,{...match,closed:false}]},{candidateRanges:[{...match,problems:["Conflict"]}]}]) {
    assert.doesNotMatch(render(CaseDecision,patch), /data-handled="true"|Likely already handled/);
    assert.doesNotMatch(render(PossibleCard,patch), /Likely already handled/);
  }
});

test("uncertainty and next step are visible without expanding a section in either layout", async () => {
  const { CaseDecision, PossibleCard } = await loadCases();
  const base = {...signal, verificationVideoId:"XgdUcA-kzrc", verificationStatus:"unresolved",
    recommendation:{ action:"Open Studio" }, candidateRanges:[] };
  for (const [patch, explanation, step] of [
    [{}, "no clear sheet match", "Verify the test"],
    [{possibleRetest:true}, "previous test is closed", "later start date"],
    [{verificationStatus:"pending"}, "without a clear match", "Wait for the check"],
    [{uncertainVideo:true}, "video is uncertain", "Find the exact video"],
    [{candidateRanges:[{closed:true}]}, "refer to a closed test", "Check for a later test"],
    [{candidateRanges:[{closed:false}]}, "no recorded completion", "still running"],
    [{candidateRanges:[{},{}]}, "2 tests on this video", "Compare test dates"],
    [{candidateRanges:[{problems:["Conflict"]}]}, "dates or results conflict", "Check the original"],
    [{evidenceDisputed:true}, "different outcomes", "Check the original"]
  ]) {
    const run = { ...base, ...patch };
    for (const [Component,board] of [[PossibleCard,false],[PossibleCard,true],[CaseDecision,false]]) {
      const markup = renderToStaticMarkup(React.createElement(Component,{run,board})).split("<details")[0];
      assert.ok(markup.includes(explanation) && markup.includes(step), explanation);
      assert.doesNotMatch(markup, /Likely already handled/);
    }
  }
});

test("both possible cards render case controls and never link a guessed video", async () => {
  const {PossibleCard} = await loadCases();
  const run = { ...signal, possibleRetest: true, videoId: "abc_DEF-123", uncertainVideo: true };
  for (const board of [true, false]) {
    const html = renderToStaticMarkup(React.createElement(PossibleCard, { run, board }));
    for (const label of ["Possible retest", signal.caseReason, "Already handled", "New test", "Still running", "Open channel"]) {
      assert.ok(html.includes(label), label);
    }
    assert.doesNotMatch(html, /\/video\/|Save decision|No clear/);
    for (const verificationVideoId of ["XgdUcA-kzrc", "krJaN6fP6uw"]) {
      const sameVideo = { ...signal, videoId: "", verificationVideoId, verificationStatus: "unresolved" };
      const card = renderToStaticMarkup(React.createElement(PossibleCard, { run: sameVideo, board }));
      assert.ok(card.includes(`href="https://studio.youtube.com/video/${verificationVideoId}/edit"`));
      assert.match(card, /Open Studio/);
      assert.match(card, /Possible finish/);
      const opened = renderToStaticMarkup(React.createElement(PossibleCard, { board, opened: true,
        run: { ...sameVideo, testType:"unknown", candidateRanges: [{},{}] } }));
      assert.match(opened, /Reopen Studio/);
      assert.match(opened, /2 tests on this video could match/);
      assert.doesNotMatch(opened, /unknown ·/);
      assert.match(opened, /data-choice="still_running"/);
      assert.equal(cases.caseOwner(sameVideo).videoId, "");
    }
  }
  assert.equal(studioDestination({ ...run, youtubeChannelId: "" }), "https://studio.youtube.com/");
});

test("inspection links reject untrusted targets and never override direct video evidence", () => {
  const possible = { ...signal, verificationVideoId: "XgdUcA-kzrc" };
  const channel = `https://studio.youtube.com/channel/${signal.youtubeChannelId}/videos`;
  assert.equal(studioDestination({ ...possible, videoId: "krJaN6fP6uw" }), "https://studio.youtube.com/video/krJaN6fP6uw/edit");
  assert.equal(studioDestination({ ...possible, uncertainVideo: true }), channel);
  assert.equal(studioDestination({ ...possible, verificationVideoId: "../bad/path" }), channel);
  assert.equal(studioDestination({ ...possible, youtubeChannelId: "" }), "https://studio.youtube.com/");
  assert.equal(studioDestination({ ...possible, queueStatus: "confirmed_finished" }), "https://studio.youtube.com/video/XgdUcA-kzrc/edit");
});
