import assert from "node:assert/strict";
import test from "node:test";
import { buildUnregisteredRuns, enrichUnregisteredRun, studioVideoLink } from "../lib/unmatched-studio-runs.mjs";
import { sendDigestBatch } from "../lib/notifications.js";

const bell = {
  eventId: "bell", source: "studio_bell", channel: "Jotform", notificationId: "native:bell",
  rawText: "A/B test won How to Make a Survey: We updated your video to use the winner.",
  observedAt: "2026-12-14T10:00:00Z", notificationAge: "2 hours ago",
  notificationUrl: "https://example.invalid/unsafe",
  youtubeCandidates: [{ videoId: "abcdefghijk", title: "Loose result", score: 1, channel: "Sign" }]
};
const noisy = [
  bell, { ...bell, eventId: "duplicate" },
  { ...bell, eventId: "bad", notificationId: "junk", rawText: "Settings and analytics" },
  { ...bell, eventId: "old", processingStatus: "superseded", notificationId: "old" }
];

test("shared projection consolidates once and does not borrow candidate identity or a notification URL", () => {
  const rows = buildUnregisteredRuns(noisy);
  assert.equal(rows.length, 1);
  const [run] = rows;
  assert.equal(run.testRunId, "finish_event:bell");
  assert.equal(run.videoId, "");
  assert.equal(run.testType, "unknown");
  assert.equal(run.studioUrl, "https://studio.youtube.com");
  assert.equal(run.finishEventUrl, "");
  assert.doesNotMatch(JSON.stringify(run), /example.invalid|Loose result|abcdefghijk|not registered/i);
  for (const id of ["", "short", "abcdefghijk?redirect=bad", "abc/de12345", null]) {
    assert.equal(studioVideoLink(id), "https://studio.youtube.com");
  }
});

test("a strong notification compatible with two retests is never assigned to either", () => {
  const videoId = "ab-cDEF_123";
  const event = { ...bell, videoId, channelId: "UCtest" };
  const runs = ["first", "second"].map((testRunId) => ({
    testRunId, videoId, youtubeChannelId: event.channelId, channel: event.channel,
    testType: "title", startDate: "2026-12-10", videoTitle: "How to Make a Survey"
  }));
  const [run] = buildUnregisteredRuns([event], runs);
  assert.equal(run.testRunId, "finish_event:bell");
  assert.equal(run.notificationOnly, true);
  assert.equal(run.queueStatus, "confirmed_finished");
  assert.equal(run.signalResolution.state, "no_unique_match");
  assert.equal(run.signalResolution.bestSuggestion, null);
  assert.match(run.winnerReason, /No unique match/);
  assert.equal(run.testType, "unknown");
  assert.equal(run.studioUrl, "https://studio.youtube.com/video/ab-cDEF_123/edit");
  assert.equal(enrichUnregisteredRun(run, { [videoId]: { channelId: "different" } }), run);
  assert.equal(enrichUnregisteredRun(run, { [videoId]: { title: "Updated title" } }).testRunId, run.testRunId);
});

test("digest includes only valid consolidated notifications in unknown-type profiles without enrichment", async () => {
  const sent = [];
  const data = {
    queue: [], unmatchedEvents: noisy, config: {},
    profiles: ["unknown", "title"].map((type) => ({
      profileId: type, slackWebhookUrl: type, enabled: true,
      rules: { channels: ["Jotform"], testTypes: [type], statuses: ["confirmed_finished"] }
    })),
    summarizeQueue: (runs) => ({
      total: runs.length, confirmedFinished: runs.length, appliedChangeObserved: 0, pastDueCheck: 0
    })
  };
  const result = await sendDigestBatch(data, { slack: async (target, digest) => {
    sent.push({ target, digest });
    return true;
  } });
  assert.equal(result.sent, 1);
  assert.equal(result.skipped, 1);
  const [{ target, digest }] = sent;
  assert.equal(target, "unknown");
  assert.equal(digest.summary.confirmedFinished, 0);
  assert.equal(digest.summary.unregisteredSignals, 1);
  assert.equal(digest.top[0].testRunId, "finish_event:bell");
  for (const content of [digest.text, digest.html]) {
    assert.match(content, /no unique match/i);
    assert.match(content, /Not specified by Studio/);
    assert.doesNotMatch(content, /example.invalid|Loose result|abcdefghijk|not registered/i);
  }
});
