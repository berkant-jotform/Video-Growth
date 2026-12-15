import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import { evidenceResultLabel, finishEvidence, resultSource } from "../lib/finish-evidence.mjs";
import { parseStudioNotification } from "../lib/finish-events.mjs";
import { reviewResultLabel } from "../lib/review-session.mjs";
import { parseShare, inferWinner } from "../lib/domain.mjs";
import {
  classifySheetResult, highestShareDescription, projectCanonicalResult, resultDisplayLabel
} from "../lib/result-semantics.mjs";
import { buildUnregisteredRuns } from "../lib/unmatched-studio-runs.mjs";

const detector = await readFile(new URL("../components/DetectorPage.jsx", import.meta.url), "utf8");
const { cardResult, sheetResultText } = vm.runInNewContext(
  detector.slice(detector.indexOf("function cardResult("), detector.indexOf("function quickActionOptions(")) +
    "\n({ cardResult, sheetResultText })",
  { evidenceResultLabel, resultSource, highestShareDescription, resultDisplayLabel }
);

const prefix = "A/B test inconclusive How to Integrate 2Checkout with Jotform: ";
const views = prefix + "Not enough views to determine a winner.";
const impressions = prefix + "Not enough impressions to declare a winner.";

test("unavailable shares are not a tie or zero; explicit zero is a measurement", () => {
  for (const missing of [null, undefined, "", "—", "–", "-", "N/A", "%"]) {
    assert.equal(parseShare(missing), null);
  }
  assert.equal(parseShare(0), 0);
  assert.equal(parseShare("0%"), 0);
  for (const unit of ["impressions", "views", "data", "traffic"]) {
    const text = "Not enough " + unit + " to declare a winner";
    const raw = "Title only A/B Test report " + text + " Option B won Now visible to all viewers — Watch time share";
    const result = projectCanonicalResult({finishEventText:raw});
    assert.equal(result.inconclusiveReason, "insufficient_" + unit);
    assert.equal(result.explicitWinnerVariant, "");
    assert.equal(inferWinner({A:parseShare(text)}, {}, [text]).inconclusiveReason, result.inconclusiveReason);
  }
  assert.equal(inferWinner({A:parseShare("Performed similarly")}, {}, ["Performed similarly"]).result, "performed_same");
});

function matched(finishEventText) {
  const event = { finishEventSource: "studio_bell", finishEventText };
  return { ...event, ...projectCanonicalResult(event), queueStatus: "confirmed_finished" };
}

test("Studio insufficiency survives parsing and projection into matched and unmatched Detector badges", () => {
  for (const [rawText, unit] of [
    [views, "views"], [impressions, "impressions"],
    [prefix + "Not enough data to determine a winner 2 days ago", "data"],
    [prefix + "Insufficient traffic to determine a winner", "traffic"]
  ]) {
    const event = parseStudioNotification({ rawText });
    const [unmatched] = buildUnregisteredRuns([{ ...event, eventId: "sample" }]);
    for (const run of [matched(rawText), unmatched]) {
      assert.equal(run.result, "inconclusive");
      assert.equal(run.inconclusiveReason, "insufficient_" + unit);
      assert.equal(run.inconclusiveReasonEvidence, "studio_explicit");
      assert.equal(cardResult(run).key, "no_clear");
      assert.equal(cardResult(run).label, "Not enough " + unit);
      assert.equal(sheetResultText(run), "Not enough " + unit);
      assert.equal(reviewResultLabel(run), "Not enough " + unit);
      assert.equal(evidenceResultLabel(run), "Not enough " + unit);
      assert.equal(finishEvidence(run).reason, "Studio reports: Not enough " + unit + ".");
    }
  }
});

test("current notification wording overrides the legacy catch-all views reason", () => {
  for (const text of [impressions, "Your Test & Compare result is ready. Not enough impressions to declare a winner."]) {
    const run = { ...matched(text), inconclusiveReason: "insufficient_views" };
    assert.equal(cardResult(run).label, "Not enough impressions");
    assert.equal(reviewResultLabel(run), "Not enough impressions");
    assert.equal(finishEvidence(run).reason, "Studio reports: Not enough impressions.");
  }
  assert.equal(cardResult({ ...matched(views), inconclusiveReason: "" }).label, "Not enough views");
  assert.equal(cardResult({ ...matched(views), finishEventText: "" }).label, "Not enough views");
});

test("generic no-winner and unrelated title words do not imply low traffic", () => {
  const generic = matched("A/B test inconclusive Tutorial: Not enough views? Try this: The test completed with no winner");
  assert.equal(generic.inconclusiveReason, "");
  assert.equal(cardResult({ ...generic, inconclusiveReason: "insufficient_views" }).label, "Inconclusive");
  assert.equal(cardResult(matched(prefix + "The test completed with no winner")).label, "Inconclusive");
  assert.equal(cardResult(matched("A/B test performed well for all Not enough views: Results with very similar performance")).label, "Performed similarly");
  assert.equal(cardResult(matched("A/B test won Not enough impressions: We updated your video to use the winner")).label, "YouTube winner");
  assert.equal(cardResult({ ...matched(views), evidenceDisputed: true }).label, "Verify result");
});

test("invalid events and metadata cannot supply a reason; explicit sheet text can", () => {
  const run = { result: "inconclusive", finishEventText: impressions };
  assert.equal(cardResult({ ...run, finishEventValid: false }).label, "Inconclusive");
  assert.equal(cardResult({ ...run, finishEventSource: "metadata" }).label, "Inconclusive");
  const sheet = classifySheetResult({ rawValues: ["Not enough impressions to declare a winner"] });
  assert.equal(sheet.inconclusiveReasonEvidence, "sheet_explicit");
  assert.equal(cardResult(sheet).label, "Not enough impressions");
  assert.equal(reviewResultLabel(sheet), "Not enough impressions");
  assert.equal(finishEvidence(sheet).reason, "The sheet reports: Not enough impressions.");
  assert.equal(cardResult(classifySheetResult({ shares: { A: "no_clear_winner" } })).label, "Inconclusive");
});

test("Review and evidence do not substitute stale low-view reasons for other results", () => {
  const stale = { inconclusiveReason: "insufficient_views" };
  const generic = matched(prefix + "The test completed with no winner");
  const similar = matched("A/B test performed well for all Example: Results with very similar performance");
  for (const [run, label] of [
    [generic, "Inconclusive"],
    [similar, "Performed similarly"],
    [{ ...matched(views), evidenceDisputed: true }, "Conflicting results"]
  ]) {
    const row = { ...run, ...stale };
    assert.equal(reviewResultLabel(row), label);
    assert.equal(evidenceResultLabel(row), label);
    assert.doesNotMatch(finishEvidence(row).reason, /views|impressions/i);
  }
});
