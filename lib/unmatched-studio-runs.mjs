import { inferFinishEventTestType } from "./app-registry.mjs";
import { canonicalChannelName } from "./channels.mjs";
import {
  consolidateUnmatchedFinishEvents,
  parseStudioNotification,
  suggestFinishEventMatches
} from "./finish-events.mjs";

const noMatch = "Studio finish notification confirmed. No unique match to a test run.";

export function studioVideoLink(videoId) {
  return typeof videoId === "string" && /^[A-Za-z0-9_-]{11}$/.test(videoId)
    ? `https://studio.youtube.com/video/${videoId}/edit`
    : "https://studio.youtube.com";
}

export function buildUnregisteredRuns(events = [], matchCandidates = []) {
  const eligible = events.filter((event) => event.eventId &&
    (!event.processingStatus || event.processingStatus === "unmatched"));
  return consolidateUnmatchedFinishEvents(eligible).events.map((event) =>
    finishEventToUnregisteredRun(event, matchCandidates));
}

// Dashboard-only metadata may decorate the observed video, never identify a test.
export function enrichUnregisteredRun(run, metadata) {
  const item = run.videoId && metadata?.[run.videoId];
  if (!item || (run.youtubeChannelId && item.channelId && run.youtubeChannelId !== item.channelId)) return run;
  const channel = run.channel === "Unknown source"
    ? canonicalChannelName(item.channelTitle) || run.channel : run.channel;
  return {
    ...run, channel,
    youtubeChannelId: run.youtubeChannelId || item.channelId || "",
    youtubeChannelTitle: item.channelTitle || run.youtubeChannelTitle,
    currentYoutubeTitle: item.title || run.currentYoutubeTitle,
    currentYoutubeThumbnailUrl: item.thumbnailUrl || ""
  };
}

function finishEventToUnregisteredRun(event, matchCandidates) {
  const reparsedEvent = parseStudioNotification(event);
  // A parsed URL, search result or suggested sheet row is not video evidence.
  const supplied = event.evidenceVideoId != null && event.evidenceVideoId !== event.videoId
    ? "" : event.videoId;
  const studioUrl = studioVideoLink(supplied);
  const videoId = studioUrl === "https://studio.youtube.com" ? "" : supplied;
  const title = reparsedEvent.videoTitle || videoId || "Studio finish notification";
  const rawChannel = String(event.channel || "").trim();
  const channel = /^(?:account|channel|unknown source)$/i.test(rawChannel)
    ? "Unknown source" : canonicalChannelName(rawChannel) || "Unknown source";
  // Only same-video alternatives are available for explicit manual review.
  const suggestions = videoId ? suggestFinishEventMatches({ ...event, videoId },
    matchCandidates.filter((run) => run.videoId === videoId), { limit: 2 }) : [];
  return {
    testRunId: `finish_event:${event.eventId}`,
    finishEventId: event.eventId,
    unregistered: true,
    notificationOnly: true,
    videoId,
    sourceKind: "studio_signal",
    spreadsheetId: "",
    sheetName: "No unique match",
    rowNumber: 0,
    testType: inferFinishEventTestType(event),
    channel,
    youtubeChannelId: event.channelId || "",
    videoTitle: title,
    videoUrl: "",
    studioUrl,
    startDate: "",
    finishDate: "",
    effectiveFinishDate: "",
    overdueDays: 0,
    status: "unregistered_signal",
    queueStatus: "confirmed_finished",
    detectedOutcome: event.detectedOutcome || "",
    suggestedWinner: "",
    winnerReason: noMatch,
    result: reparsedEvent.result || "unknown",
    resultEvidence: reparsedEvent.resultEvidence || "unknown",
    resultSemanticsVersion: reparsedEvent.resultSemanticsVersion || "",
    explicitWinnerVariant: reparsedEvent.explicitWinnerVariant || "",
    highestShareVariant: "",
    operationalDecision: "",
    youtubeAppliedVariant: "",
    inconclusiveReason: reparsedEvent.inconclusiveReason || "",
    inconclusiveReasonEvidence: reparsedEvent.inconclusiveReasonEvidence || "",
    signalResolution: {
      state: "no_unique_match",
      reason: noMatch,
      suggestionCount: suggestions.length,
      bestSuggestion: null,
      suggestions
    },
    options: {},
    watchTimeShare: {},
    troubles: [{ severity: "warning", code: "no_unique_match", message: noMatch }],
    thumbnailPreviews: {},
    currentYoutubeTitle: "",
    currentYoutubeThumbnailUrl: "",
    youtubeChannelTitle: channel === "Unknown source" ? "" : channel,
    youtubeChannelThumbnailUrl: "",
    possibleRetest: false,
    driftedAt: "",
    driftReason: "",
    latestAction: "",
    latestActor: "",
    latestActionAt: "",
    finishEventSource: event.source || "studio_bell",
    finishEventText: event.rawText || "",
    finishEventUrl: "",
    finishEventOutcome: event.detectedOutcome || "",
    finishEventAt: event.observedAt || "",
    finishEventNotificationAge: notificationAgeLabel(event.notificationAge),
    matchedConfidence: "unmatched",
    finishEventOccurredAt: reparsedEvent.occurredAt || "",
    connectorCovered: false,
    connectorLastSeenAt: event.observedAt || "",
    connectorActorName: event.actorName || ""
  };
}

function notificationAgeLabel(value) {
  if (!value) return "";
  if (typeof value === "object") {
    if (value.label) return String(value.label);
    if (value.days != null && value.days !== "" && Number.isFinite(Number(value.days))) {
      const days = Number(value.days);
      return `${days} day${days === 1 ? "" : "s"} ago`;
    }
    return "";
  }
  const text = String(value);
  if (text.startsWith("{")) {
    try {
      return notificationAgeLabel(JSON.parse(text));
    } catch {}
  }
  return text;
}
