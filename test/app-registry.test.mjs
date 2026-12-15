import assert from "node:assert/strict";
import { test } from "node:test";
import {
  appManagedRunIdentity,
  explicitFinishEventTestType,
  inferFinishEventTestType,
  sameAppManagedDecisionIdentity
} from "../lib/app-registry.mjs";

test("app registry reuses a stable run across repeated notification scans", () => {
  const event = { videoId: "video-1", rawText: "A/B test inconclusive Example", occurredAt: "2026-07-10T08:00:00Z" };
  assert.equal(appManagedRunIdentity(event).testRunId, appManagedRunIdentity({ ...event, observedAt: "2026-07-12T10:00:00Z" }).testRunId);
});

test("separate Studio occurrences never share a registry decision", () => {
  const first = appManagedRunIdentity({ videoId: "video-1", occurredAt: "2026-07-10T08:00:00Z" });
  const later = appManagedRunIdentity({ videoId: "video-1", occurredAt: "2026-08-01T08:00:00Z" });
  assert.notEqual(first.testRunId, later.testRunId);
  assert.equal(first.unregistered, true);
  assert.equal(first.testType, "unknown");
});

test("app registry infers thumbnail signals without requiring a sheet", () => {
  assert.equal(inferFinishEventTestType({ rawText: "Thumbnail test completed" }), "thumbnail");
  assert.equal(inferFinishEventTestType({ rawText: "A/B test won Example" }), "unknown");
  assert.equal(explicitFinishEventTestType({ rawText: "A/B test won How to Run a Thumbnail Test" }), "");
  assert.equal(explicitFinishEventTestType({ rawText: "Your title test finished for Thumbnail Basics" }), "title");
  assert.equal(explicitFinishEventTestType({ testType: "thumbnail" }), "thumbnail");
});

test("app registry carries decisions across duplicate Studio-only records", () => {
  assert.equal(
    sameAppManagedDecisionIdentity(
      { eventId: "same", videoId: "video-1", testType: "title", videoTitle: "Original title" },
      { eventId: "same", videoId: "video-1", testType: "title", videoTitle: "Winning title" }
    ),
    true
  );
  assert.equal(
    sameAppManagedDecisionIdentity(
      { testType: "title", videoTitle: "Example Video", channel: "Jotform" },
      { testType: "title", currentYoutubeTitle: "Example Video", channel: "Jotform" }
    ),
    false
  );
});

test("app registry does not close a different video or test type", () => {
  assert.equal(
    sameAppManagedDecisionIdentity(
      { videoId: "video-1", testType: "title" },
      { videoId: "video-2", testType: "title" }
    ),
    false
  );
  assert.equal(
    sameAppManagedDecisionIdentity(
      { videoId: "video-1", testType: "title" },
      { videoId: "video-1", testType: "thumbnail" }
    ),
    false
  );
});

test("app registry keeps same-title videos separate when both IDs are known", () => {
  assert.equal(
    sameAppManagedDecisionIdentity(
      { videoId: "video-1", testType: "title", videoTitle: "Repeated title" },
      { videoId: "video-2", testType: "title", videoTitle: "Repeated title" }
    ),
    false
  );
});
