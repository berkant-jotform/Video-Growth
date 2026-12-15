import assert from "node:assert/strict";
import { test } from "node:test";
import { planAppManagedConsolidation } from "../lib/app-registry-consolidation.mjs";

test("only consolidates registry records with the same event evidence", () => {
  const plans = planAppManagedConsolidation([
    appRun({ testRunId: "old", videoId: "video-1", matchedEventCount: 1 }),
    appRun({ testRunId: "chosen", videoId: "video-1", activeActionCount: 1 }),
    appRun({ testRunId: "other-type", videoId: "video-1", testType: "thumbnail" })
  ]);
  assert.deepEqual(plans, [{
    canonicalId: "chosen",
    duplicateIds: ["old"],
    key: JSON.stringify(["event", "Jotform", "video-1", "title"])
  }]);
});

test("does not merge title-only app records across channels", () => {
  const plans = planAppManagedConsolidation([
    appRun({ testRunId: "jotform", videoId: "", videoTitle: "Same title", channel: "Jotform" }),
    appRun({ testRunId: "apps", videoId: "", videoTitle: "Same title", channel: "Apps" })
  ]);
  assert.deepEqual(plans, []);
});

test("ignores archived and non-app records", () => {
  const plans = planAppManagedConsolidation([
    appRun({ testRunId: "active", videoId: "video-1" }),
    appRun({ testRunId: "archived", videoId: "video-1", status: "source_removed" }),
    appRun({ testRunId: "sheet", videoId: "video-1", sourceKind: "title" })
  ]);
  assert.deepEqual(plans, []);
});

test("does not consolidate retests, missing evidence or competing reviewer decisions", () => {
  for (const [first, second] of [
    [{ eventId: "one" }, { eventId: "two" }],
    [{ eventId: "" }, { eventId: "" }],
    [{ activeActionCount: 1 }, { activeActionCount: 1 }],
    [{ youtubeChannelId: "UC-one" }, { youtubeChannelId: "UC-two" }]
  ]) {
    assert.deepEqual(planAppManagedConsolidation([
      appRun({ testRunId: "one", videoId: "same", ...first }),
      appRun({ testRunId: "two", videoId: "same", ...second })
    ]), []);
  }
});

function appRun(overrides = {}) {
  return {
    testRunId: "run",
    eventId: "event",
    videoId: "",
    sourceKind: "app_registry",
    status: "needs_review",
    testType: "title",
    channel: "Jotform",
    videoTitle: "Example",
    currentYoutubeTitle: "",
    youtubeChannelId: "",
    youtubeChannelTitle: "",
    updatedAt: "2026-07-24T08:00:00Z",
    activeActionCount: 0,
    matchedEventCount: 0,
    ...overrides
  };
}
