import { matchesVideoSearch, variantSearchFields } from "./video-search.mjs";

export function matchesDetectorSearch(run = {}, channel = "", query = "") {
  if (!query) return true;
  return matchesVideoSearch(query, run.videoId, [
    run.videoTitle,
    run.currentYoutubeTitle,
    channel,
    run.channel,
    run.youtubeChannelTitle,
    run.caseId,
    run.caseReason,
    run.verificationStatus,
    run.result,
    run.explicitWinnerVariant,
    run.highestShareVariant,
    ...variantSearchFields(run.options)
  ]);
}
