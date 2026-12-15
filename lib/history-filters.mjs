import { canonicalChannelName, compareChannels } from "./channels.mjs";
import { matchesVideoSearch, normalizeSearch, variantSearchFields } from "./video-search.mjs";

export function historyFilterOptions(items = []) {
  return {
    channels: Array.from(
      new Set(items.map((item) => displayHistoryChannel(item.channel)).filter(Boolean))
    ).sort(compareChannels),
    actions: Array.from(
      new Set(items.map((item) => String(item.action?.action || "").trim()).filter(Boolean))
    ).sort()
  };
}

export function filterHistoryItems(items = [], filters = {}) {
  const search = String(filters.search || "").trim();
  const channel = String(filters.channel || "all");
  const action = String(filters.action || "all");
  const testType = String(filters.testType || "all").toLowerCase();
  const selectedChannel = normalizeSearch(displayHistoryChannel(channel));

  return items.filter((item) => {
    if (
      channel !== "all" &&
      normalizeSearch(displayHistoryChannel(item.channel)) !== selectedChannel
    ) {
      return false;
    }
    if (action !== "all" && item.action?.action !== action) return false;
    if (
      testType !== "all" &&
      String(item.testType || "").toLowerCase() !== testType
    ) {
      return false;
    }
    if (search && !matchesVideoSearch(search, item.videoId, historySearchFields(item))) return false;
    return true;
  });
}

export function displayHistoryChannel(value) {
  return canonicalChannelName(value) || String(value || "").trim() || "Unknown channel";
}

function historySearchFields(item) {
  return [
    item.videoTitle,
    item.currentYoutubeTitle,
    ...variantSearchFields(item.options),
    item.channel,
    displayHistoryChannel(item.channel),
    item.testType,
    item.caseId,
    item.caseReason,
    item.reason,
    item.resolutionId || item.action?.resolutionId,
    item.testRunId,
    item.action?.action,
    item.action?.actorName,
    item.action?.note
  ];
}
