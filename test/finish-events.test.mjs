import assert from "node:assert/strict";
import { test } from "node:test";
import {
  alignFinishEventToMatchedRun,
  detectAppliedChange,
  detectNotificationOutcome,
  consolidateUnmatchedFinishEvents,
  explainUnmatchedFinishEvent,
  expandConnectorEventInputs,
  extractAccessibleFinishEventsFromScan,
  extractFinishNotificationSnippets,
  finishEventHash,
  eventOccurrenceWindow,
  isStudioFinishEvidence,
  isLikelyFinishNotification,
  isPromotableStudioFinishEvent,
  matchFinishEventToRun,
  notificationTitleMatchesVideoMetadata,
  parseWatcherTabs,
  parseNotificationAge,
  parseStudioNotification,
  normalizeWatcherTab,
  choosePreferredQueueFinishEvent,
  queueFinishEventPriority,
  resolveEventOccurredAt,
  studioResultTextQuality,
  resolveWatcherTabsFromRuns,
  suggestFinishEventMatches
} from "../lib/finish-events.mjs";
import { inspectWorkbookSheets, parseSheetRecords } from "../lib/domain.mjs";

test("parses Studio notification video IDs and explicit inconclusive outcome", () => {
  const event = parseStudioNotification({
    rawText: "Your Test & Compare result is ready. Not enough impressions to declare a winner.",
    url: "https://studio.youtube.com/video/abc123XYZ_9/edit",
    channel: "Jotform"
  });
  assert.equal(event.videoId, "abc123XYZ_9");
  assert.equal(event.detectedOutcome, "inconclusive");
  assert.equal(event.result, "inconclusive");
  assert.equal(event.inconclusiveReason, "insufficient_impressions");
  assert.equal(event.channel, "Jotform");
});

test("watcher setup accepts channel pages but rejects video and content pages", () => {
  assert.equal(
    normalizeWatcherTab({ label: "Jotform", target: "https://studio.youtube.com/channel/UCh04CepWeaJT7wJUIgnmzJQ" }).url,
    "https://studio.youtube.com/channel/UCh04CepWeaJT7wJUIgnmzJQ"
  );
  assert.equal(
    normalizeWatcherTab({ label: "Wrong", target: "https://studio.youtube.com/video/abc123XYZ_9/edit" }).url,
    ""
  );
  assert.equal(
    normalizeWatcherTab({ label: "Wrong", target: "https://studio.youtube.com/channel/UCh04CepWeaJT7wJUIgnmzJQ/videos" }).url,
    "https://studio.youtube.com/channel/UCh04CepWeaJT7wJUIgnmzJQ"
  );
});

test("explicit Studio results outrank newer generic page-status observations", () => {
  const explicit = {
    source: "studio_accessibility_label",
    result: "performed_same",
    resultEvidence: "studio_explicit",
    detectedOutcome: "performed_same",
    observedAt: "2026-08-03T12:00:00.000Z"
  };
  const generic = {
    source: "studio_page_status",
    result: "unknown",
    resultEvidence: "unknown",
    detectedOutcome: "finished_unknown",
    observedAt: "2026-08-03T13:00:00.000Z"
  };

  assert.ok(queueFinishEventPriority(explicit) < queueFinishEventPriority(generic));
  assert.equal(choosePreferredQueueFinishEvent([generic, explicit]), explicit);
});

test("newest explicit Studio result wins when signal quality is equal", () => {
  const older = {
    source: "studio_bell",
    result: "inconclusive",
    resultEvidence: "studio_explicit",
    detectedOutcome: "inconclusive",
    observedAt: "2026-08-02T12:00:00.000Z"
  };
  const newer = { ...older, observedAt: "2026-08-03T12:00:00.000Z" };

  assert.equal(choosePreferredQueueFinishEvent([older, newer]), newer);
});

test("complete Studio result beats a newer malformed bell reread", () => {
  const complete = {
    source: "studio_accessibility_label",
    result: "performed_same",
    resultEvidence: "studio_explicit",
    detectedOutcome: "performed_same",
    rawText: "A/B test performed well for all Announcing Website Widgets: Results with very similar performance.",
    notificationAge: "2 days ago",
    observedAt: "2026-08-03T08:36:17.243Z"
  };
  const malformed = {
    ...complete,
    source: "studio_bell",
    rawText: "A/B test performed well for all Announcing Website Widgets: Results with very similar performance 2",
    notificationAge: "52 minutes ago",
    observedAt: "2026-08-04T06:16:24.107Z"
  };

  assert.equal(studioResultTextQuality(complete), 2);
  assert.equal(studioResultTextQuality(malformed), 1);
  assert.equal(choosePreferredQueueFinishEvent([malformed, complete]), complete);
});

test("relative notification age corrects an extension occurrence timestamp captured at scan time", () => {
  const observedAt = "2026-08-04T05:34:28.485Z";
  assert.equal(
    resolveEventOccurredAt({
      observedAt,
      occurredAt: observedAt,
      notificationAge: "23 hours ago"
    }),
    "2026-08-03T06:34:28.485Z"
  );
  const parsed = parseStudioNotification({
    rawText: "A/B test performed well for all Example: Results with very similar performance.",
    observedAt,
    occurredAt: observedAt,
    notificationAge: "23 hours ago"
  });
  assert.equal(parsed.occurredAt, "2026-08-03T06:34:28.485Z");
});

test("missing structured notification age is not treated as zero days", () => {
  assert.equal(parseNotificationAge({ label: "", days: null }), null);
  assert.equal(parseNotificationAge({ label: "", days: "" }), null);
  assert.deepEqual(parseNotificationAge({ label: "Today", days: 0 }), { milliseconds: 0, label: "Today" });
});

test("keeps the same Studio notification stable across rescans and duplicate sheet rows", () => {
  const rawText =
    "A/B test performed well for all Google Calendar Guide: Settings & Share Options in 2 Minutes: Results with very similar performance.";
  const first = finishEventHash({
    source: "studio_accessibility_label",
    testRunId: "row-72",
    videoId: "yH0BR8dF0xs",
    channelId: "UCh04CepWeaJT7wJUIgnmzJQ",
    videoTitle: "Google Calendar Guide: Settings & Share Options in 2 Minutes",
    rawText,
    detectedOutcome: "no_clear",
    observedAt: "2026-07-27T11:01:05.486Z",
    notificationAge: "3 hours ago"
  });
  const later = finishEventHash({
    source: "studio_bell",
    testRunId: "row-66",
    videoId: "yH0BR8dF0xs",
    channelId: "UCh04CepWeaJT7wJUIgnmzJQ",
    videoTitle: "Google Calendar Guide: Settings & Share Options in 2 Minutes",
    rawText,
    detectedOutcome: "no_clear",
    observedAt: "2026-07-28T05:57:58.520Z",
    notificationAge: "22 hours ago"
  });
  assert.equal(first, later);
  assert.notEqual(
    first,
    finishEventHash({
      source: "studio_bell",
      videoId: "yH0BR8dF0xs",
      channelId: "UCh04CepWeaJT7wJUIgnmzJQ",
      videoTitle: "Google Calendar Guide: Settings & Share Options in 2 Minutes",
      rawText,
      detectedOutcome: "no_clear",
      occurredAt: "2026-08-20T08:00:00.000Z"
    })
  );
});

test("synthetic notification IDs preserve later retests on the same video", () => {
  const base = {
    source: "studio_bell",
    notificationId: "synthetic:abc123",
    videoId: "video123",
    channelId: "UCchannel123",
    videoTitle: "Example video",
    rawText: "A/B test performed well for all Example video",
    detectedOutcome: "performed_same"
  };
  const first = finishEventHash({ ...base, observedAt: "2026-08-01T12:00:00.000Z", notificationAge: "1 day ago" });
  const repeat = finishEventHash({ ...base, observedAt: "2026-08-02T12:00:00.000Z", notificationAge: "2 days ago" });
  const laterRetest = finishEventHash({ ...base, observedAt: "2026-08-30T12:00:00.000Z", notificationAge: "1 day ago" });
  const noAgeFirst = finishEventHash({ ...base, observedAt: "2026-08-01T12:00:00.000Z", notificationAge: { label: "", days: null } });
  const noAgeRepeat = finishEventHash({ ...base, observedAt: "2026-08-02T12:00:00.000Z", notificationAge: { label: "", days: null } });
  assert.equal(first, repeat);
  assert.notEqual(first, laterRetest);
  assert.notEqual(noAgeFirst, noAgeRepeat);
});

test("does not promote truncated Studio fragments without a resolved identity", () => {
  assert.equal(isPromotableStudioFinishEvent({
    rawText: "A/B test inconclusive Supporting All Students as Creators in",
    channel: "Technology Essentials in Education Podcast",
    channelId: "UCBJEl0zzmz_r-CRfUam5e9g"
  }), false);
  assert.equal(
    isPromotableStudioFinishEvent({
      rawText: "A/B test inconclusive How to Desi",
      videoTitle: "How to Desi",
      channel: "Unknown source"
    }),
    false
  );
  assert.equal(
    isPromotableStudioFinishEvent({
      rawText: "A/B test performed well for all How Cha",
      videoTitle: "How Cha"
    }),
    false
  );
});

test("promotes complete Studio results and resolved accessibility labels", () => {
  assert.equal(
    isPromotableStudioFinishEvent({
      rawText:
        "A/B test inconclusive How to Design Your App with AI: Not enough views to determine a winner.",
      videoTitle: "How to Design Your App with AI"
    }),
    true
  );
  assert.equal(
    isPromotableStudioFinishEvent({
      rawText: "A/B test inconclusive Supporting All Students as Creators in",
      videoTitle: "Supporting All Students as Creators in Today’s Classrooms | EP24",
      videoId: "vkijuCdQQ50",
      channelId: "UCBJEl0zzmz_r-CRfUam5e9g"
    }),
    true
  );
});

test("menu-contaminated bell fragments never become finishes even with a video ID", () => {
  for (const title of [
    "Vertical AI A All Analytics News Updates",
    "How to Sync Your Form Submissi All Earn Policy Analytics Ideas News Updates",
    "How to Add a Bo All Earn Policy Analytics Ideas News Updates"
  ]) {
    const rawText = `A/B test performed well for all ${title}`;
    assert.equal(isLikelyFinishNotification(rawText), false);
    assert.equal(isPromotableStudioFinishEvent({ rawText, videoId: "UQLgdZbLMMM", channel: "Jotform" }), false);
  }
});

test("complete bell text overrides an unrelated cached video title before matching", () => {
  const event = parseStudioNotification({
    videoId: "wrong-page-id",
    videoTitle: "How to Add Appointment Slots to Your Form",
    rawText: "A/B test performed well for all How to Use Accessibility Enhancer Widget: Results with very similar performance."
  });
  assert.equal(event.videoTitle, "How to Use Accessibility Enhancer Widget");
  assert.equal(notificationTitleMatchesVideoMetadata(event, { title: "How to Add Appointment Slots to Your Form" }), false);
  assert.equal(matchFinishEventToRun(event, [{ testRunId: "wrong", videoId: "wrong-page-id", videoTitle: "How to Add Appointment Slots to Your Form" }]).run, null);
  assert.equal(isPromotableStudioFinishEvent(event), true);
});

test("real titles about analytics and news are retained without a menu-label sequence", () => {
  assert.equal(isPromotableStudioFinishEvent({ rawText: "A/B test performed well for all How to Analyze News with Analytics: Results with very similar performance." }), true);
});

test("rejects an unrelated Studio page video while accepting the real notification video", () => {
  const event = {
    videoId: "wrong-video",
    videoTitle: "What Is Stratified Random Sampling?",
    rawText: "A/B test performed well for all What Is Stratified Random Sampling?: Results with very similar performance."
  };
  assert.equal(
    notificationTitleMatchesVideoMetadata(event, {
      title: "Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder"
    }),
    false
  );
  assert.equal(
    notificationTitleMatchesVideoMetadata(event, {
      title: "Stratified Random Sampling: How It Works"
    }),
    true
  );
});

test("replaces a contaminated page video ID after a confident title match", () => {
  const aligned = alignFinishEventToMatchedRun(
    { videoId: "wrong-video", videoTitle: "Example test" },
    {
      run: { videoId: "correct-video" },
      matchedConfidence: "title_after_video_id_conflict:title_channel_id"
    }
  );
  assert.equal(aligned.videoId, "correct-video");
});

test("replaces a stale page video ID when a title match did not see an exact conflicting run", () => {
  const aligned = alignFinishEventToMatchedRun(
    {
      videoId: "unrelated-open-page",
      videoTitle: "How to Reset Your Password",
      rawText: "A/B test inconclusive How to Reset Your Password: Not enough views to determine a winner."
    },
    {
      run: {
        videoId: "actual-test-video",
        videoTitle: "How to Reset Your Password",
        currentYoutubeTitle: "How to Reset Your Password",
        options: {}
      },
      matchedConfidence: "title_channel_id"
    }
  );
  assert.equal(aligned.videoId, "actual-test-video");
});

test("does not replace an exact video-id match", () => {
  const aligned = alignFinishEventToMatchedRun(
    { videoId: "exact-video", videoTitle: "Example" },
    {
      run: { videoId: "other-video", videoTitle: "Example", options: {} },
      matchedConfidence: "video_id"
    }
  );
  assert.equal(aligned.videoId, "exact-video");
});

test("conflicting page video and exact notification title require manual review", () => {
  const event = {
    videoId: "july-newsletter",
    videoTitle: "Announcing Website Widgets",
    rawText: "A/B test performed well for all Announcing Website Widgets: Results with very similar performance.",
    channel: "Jotform",
    channelId: "UCjotformchannel"
  };
  const match = matchFinishEventToRun(event, [
    {
      testRunId: "july-run",
      videoId: "july-newsletter",
      channel: "Jotform",
      youtubeChannelId: "UCjotformchannel",
      currentYoutubeTitle: "July 2026 | Announcing Website Widgets",
      options: {
        A: "July 2026 | Announcing Website Widgets",
        B: "July 2026 | Announcing Free Website Widgets"
      }
    },
    {
      testRunId: "widgets-run",
      videoId: "widgets-video",
      channel: "Jotform",
      youtubeChannelId: "UCjotformchannel",
      currentYoutubeTitle: "Announcing Website Widgets",
      options: {
        A: "Announcing Website Widgets",
        B: "Introducing Website Widgets"
      }
    }
  ]);

  assert.equal(match.run, null);
  assert.equal(match.matchedConfidence, "video_id_title_conflict");
  assert.equal(match.unregistered, true);
  assert.equal(alignFinishEventToMatchedRun(event, match).videoId, event.videoId);
});

test("does not guess between duplicate exact-title alternatives for a contaminated page video ID", () => {
  const event = {
    videoId: "open-page-video",
    videoTitle: "Shared Test Title",
    channel: "Jotform",
    channelId: "UCjotformchannel"
  };
  const match = matchFinishEventToRun(event, [
    {
      testRunId: "open-page-run",
      videoId: "open-page-video",
      channel: "Jotform",
      youtubeChannelId: "UCjotformchannel",
      currentYoutubeTitle: "July 2026 | Shared Test Title"
    },
    {
      testRunId: "first-alternative",
      videoId: "first-video",
      channel: "Jotform",
      youtubeChannelId: "UCjotformchannel",
      currentYoutubeTitle: "Shared Test Title"
    },
    {
      testRunId: "second-alternative",
      videoId: "second-video",
      channel: "Jotform",
      youtubeChannelId: "UCjotformchannel",
      currentYoutubeTitle: "Shared Test Title"
    }
  ]);

  assert.equal(match.run, null);
  assert.equal(match.matchedConfidence, "video_id_title_conflict");
});

test("does not move a contaminated page ID to an exact title on another channel", () => {
  const event = {
    videoId: "open-page-video",
    videoTitle: "Shared Test Title",
    channel: "Jotform",
    channelId: "UCjotformchannel"
  };
  const match = matchFinishEventToRun(event, [
    {
      testRunId: "open-page-run",
      videoId: "open-page-video",
      channel: "Jotform",
      youtubeChannelId: "UCjotformchannel",
      currentYoutubeTitle: "July 2026 | Shared Test Title"
    },
    {
      testRunId: "other-channel-run",
      videoId: "other-channel-video",
      channel: "AI Agents",
      youtubeChannelId: "UCagentschannel",
      currentYoutubeTitle: "Shared Test Title"
    }
  ]);

  assert.equal(match.run.testRunId, "open-page-run");
  assert.equal(match.matchedConfidence, "video_id");
});

test("removes a contaminated page video ID from a title-only app record", () => {
  const aligned = alignFinishEventToMatchedRun(
    { videoId: "wrong-page-video", videoTitle: "Unregistered test" },
    {
      run: { videoId: "", sourceKind: "app_registry" },
      matchedConfidence: "app_registry"
    }
  );
  assert.equal(aligned.videoId, "");
});

test("keeps named watcher channels before their Studio IDs are configured", () => {
  const watchers = parseWatcherTabs([
    { label: "Jotform", target: "UCabcdefghijk" },
    { label: "Apps", target: "" }
  ]);
  assert.deepEqual(watchers, [
    { label: "Jotform", url: "https://studio.youtube.com/channel/UCabcdefghijk" },
    { label: "Apps", url: "" }
  ]);
  assert.deepEqual(parseWatcherTabs("Apps |\nSign | UCabcdefghijkl"), [
    { label: "Apps", url: "" },
    { label: "Sign", url: "https://studio.youtube.com/channel/UCabcdefghijkl" }
  ]);
});

test("deduplicates watcher URLs that point to the same Studio channel", () => {
  const watchers = parseWatcherTabs([
    { label: "Jotform", url: "https://studio.youtube.com/channel/UCh04CepWeaJT7wJUIgnmzJQ" },
    { label: "", url: "https://studio.youtube.com/channel/UCh04CepWeaJT7wJUIgnmzJQ/videos/upload?filter=all" }
  ]);
  assert.equal(watchers.length, 1);
  assert.equal(watchers[0].label, "Jotform");
});

test("resolves a named watcher from scanned YouTube channel metadata", () => {
  const watchers = resolveWatcherTabsFromRuns(
    [{ label: "Apps", url: "" }, { label: "Jotform", url: "https://studio.youtube.com/channel/UCsavedchannel" }],
    [{ channel: "Jotform Apps", youtubeChannelId: "UCappsmetadata" }]
  );
  assert.deepEqual(watchers, [
    { label: "Apps", url: "https://studio.youtube.com/channel/UCappsmetadata", resolvedFrom: "youtube_metadata" },
    { label: "Jotform", url: "https://studio.youtube.com/channel/UCsavedchannel", resolvedFrom: "saved" }
  ]);
});

test("extracts multiple current Studio A/B notifications from a bell panel", () => {
  const text = [
    "Notifications All Earn Analytics Ideas News Today",
    "A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner 1 hour ago",
    "This week",
    "A/B test performed well for all Introducing Jotform AI App Builder: Results with very similar performance 2 days ago",
    "A/B test inconclusive How to Share a PowerPoint or Google Slides Presentation in Zoom: The test completed with no winner 2 days ago"
  ].join(" ");
  const snippets = extractFinishNotificationSnippets(text);
  assert.deepEqual(snippets, [
    "A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner",
    "A/B test performed well for all Introducing Jotform AI App Builder: Results with very similar performance",
    "A/B test inconclusive How to Share a PowerPoint or Google Slides Presentation in Zoom: The test completed with no winner"
  ]);
});

test("extracts current YouTube notification page A/B results", () => {
  const text = [
    "Notifications All Earn Analytics Ideas News Today",
    "A/B test performed well for all June 2026 | Announcing Jotform AI App Builder: Results with very similar performance 1 hour ago",
    "A/B test inconclusive How to Auto-Close Forms in ChatGPT: Not enough views to determine a winner 9 days ago",
    "Brand deals, your way: Learn from fellow creators on our new series 13 days ago"
  ].join(" ");
  const snippets = extractFinishNotificationSnippets(text);
  assert.deepEqual(snippets, [
    "A/B test performed well for all June 2026 | Announcing Jotform AI App Builder: Results with very similar performance",
    "A/B test inconclusive How to Auto-Close Forms in ChatGPT: Not enough views to determine a winner"
  ]);
});

test("extracts recent YouTube bell A/B notifications with exact age text", () => {
  const text = [
    "Notifications All Earn Analytics Ideas News Today",
    "A/B test performed well for all How to Preview your Form in Claude AI: Results with very similar performance 11 minutes ago",
    "A/B test performed well for all How to Optimize Forms with AI in ChatGPT: Results with very similar performance 15 hours ago",
    "A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner 2 days ago",
    "A/B test inconclusive How to Create Forms from Spreadsheets in ChatGPT: The test completed with no winner 5 days ago"
  ].join(" ");
  const snippets = extractFinishNotificationSnippets(text);
  assert.deepEqual(new Set(snippets), new Set([
    "A/B test performed well for all How to Preview your Form in Claude AI: Results with very similar performance",
    "A/B test performed well for all How to Optimize Forms with AI in ChatGPT: Results with very similar performance",
    "A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner",
    "A/B test inconclusive How to Create Forms from Spreadsheets in ChatGPT: The test completed with no winner"
  ]));
});

test("expands raw connector text blocks into app-parsed finish events", () => {
  const rawText = [
    "Notifications All Earn Policy Analytics Ideas News Today",
    "A/B test performed well for all How to Add Conditional Questions in Google Forms (Branching Logic Tutorial): Results with very similar performance 21 hours ago",
    "Video can't be monetized: Claimed content found in another video",
    "A/B test won How to Use Claude App to Create Conditional Logic: We updated your video to use the winner 3 days ago"
  ].join(" ");
  const events = expandConnectorEventInputs([
    {
      source: "visible_text_block",
      rawText,
      channel: "Jotform",
      channelId: "UC12345678901234567890"
    }
  ]);
  assert.deepEqual(new Set(events.map((event) => event.rawText)), new Set([
    "A/B test performed well for all How to Add Conditional Questions in Google Forms (Branching Logic Tutorial): Results with very similar performance",
    "A/B test won How to Use Claude App to Create Conditional Logic: We updated your video to use the winner"
  ]));
  const conditional = events.find((event) => event.rawText.includes("Conditional Questions"));
  const claude = events.find((event) => event.rawText.includes("Claude App"));
  assert.equal(conditional.videoTitle, "How to Add Conditional Questions in Google Forms (Branching Logic Tutorial)");
  assert.equal(conditional.notificationAge, "21 hours ago");
  assert.equal(claude.notificationAge, "3 days ago");
});

test("detects winner option from notification text", () => {
  assert.equal(detectNotificationOutcome("Thumbnail test completed. Option B won."), "winner_b");
  assert.equal(detectNotificationOutcome("Title test finished. Winner: C"), "winner_c");
});

test("recognizes current YouTube Studio A/B notification wording", () => {
  assert.equal(
    isLikelyFinishNotification("A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner"),
    true
  );
  assert.equal(
    detectNotificationOutcome("A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner"),
    "winner"
  );
  assert.equal(
    isLikelyFinishNotification("A/B test performed well for all Introducing Jotform AI App Builder: Results with very similar performance"),
    true
  );
  assert.equal(
    detectNotificationOutcome("A/B test performed well for all Introducing Jotform AI App Builder: Results with very similar performance"),
    "performed_same"
  );
  assert.equal(
    isLikelyFinishNotification("A/B test inconclusive How to Share a PowerPoint or Google Slides Presentation in Zoom: The test completed with no winner"),
    true
  );
  assert.equal(
    detectNotificationOutcome("A/B test inconclusive How to Share a PowerPoint or Google Slides Presentation in Zoom: The test completed with no winner"),
    "inconclusive"
  );
  assert.equal(
    isLikelyFinishNotification("A/B test inconclusive Excel Tutorial for Beginners: Not enough views to determine a winner"),
    true
  );
  assert.equal(
    detectNotificationOutcome("A/B test inconclusive Excel Tutorial for Beginners: Not enough views to determine a winner"),
    "inconclusive"
  );
});

test("extracts titles from truncated Studio notification tails", () => {
  assert.equal(
    parseStudioNotification({
      rawText: "A/B test performed well for all How to Take Payment with Klarna: Results with very si"
    }).videoTitle,
    "How to Take Payment with Klarna"
  );
  assert.equal(
    parseStudioNotification({
      rawText: "A/B test won How to Build Custom Online Forms Faster with ChatGPT: We up"
    }).videoTitle,
    "How to Build Custom Online Forms Faster with ChatGPT"
  );
});

test("filters Studio edit-page noise from finish notifications", () => {
  assert.equal(
    isLikelyFinishNotification("Set a thumbnail that stands out and draws viewers' attention. Learn more"),
    false
  );
  assert.equal(
    isLikelyFinishNotification("Features like personalized ads and notifications won’t be available on videos made for kids."),
    false
  );
  assert.equal(
    isLikelyFinishNotification("Test & Compare results are ready for your thumbnail test."),
    true
  );
  assert.equal(
    isLikelyFinishNotification("Not enough impressions to declare a winner."),
    true
  );
  assert.equal(
    isLikelyFinishNotification("Introducing Jotform AI App Builder A/B Test running"),
    false
  );
  assert.equal(isLikelyFinishNotification("A/B Test completed"), false);
  assert.equal(isLikelyFinishNotification("Thumbnail test ready"), false);
  assert.equal(isLikelyFinishNotification("Thumbnail test ready Set test"), false);
  assert.equal(
    isLikelyFinishNotification("Test finished. Ran from February 26, 2026 at 4:16 PM to March 12, 2026 at 5:03 PM."),
    true
  );
});

test("filters content-list status blocks and title fragments from finish notifications", () => {
  assert.equal(
    isLikelyFinishNotification(
      "How to Create Connected Pages A/B Test completed — Public Mar 10 Published 996 How to Build Apps A/B Test completed Notifications All Analytics"
    ),
    false
  );
  assert.equal(
    isLikelyFinishNotification("ow to Design Your App with AI: Not enough views to determine a winner"),
    false
  );
});

test("deduplicates partial and complete copies of the same bell notification", () => {
  const events = expandConnectorEventInputs([
    {
      channelId: "UCh04CepWeaJT7wJUIgnmzJQ",
      rawText: "A/B test performed well for all Google Drive Tutorial for Beginners (+ OneDrive Comparison):"
    },
    {
      channelId: "UCh04CepWeaJT7wJUIgnmzJQ",
      rawText: "A/B test performed well for all Google Drive Tutorial for Beginners (+ OneDrive Comparison): Results with very similar performance"
    }
  ]);
  assert.equal(events.length, 1);
  assert.match(events[0].rawText, /Results with very similar performance/);
});

test("recovers canonical finish signals from hidden Studio accessibility labels", () => {
  const events = extractAccessibleFinishEventsFromScan({
    checkedAt: "2026-07-10T08:00:00.000Z",
    tabs: [
      {
        tabUrl: "https://studio.youtube.com/channel/UCIkU9Fe0OccRmqBMXRm1Q7A",
        channel: "AI Agents Podcast",
        pageIdentity: {
          accountHints: [
            "New notification. A/B test performed well for all Chatbots Are the New Websites: Results with very similar performance. 2 days ago",
            "Go to channel analytics"
          ]
        }
      }
    ]
  });
  assert.equal(events.length, 1);
  assert.equal(events[0].channelId, "UCIkU9Fe0OccRmqBMXRm1Q7A");
  assert.equal(events[0].videoTitle, "Chatbots Are the New Websites");
  assert.equal(events[0].notificationAge, "2 days ago");
  assert.equal(events[0].source, "studio_accessibility_label");
});

test("retains unmatched signals lacking shared identity and rejects navigation-text contamination", () => {
  const result = consolidateUnmatchedFinishEvents([
    {
      eventId: "unknown-copy",
      videoTitle: "Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder:",
      rawText: "A/B test inconclusive Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder: The test completed with no winner",
      detectedOutcome: "no_clear",
      observedAt: "2026-07-09T08:00:00Z"
    },
    {
      eventId: "known-copy",
      channel: "Jotform",
      channelId: "UCh04CepWeaJT7wJUIgnmzJQ",
      videoTitle: "Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder",
      rawText: "A/B test inconclusive Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder: The test completed with no winner",
      detectedOutcome: "no_clear",
      notificationAge: "2 days ago",
      observedAt: "2026-07-10T08:00:00Z"
    },
    {
      eventId: "navigation-noise",
      videoTitle: "How to Build Custom Online Forms Faster with All Earn Known issues Policy Analytics Ideas News",
      rawText: "A/B test won How to Build Custom Online Forms Faster with All Earn Known issues Policy Analytics Ideas News",
      detectedOutcome: "finished_unknown",
      observedAt: "2026-07-10T08:00:00Z"
    }
  ]);
  assert.deepEqual(result.events.map((event) => event.eventId), ["known-copy", "unknown-copy"]);
  assert.deepEqual(result.duplicateIds, []);
  assert.deepEqual(result.rejectedIds, ["navigation-noise"]);
});

test("keeps same-title unmatched signals separate across known channel IDs", () => {
  const result = consolidateUnmatchedFinishEvents([
    { eventId: "one", channelId: "UConechannel123", videoTitle: "Shared Video", rawText: "A/B test inconclusive Shared Video: Not enough views to determine a winner", detectedOutcome: "no_clear" },
    { eventId: "two", channelId: "UCtwochannel456", videoTitle: "Shared Video", rawText: "A/B test inconclusive Shared Video: Not enough views to determine a winner", detectedOutcome: "no_clear" }
  ]);
  assert.equal(result.events.length, 2);
});

test("never borrows a channel ID from another event observed in the same second", () => {
  const result = consolidateUnmatchedFinishEvents([
    { eventId: "missing", source: "studio_bell", observedAt: "2026-06-30T06:02:04.745Z", videoTitle: "Why AI Is Like GPS for Life", rawText: "A/B test performed well for all Why AI Is Like GPS for Life: Results with very similar performance", detectedOutcome: "no_clear" },
    { eventId: "known", source: "studio_bell", observedAt: "2026-06-30T06:02:04.750Z", channelId: "UCIkU9Fe0OccRmqBMXRm1Q7A", videoTitle: "How ChatGPT Workspace Agents Work", rawText: "A/B test performed well for all How ChatGPT Workspace Agents Work: Results with very similar performance", detectedOutcome: "no_clear" }
  ]);
  assert.equal(result.events.find((event) => event.eventId === "missing").channelId, undefined);
});

test("does not fuzzy-match a long notification through one generic shared token", () => {
  const match = matchFinishEventToRun(
    {
      videoTitle: "Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder",
      rawText: "A/B test inconclusive Enterprise Newsletter: June 2026 | Announcing Jotform AI App Builder: The test completed with no winner",
      channelId: "UCh04CepWeaJT7wJUIgnmzJQ"
    },
    [{
      testRunId: "wrong",
      videoId: "Zwxy1YypbnE",
      videoTitle: "What is Jotform?",
      currentYoutubeTitle: "What is Jotform?",
      youtubeChannelId: "UCh04CepWeaJT7wJUIgnmzJQ",
      channel: "Jotform",
      options: {}
    }]
  );
  assert.equal(match.run, null);
});

test("does not match a notification fragment without a video title", () => {
  const match = matchFinishEventToRun(
    { rawText: "Not enough views to determine a winner", channelId: "UCSIMCBt8yyTabkalWA05ZiA" },
    [{ testRunId: "run", videoTitle: "How to Design Your App with AI", youtubeChannelId: "UCSIMCBt8yyTabkalWA05ZiA" }]
  );
  assert.equal(match.run, null);
  assert.equal(match.matchedConfidence, "missing_video_title");
});

test("parses watcher tabs from channel IDs and Studio URLs", () => {
  assert.deepEqual(
    parseWatcherTabs(
      [
        "Jotform | UC12345678901234567890",
        "AI Agents Podcast | https://studio.youtube.com/channel/UCabcdefabcdefabcdefab"
      ].join("\n")
    ),
    [
      {
        label: "Jotform",
        url: "https://studio.youtube.com/channel/UC12345678901234567890"
      },
      {
        label: "AI Agents Podcast",
        url: "https://studio.youtube.com/channel/UCabcdefabcdefabcdefab"
      }
    ]
  );
});

test("matches finish events by video ID first", () => {
  const activeRuns = [
    { testRunId: "one", videoId: "111111", channel: "Jotform", videoTitle: "Old title" },
    { testRunId: "two", videoId: "222222", channel: "AI Agents", videoTitle: "Agent title" }
  ];
  assert.equal(matchFinishEventToRun({ videoId: "222222", channel: "Wrong channel" }, activeRuns).run, null);
  const match = matchFinishEventToRun({ videoId: "222222", channel: "AI Agents" }, activeRuns);
  assert.equal(match.run.testRunId, "two");
  assert.equal(match.matchedConfidence, "video_id");
});

test("rejects video ID match when notification title clearly belongs to another video", () => {
  const activeRuns = [
    {
      testRunId: "wrong-video-id",
      videoId: "E2YxV9Dovsc",
      channel: "Jotform",
      videoTitle: "How to Use VLOOKUP and XLOOKUP in Excel | Step-by-step Guide"
    },
    {
      testRunId: "zoom-run",
      videoId: "zoom123",
      channel: "Jotform",
      videoTitle: "How to Configure Zoom Settings & AI Companion"
    }
  ];
  const event = parseStudioNotification({
    videoId: "E2YxV9Dovsc",
    channel: "Jotform",
    rawText: "A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner"
  });
  const match = matchFinishEventToRun(event, activeRuns);
  assert.equal(match.run, null);
  assert.equal(match.matchedConfidence, "video_id_title_conflict");
  assert.equal(match.unregistered, true);
});

test("keeps video ID match when notification title matches the same video", () => {
  const activeRuns = [
    {
      testRunId: "same-video",
      videoId: "E2YxV9Dovsc",
      channel: "Jotform",
      videoTitle: "How to Use VLOOKUP and XLOOKUP in Excel | Step-by-step Guide"
    }
  ];
  const event = parseStudioNotification({
    videoId: "E2YxV9Dovsc",
    channel: "Jotform",
    rawText: "A/B test performed well for all How to Use VLOOKUP and XLOOKUP in Excel | Step-by-step Guide: Results with very similar performance"
  });
  const match = matchFinishEventToRun(event, activeRuns);
  assert.equal(match.run.testRunId, "same-video");
  assert.equal(match.matchedConfidence, "video_id");
});

test("matches finish events by normalized title and channel when video ID is missing", () => {
  const activeRuns = [
    {
      testRunId: "run-title",
      videoId: "",
      channel: "AI Agents Podcast",
      videoTitle: "From Notes to Action: Fellow AI's Vision for Workflows"
    }
  ];
  const match = matchFinishEventToRun(
    {
      channel: "AI Agents Podcast",
      rawText: "Your title test finished for From Notes to Action Fellow AI s Vision for Workflows"
    },
    activeRuns
  );
  assert.equal(match.run.testRunId, "run-title");
  assert.equal(match.matchedConfidence, "title_channel");
});

test("matches current Studio A/B notification wording by extracted video title", () => {
  const activeRuns = [
    {
      testRunId: "zoom-run",
      videoId: "zoom123",
      channel: "Jotform",
      videoTitle: "How to Configure Zoom Settings & AI Companion"
    }
  ];
  const event = parseStudioNotification({
    channel: "Jotform",
    rawText: "A/B test won How to Configure Zoom Settings & AI Companion: We updated your video to use the winner"
  });
  const match = matchFinishEventToRun(event, activeRuns);
  assert.equal(event.videoTitle, "How to Configure Zoom Settings & AI Companion");
  assert.equal(match.run.testRunId, "zoom-run");
  assert.equal(match.matchedConfidence, "title_channel");
});

test("keeps cross-channel title matches for review only", () => {
  const activeRuns = [
    {
      testRunId: "jotform-apps-run",
      videoId: "apps123",
      channel: "Jotform Apps",
      videoTitle: "Introducing Jotform AI App Builder"
    }
  ];
  const event = parseStudioNotification({
    channel: "Jotform",
    rawText: "A/B test performed well for all Introducing Jotform AI App Builder: Results with very similar performance"
  });
  const match = matchFinishEventToRun(event, activeRuns);
  assert.equal(match.run, null);
  assert.equal(match.unregistered, true);
});

test("matches exact titles across known Jotform family channel aliases", () => {
  const activeRuns = [
    {
      testRunId: "pdf-editor-run",
      videoId: "pdf123",
      channel: "PDF Editor",
      videoTitle: "How to Edit a PDF Form"
    }
  ];
  const event = parseStudioNotification({
    channel: "Jotform PDF Editor",
    rawText: "A/B test performed well for all How to Edit a PDF Form: Results with very similar performance"
  });
  const match = matchFinishEventToRun(event, activeRuns);
  assert.equal(match.run.testRunId, "pdf-editor-run");
  assert.equal(match.matchedConfidence, "title_channel_alias");
});

test("does not title-match across different channel IDs", () => {
  const activeRuns = [
    {
      testRunId: "apps-run",
      videoId: "apps123",
      channel: "Apps",
      youtubeChannelId: "UCapps1234567890123456",
      videoTitle: "Introducing Jotform AI App Builder"
    }
  ];
  const event = parseStudioNotification({
    channel: "Jotform",
    channelId: "UCjotform123456789012",
    rawText: "A/B test performed well for all Introducing Jotform AI App Builder: Results with very similar performance"
  });
  const match = matchFinishEventToRun(event, activeRuns);
  assert.equal(match.run, null);
  assert.equal(match.matchedConfidence, "unmatched");
});

test("suggests possible sheet rows for unregistered finish signals", () => {
  const runs = [
    {
      testRunId: "candidate",
      videoId: "candidate123",
      channel: "Jotform Apps",
      testType: "title",
      sheetName: "Jotform Apps",
      rowNumber: 42,
      videoTitle: "Introducing Jotform AI App Builder",
      currentYoutubeTitle: "Introducing Jotform AI App Builder"
    }
  ];
  const event = parseStudioNotification({
    channel: "Jotform",
    rawText: "A/B test performed well for all Introducing Jotform AI App Builder: Results with very similar performance"
  });
  const suggestions = suggestFinishEventMatches(event, runs);
  assert.equal(suggestions[0].testRunId, "candidate");
  assert.equal(suggestions[0].confidence, "high");
  assert.match(suggestions[0].reason, /channel name differs/);
  assert.equal(explainUnmatchedFinishEvent(event, suggestions), "Possible sheet row found; review before accepting the match.");
});

test("never suggests a sheet row with a different known YouTube video ID", () => {
  const event = {
    videoId: "actual-video-id",
    videoTitle: "Enterprise Newsletter: June 2026",
    rawText: "A/B test inconclusive Enterprise Newsletter: June 2026: The test completed with no winner",
    channel: "Jotform"
  };
  const suggestions = suggestFinishEventMatches(event, [
    {
      testRunId: "wrong-video",
      videoId: "different-video-id",
      channel: "Jotform",
      videoTitle: "Enterprise Newsletter: March 2026",
      currentYoutubeTitle: "Enterprise Newsletter: June 2026",
      options: {}
    }
  ]);
  assert.deepEqual(suggestions, []);
  assert.equal(explainUnmatchedFinishEvent(event, suggestions), "No sheet row has this YouTube video ID.");
});

test("token overlap suggests a possible title but cannot confirm a named test", () => {
  const activeRuns = [
    {
      testRunId: "workspace-agents",
      videoId: "agent123",
      channel: "AI Agents",
      videoTitle: "ChatGPT Workspace Agents Explained"
    }
  ];
  const event = parseStudioNotification({
    channel: "AI Agents",
    rawText: "A/B test performed well for all How ChatGPT Workspace Agents Work: Results with very similar performance"
  });
  const match = matchFinishEventToRun(event, activeRuns);
  assert.equal(match.run, null);
  assert.equal(match.unregistered, true);
  assert.equal(suggestFinishEventMatches(event, activeRuns)[0].testRunId, "workspace-agents");
});

const novemberBell = {
  source: "studio_bell",
  videoId: "video",
  rawText: "A/B test inconclusive Example Tutorial: The test completed with no winner",
  channelId: "UCchannel123456",
  observedAt: "2026-11-24T08:00:00Z",
  notificationAge: { days: 0, label: "23 hours ago" }
};
const novemberRun = {
  testRunId: "november",
  videoId: "video",
  videoTitle: "Example Tutorial",
  testType: "title",
  youtubeChannelId: novemberBell.channelId,
  startDate: new Date("2026-11-15T00:00:00Z"),
  finishDate: "2026-11-23"
};

test("relative ages use the label, preserve uncertainty and never manufacture now", () => {
  assert.deepEqual(eventOccurrenceWindow(novemberBell), {
    earliest: "2026-11-23T08:00:00.001Z",
    latest: "2026-11-23T09:00:00.000Z",
    precision: "estimated"
  });
  assert.equal(parseNotificationAge({ days: 0, label: "52 minutes ago" }).milliseconds, 3120000);
  assert.equal(parseNotificationAge('{"label":"1 week ago","days":0}').milliseconds, 604800000);
  assert.equal(resolveEventOccurredAt({}), "");
  assert.equal(resolveEventOccurredAt({ observedAt: novemberBell.observedAt }), "");
  assert.equal(resolveEventOccurredAt({ notificationAge: "1 day ago" }), "");
  assert.equal(parseStudioNotification({}).occurredAt, "");
  const exact = eventOccurrenceWindow({ ...novemberBell, occurredAt: "2026-11-23T08:33:00Z", occurrencePrecision: "exact" });
  assert.equal(exact.precision, "exact");
  assert.equal(exact.earliest, exact.latest);
});

test("a November bell cannot select a December retest by video or title", () => {
  const december = { ...novemberRun, testRunId: "december", startDate: "2026-12-10", finishDate: "" };
  for (const videoId of ["video", ""]) {
    const bell = { ...novemberBell, videoId };
    assert.equal(matchFinishEventToRun(bell, [december, novemberRun]).run, novemberRun);
    assert.equal(matchFinishEventToRun(bell, [december]).run, null);
    assert.equal(matchFinishEventToRun(bell, [december]).unregistered, true);
    assert.deepEqual(suggestFinishEventMatches(bell, [december]), []);
  }
  assert.equal(matchFinishEventToRun({ ...novemberBell, notificationAge: null }, [novemberRun]).run, null);
  assert.equal(matchFinishEventToRun(novemberBell, [{ ...novemberRun, finishDate: "2026-11-22" }]).run, null);
});

test("rounded time crossing a retest boundary is ambiguous even if the point estimate is unique", () => {
  const next = { ...novemberRun, testRunId: "next", startDate: "2026-11-24", finishDate: "" };
  const event = { ...novemberBell, observedAt: "2026-11-25T12:00:00Z", notificationAge: "1 day ago" };
  for (const runs of [[novemberRun, next], [next, novemberRun]]) {
    const match = matchFinishEventToRun(event, runs);
    assert.equal(match.run, null);
    assert.equal(match.ambiguous, true);
    assert.equal(match.unregistered, true);
    assert.deepEqual(match.candidateTestRunIds, ["next", "november"]);
  }
});

test("only explicit type distinguishes overlapping tests, not sheet order or title wording", () => {
  const thumb = { ...novemberRun, testRunId: "thumb", testType: "thumbnail" };
  const runs = [thumb, novemberRun];
  assert.equal(matchFinishEventToRun(novemberBell, runs).ambiguous, true);
  const explicit = parseStudioNotification({ ...novemberBell, testType: "thumbnail" });
  assert.equal(matchFinishEventToRun(explicit, runs).run, thumb);
  assert.equal(matchFinishEventToRun(explicit, [novemberRun]).run, null);
  assert.equal(matchFinishEventToRun({ ...novemberBell, videoId: "" }, runs).ambiguous, true);
  const duplicates = runs.map((run) => ({ ...run, testType: "title", testId: "logical" }));
  assert.equal(matchFinishEventToRun(novemberBell, duplicates).run.testId, "logical");
});

test("channel, material and registry identity cannot override a mismatched Studio finish", () => {
  for (const changes of [
    { youtubeChannelId: "UCChannel123456" },
    { sourceKind: "app_registry" },
    { optionFingerprint: "different" }
  ]) {
    const event = { ...novemberBell, optionFingerprint: "original" };
    const match = matchFinishEventToRun(event, [{ ...novemberRun, ...changes }]);
    assert.equal(match.run, null);
    assert.equal(match.unregistered, true);
  }
  const short = { rawText: "A/B test won AI: We updated your video to use the winner" };
  assert.equal(matchFinishEventToRun(short, []).unregistered, true);
  assert.equal(consolidateUnmatchedFinishEvents([short]).events.length, 1);
});

test("manual_bell_text accepts complete pasted notifications and keeps unmatched ones for review", () => {
  const [input] = expandConnectorEventInputs([{
    source: "manual_bell_text",
    channel: "Apps",
    observedAt: novemberBell.observedAt,
    rawText: "Notifications Today " + novemberBell.rawText + " 23 hours ago"
  }]);
  const event = parseStudioNotification(input);
  assert.equal(event.videoTitle, "Example Tutorial");
  assert.equal(event.source, "manual_bell_text");
  assert.equal(isPromotableStudioFinishEvent(event), true);
  assert.equal(matchFinishEventToRun(event, [{ ...novemberRun, channel: "Apps" }]).run.testRunId, "november");
  assert.equal(matchFinishEventToRun(event, []).unregistered, true);
  assert.equal(consolidateUnmatchedFinishEvents([event]).events.length, 1);
  for (const rawText of [
    "A/B test inconclusive Example Tutorial",
    "A/B test won AI: We updated your video to use the winner",
    "A/B test won : We updated your video to use the winner",
    "Test finished. Ran from December 1, 2026 to December 10, 2026.",
    "An ordinary sentence about an inconclusive A/B test."
  ]) {
    const weak = parseStudioNotification({ ...input, rawText, videoId: "video", videoTitle: "Example Tutorial" });
    assert.equal(isStudioFinishEvidence(weak), false, rawText);
    assert.equal(matchFinishEventToRun(weak, [novemberRun]).run, null);
    assert.equal(matchFinishEventToRun(weak, []).unregistered, false);
  }
});

const rangeStatus = {
  source: "studio_page_status", structuredStatus: true, videoId: "abcdefghijk",
  notificationId: "page:abcdefghijk:title:range",
  observedAt: "2026-12-13T12:00:00Z",
  rawText: "Title test finished. Ran from December 1, 2026 at 4:00 PM to December 12, 2026 at 5:00 PM."
};
const rangeRun = {
  videoId: rangeStatus.videoId, testType: "title", testRunId: "original",
  startDate: "2026-12-01", finishDate: "2026-12-12"
};

test("verified page ranges match displayed dates, not a reread or guessed timezone", () => {
  const inputs = expandConnectorEventInputs([rangeStatus]);
  assert.equal(inputs.length, 1);
  const event = parseStudioNotification(inputs[0]);
  assert.equal(event.explicitTestType, "title");
  assert.equal(event.occurrencePrecision, "estimated");
  assert.equal(event.occurredAt, "");
  assert.equal(resolveEventOccurredAt(event), "");
  assert.equal(eventOccurrenceWindow(event).earliest, "2026-12-12T03:00:00.000Z");
  const later = parseStudioNotification({ ...rangeStatus, observedAt: "2026-12-21T12:00:00Z" });
  assert.equal(finishEventHash(event), finishEventHash(later));
  const runs = [
    { ...rangeRun, startDate: "2026-12-10", testRunId: "overlapping" },
    { ...rangeRun, finishDate: "2026-12-13", testRunId: "other-end" },
    { ...rangeRun, testType: "thumbnail", testRunId: "other-type" }, rangeRun
  ];
  assert.equal(matchFinishEventToRun(later, runs).run, rangeRun);
  assert.equal(matchFinishEventToRun(later, runs).matchedConfidence, "video_id");
  assert.equal(matchFinishEventToRun(later, [{ ...rangeRun, finishDate: "" }]).run.testRunId, "original");
  assert.deepEqual(suggestFinishEventMatches(later, runs).map(item => item.testRunId), ["original"]);
  const different = { ...event, rawText: event.rawText.replace("December 1,", "December 2,") };
  assert.notEqual(finishEventHash(event), finishEventHash(different));
});

test("verified dates with an explicit offset preserve the instant and local sheet day", () => {
  const event = parseStudioNotification({
    ...rangeStatus,
    rawText: "Test finished. Ran from Dec 1, 2026 at 1:00 AM +03:00 to Dec 12, 2026 at 1:30 AM +03:00."
  });
  assert.equal(event.occurredAt, "2026-12-11T22:30:00.000Z");
  assert.equal(event.occurrencePrecision, "exact");
  assert.equal(matchFinishEventToRun(event, [rangeRun]).run, rangeRun);
  const dateOnly = parseStudioNotification({ ...rangeStatus, rawText: "Test finished. Ran from 2026-12-01 to 2026-12-12" });
  assert.equal(dateOnly.occurrencePrecision, "estimated");
  assert.equal(dateOnly.occurredAt, "");
  assert.equal(matchFinishEventToRun(dateOnly, [rangeRun]).run, rangeRun);
});

test("unverified, incomplete, impossible and reversed ranges do not establish a run", () => {
  assert.equal(matchFinishEventToRun({ ...rangeStatus, structuredStatus: false }, [rangeRun]).run, null);
  for (const text of [
    "December 1 to December 12", "Dec 1, 2026 to Dec 12",
    "December 1, 2026 to February 30, 2027", "February 30, 2026 to December 12, 2026",
    "December 12, 2026 to December 1, 2026", "December 1, 2026 to December 12, 2026 at 5:00 PM PST",
    "December 1, 2026 to December 12, 2026 at 25:00", "December 1, 2027 to December 12, 2027"
  ]) {
    const event = parseStudioNotification({ ...rangeStatus, rawText: "Test finished. Ran from " + text + "." });
    assert.equal(event.occurredAt, "", text);
    assert.equal(event.occurrencePrecision, "unknown", text);
    assert.equal(matchFinishEventToRun(event, [rangeRun]).run, null, text);
    assert.equal(finishEventHash(event), finishEventHash({ ...event, observedAt: "2026-12-22T12:00:00Z" }));
  }
});

test("verified status is required for page evidence, not generic body text", () => {
  const page = { ...novemberBell, source: "studio_page_status" };
  assert.equal(isStudioFinishEvidence(page), false);
  assert.equal(matchFinishEventToRun(page, [novemberRun]).run, null);
  assert.equal(matchFinishEventToRun(page, []).unregistered, false);
  assert.equal(isStudioFinishEvidence({ ...page, verifiedStatusElement: true }), true);
  assert.equal(isStudioFinishEvidence(parseStudioNotification({ ...page, structuredStatus: true })), true);
  assert.equal(isLikelyFinishNotification("My description talks about an A/B test inconclusive result"), false);
});

test("recovery rejects failed and conflicted watchers and uses the same identity as ARIA ingest", () => {
  const tab = {
    tabUrl: "https://studio.youtube.com/channel/" + novemberBell.channelId,
    pageIdentity: { accountHints: ["New notification. " + novemberBell.rawText + " 23 hours ago"] }
  };
  const extract = (fields) => extractAccessibleFinishEventsFromScan({
    checkedAt: novemberBell.observedAt, tabs: [{ ...tab, ...fields }]
  });
  for (const changes of [{ ok: false }, { identityConflict: true }, { channelId: "UCdifferent12345" },
    { expectedChannelId: "UCdifferent12345" }, { observedChannelId: "UCdifferent12345" }]) {
    assert.deepEqual(extract(changes), []);
  }
  const [recovered] = extract({});
  const normal = parseStudioNotification({ ...novemberBell, videoId: "", notificationId: "aria:abcd" });
  assert.equal(finishEventHash(recovered), finishEventHash(normal));
});

test("native IDs survive enrichment while distinct IDs and occurrences survive deduplication", () => {
  const first = { ...novemberBell, notificationId: "native:a" };
  const second = { ...novemberBell, notificationId: "native:b" };
  assert.equal(finishEventHash(first), finishEventHash({ ...first, videoId: "", notificationAge: "1 day ago" }));
  assert.equal(expandConnectorEventInputs([first, second]).length, 2);
  const later = { ...novemberBell, observedAt: "2026-12-24T08:00:00Z" };
  assert.equal(consolidateUnmatchedFinishEvents([novemberBell, later]).events.length, 2);
  const block = novemberBell.rawText + " 1 day ago " + novemberBell.rawText + " 2 weeks ago";
  const expanded = expandConnectorEventInputs([{ ...first, rawText: block }]);
  assert.deepEqual(expanded.map((event) => event.notificationAge), ["1 day ago", "2 weeks ago"]);
});

test("blank finish date stays running instead of becoming a guessed finished item", () => {
  const records = parseSheetRecords({
    spreadsheetId: "sheet",
    sourceKind: "title",
    sheetName: "Jotform",
    today: "2026-06-24",
    values: [
      ["Published Date/ Test Start Date", "Test Finish Date", "Video URL", "Video Title", "Title A", "Title B"],
      ["2026-06-01", "", "https://youtu.be/abc123XYZ_9", "Video", "A title", "B title"]
    ]
  });
  assert.equal(records[0].status, "running");
  assert.equal(records[0].effectiveFinishDate, "");
});

test("sheet inspection reports non-empty tabs without recognizable A/B headers", () => {
  const inspection = inspectWorkbookSheets({
    sourceKind: "thumbnail",
    sheets: [
      {
        title: "New Thumbnail Tests",
        values: [
          ["Date", "Video", "Notes"],
          ["2026-07-01", "How to Preview your Form in Claude AI", "Needs setup"]
        ]
      },
      {
        title: "Jotform",
        values: [
          ["Published Date/ Test Start Date", "Video URL", "Thumbnail A", "Thumbnail B"],
          ["2026-07-01", "https://youtu.be/abc123XYZ_9", "A", "B"]
        ]
      }
    ]
  });
  assert.equal(inspection[0].hasContent, true);
  assert.equal(inspection[0].recognized, false);
  assert.equal(inspection[0].likelyTestData, false);
  assert.equal(inspection[1].recognized, true);
  assert.equal(inspection[1].testType, "thumbnail");
});

test("sheet inspection retains linked workbook identity and skipped policy state", () => {
  const inspection = inspectWorkbookSheets({
    sourceKind: "thumbnail",
    sheets: [{
      title: "Thumbnail Tests 2",
      spreadsheetId: "linked-workbook-id",
      linkedFrom: "Archive index",
      skippedByPolicy: true,
      values: []
    }]
  });
  assert.deepEqual(inspection[0], {
    title: "Thumbnail Tests 2",
    providerTitle: "Thumbnail Tests 2",
    identityVerified: false,
    spreadsheetId: "linked-workbook-id",
    externalTabId: "",
    linkedFrom: "Archive index",
    readStatus: "skipped",
    readError: "",
    skippedByPolicy: true,
    rowCount: 0,
    hasContent: false,
    recognized: false,
    likelyTestData: false,
    testType: "",
    headerRow: 0
  });
});

test("sheet inspection flags unrecognized tabs that still look like A/B test data", () => {
  const inspection = inspectWorkbookSheets({
    sourceKind: "title",
    sheets: [
      {
        title: "New layout",
        values: [
          ["Video", "Variant Alpha", "Variant Beta", "Start Date"],
          ["https://youtube.com/watch?v=abc123xyz89", "First title", "Second title", "2026-07-01"]
        ]
      }
    ]
  });
  assert.equal(inspection[0].recognized, false);
  assert.equal(inspection[0].likelyTestData, true);
});

test("B/C title metadata change creates applied-change event, but A does not", () => {
  const base = {
    testRunId: "run",
    videoId: "abc123",
    channel: "Jotform",
    testType: "title",
    status: "running",
    options: {
      A: "Original title",
      B: "Better title"
    },
    currentYoutubeTitle: "Better title"
  };
  const event = detectAppliedChange(base);
  assert.equal(event.detectedOutcome, "applied_b");
  assert.equal(event.result, "unknown");
  assert.equal(event.youtubeAppliedVariant, "B");
  assert.equal(event.source, "metadata");
  assert.equal(detectAppliedChange({ ...base, currentYoutubeTitle: "Original title" }), null);
});

test("A or no-clear without notification stays unconfirmed", () => {
  const event = detectAppliedChange({
    testRunId: "run",
    videoId: "abc123",
    channel: "Jotform",
    testType: "title",
    status: "running",
    options: {
      A: "Original title",
      B: "Better title"
    },
    currentYoutubeTitle: "Original title"
  });
  assert.equal(event, null);
});
