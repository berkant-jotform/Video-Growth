import assert from "node:assert/strict";
import test from "node:test";
import { evidenceResultLabel, evidenceTiming, finishEvidence } from "../lib/finish-evidence.mjs";

const run = {
  sourceKind: "title", sheetName: "Spring", rowNumber: 7,
  resultEvidence: "studio_explicit", result: "winner", explicitWinnerVariant: "B",
  finishEventSource: "notification_row", finishEventText: "A/B test won",
  matchedConfidence: "revalidated_youtube_search_video_id",
  finishEventAt: "2026-12-14T13:00:00Z", finishEventOccurredAt: "2026-12-12T13:00:00Z",
  finishEventNotificationAge: "2 days ago"
};

test("sheet origin, Studio result and matching method are independent", () => {
  const evidence = finishEvidence(run);
  const facts = Object.fromEntries(evidence.facts);
  assert.equal(facts.Origin, "Title sheet / Spring / Row 7");
  assert.equal(facts.Signal, "Studio notification row");
  assert.equal(facts["Match basis"], "Revalidated / YouTube search / Video ID");
  assert.equal(facts["Result confidence"], "Explicit Studio result");
  assert.match(evidence.reason, /Studio names variant B/);
  assert.equal(evidence.quote, run.finishEventText);
  assert.doesNotMatch(JSON.stringify(evidence), /%/);
});

test("never fill an unnamed winner with the share leader or saved choice", () => {
  const evidence = finishEvidence({ ...run, explicitWinnerVariant: "", highestShareVariant: "C", latestAction: "A" });
  assert.match(evidence.reason, /without naming/);
  assert.doesNotMatch(evidence.reason, /\b[ABC]\b/);
  assert.match(finishEvidence({ highestShareVariant: "C" }).reason, /alone does not establish/);
  assert.match(finishEvidence({ ...run, resultEvidence: "inferred_legacy" }).reason, /older record/);
});

test("conflicting reports take priority over any individual signal", () => {
  const disputed = { ...run, evidenceDisputed: true, queueStatus: "action_conflict", latestAction: "C" };
  const evidence = finishEvidence(disputed);
  assert.equal(evidence.warning, true);
  assert.equal(evidenceResultLabel(disputed), "Conflicting results");
  assert.match(evidence.reason, /unresolved/);
  assert.doesNotMatch(evidence.reason, /winner|\b[ABC]\b/);
  assert.equal(Object.fromEntries(evidence.facts)["Result confidence"], "Unresolved");
});

test("saved actions conflict with the actual recorded source", () => {
  for (const [resultEvidence, source] of [["studio_explicit", "Studio"], ["sheet_explicit", "Sheet"]]) {
    const evidence = finishEvidence({ ...run, resultEvidence, latestAction: "C", queueStatus: "action_conflict" });
    assert.ok(evidence.reason.includes(`Saved decision: C. ${source} winner B.`));
  }
});

test("observation, estimate and sheet date stay separate; no synthetic deadlines", () => {
  const labels = (item) => evidenceTiming(item).map(([label]) => label);
  assert.deepEqual(labels({ ...run, finishDate: "2026-12-13" }), ["Sheet finish", "Estimated Studio finish", "Observed by detector"]);
  assert.deepEqual(labels({ ...run, finishEventNotificationAge: "" }), ["Studio finish", "Observed by detector"]);
  assert.deepEqual(labels({ ...run, finishEventOccurredAt: "", effectiveFinishDate: "2026-12-15" }), ["Observed by detector"]);
  assert.deepEqual(labels({ ...run, finishEventAt: "bad", finishEventOccurredAt: "bad", finishDate: "1899-12-30" }), []);
});

test("metadata is not a finish or a winner; discarded signals supply no evidence", () => {
  const metadata = { finishEventSource: "metadata", finishEventAt: run.finishEventAt,
    finishEventOccurredAt: run.finishEventOccurredAt, finishEventOutcome: "applied_c" };
  assert.match(finishEvidence(metadata).reason, /Variant C.*does not establish/);
  assert.deepEqual(evidenceTiming(metadata).map(([label]) => label), ["Observed by detector"]);
  const invalid = { ...run, finishEventValid: false, resultEvidence: "sheet_explicit" };
  assert.deepEqual(evidenceTiming(invalid), []);
  assert.doesNotMatch(JSON.stringify(finishEvidence(invalid)), /notification|test won|Video ID/);
});

test("unmatched and registry records do not invent sheet rows or matches", () => {
  const unmatched = finishEvidence({ ...run, unregistered: true, rowNumber: 0 });
  assert.equal(Object.fromEntries(unmatched.facts)["Match basis"], "No unique match");
  assert.match(Object.fromEntries(finishEvidence({ sourceKind: "app_registry" }).facts).Origin, /Studio only/);
  assert.doesNotMatch(JSON.stringify(finishEvidence({})), /undefined|matched|Row 0/);
});
