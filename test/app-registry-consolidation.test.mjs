import assert from "node:assert/strict";
import { test } from "node:test";
import { planAppManagedConsolidation, planStudioReplays } from "../lib/app-registry-consolidation.mjs";

test("week to month rollover uses the reviewed sheet anchor without relying on inferred type", () => {
  const common = {source:"studio_accessibility_label", channel_id:"UC-test", event_count:1,
    raw_text:"A/B test performed well for all How to Share Your Inbox Data with Jotform AI Data Assistant: Results with very similar performance."};
  const sheet = {...common, test_id:"original", test_run_id:"s", source_kind:"title", has_decision:true,
    video_id:"0T4_HgNjLYY", test_type:"title", observed_at:"2026-12-04T07:00:25Z", notification_age:"2 weeks ago"};
  const four = {...common, test_id:"weeks", test_run_id:"a", source_kind:"app_registry",
    test_type:"unknown", observed_at:"2026-12-15T06:28:31Z", notification_age:"4 weeks ago"};
  const month = {...four, test_id:"month", test_run_id:"b", observed_at:"2026-12-15T07:00:29Z", notification_age:"1 month ago"};
  const plans = planStudioReplays([four,month,sheet]);
  assert.deepEqual(plans.map(p=>p.target.test_run_id),["s","s"]);
  for (const changes of [{video_id:"another"},{channel_id:"UC-other"},{explicit_type:"thumbnail"},
    {notification_age:"1 day ago"},{notification_age:""},{has_decision:true},{event_count:2},
    {raw_text:common.raw_text.replace("Inbox","Inbox and Form")}]) {
    assert.deepEqual(planStudioReplays([sheet,{...four,...changes}]), []);
  }
});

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
