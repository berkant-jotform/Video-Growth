import { eventOccurrenceWindow, isPromotableStudioFinishEvent } from "./finish-events.mjs";
import { explicitFinishEventTestType } from "./result-semantics.mjs";
import { isTrustedYouTubeSearchCandidate } from "./youtube.js";

const bellSources = new Set(["studio_accessibility_label", "studio_bell", "notification_row"]);
const videoId = /^[\w-]{11}$/;
const clean = value => String(value ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
const timestamp = value => value ? new Date(value).getTime() : NaN;

// Only a whole, single Studio sentence supplies a title. Do not use the
// suggested video's metadata, substring matching, or the current title.
function resultTitle(row) {
  const text = clean(row.raw_text);
  const match = text.match(/^(?:New notification[.:] )?(?:(?:Title|Thumbnail) )?A\/B test (won|performed well for all|inconclusive) (.+): (We updated your video to use the winner|Results with very similar performance|The test completed with no winner|Not enough (?:views|impressions|data|traffic) to (?:determine|declare) a winner)\.?$/i);
  if (!match || /A\/B test (won|performed well for all|inconclusive)\b|\.{3}|…/i.test(match[2])) return "";
  const outcome = /^We /i.test(match[3]) ? "won" : /^Results /i.test(match[3]) ? "performed well for all" : "inconclusive";
  return match[1].toLowerCase() === outcome ? match[2] : "";
}

function singleObservation(row) {
  return row.event_id && row.test_run_id && row.test_id && Number(row.event_count) === 1 &&
    row.manual === false && !row.manually_ignored && !/manual/i.test(row.matched_confidence || "");
}

function sameChannel(row, channel) {
  return [row.channel_id, row.verified_channel_id, row.youtube_channel_id].every(id => !id || id === channel);
}

function isReplayCandidate(row, title) {
  if (!title || !singleObservation(row) || row.source_kind !== "app_registry" || !bellSources.has(row.source) ||
      (row.processing_status && row.processing_status !== "matched") ||
      row.has_decision !== false || row.action_id || row.action_at || row.reviewed_at ||
      row.search_origin !== "youtube_search" || !Object.hasOwn(row, "evidence_video_id") || row.evidence_video_id ||
      !videoId.test(row.video_id || "") || (row.event_video_id && row.event_video_id !== row.video_id) ||
      !row.channel_id || !sameChannel(row, row.channel_id) || row.possible_retest ||
      (row.notification_url && row.notification_url !== "https://studio.youtube.com/channel/" + row.channel_id) ||
      (row.historical_title && clean(row.historical_title) !== title) ||
      !isPromotableStudioFinishEvent({ source: row.source, rawText: row.raw_text })) return false;
  return !isTrustedYouTubeSearchCandidate({ videoTitle: title, channelId: row.channel_id },
    { videoId: row.video_id, title: row.search_title, channelId: row.channel_id });
}

function reviewedOriginal(target, source) {
  // Legacy page observations were filtered before linkage. The projected
  // test IDs belong to the independently reviewed run, not the ignored event.
  if (!singleObservation(target) || target.has_decision !== true || !target.action_id ||
      target.source !== "studio_page_status" || target.processing_status !== "ignored" ||
      target.matched_confidence !== "filtered_noise" || target.raw_text !== "A/B Testing titles Results ready" ||
      target.test_type !== "title" || target.source_kind === "thumbnail" ||
      target.test_id === source.test_id || target.test_run_id === source.test_run_id || target.event_id === source.event_id ||
      target.channel_id !== source.channel_id || target.verified_channel_id !== source.channel_id ||
      !sameChannel(target, source.channel_id) ||
      target.search_origin === "youtube_search" || !videoId.test(target.video_id || "") || target.video_id === source.video_id ||
      target.notification_url !== "https://studio.youtube.com/video/" + target.video_id + "/edit" ||
      target.event_video_id !== target.video_id ||
      (target.evidence_video_id && target.evidence_video_id !== target.video_id)) return false;
  if (source.notification_id?.startsWith("native:") && target.notification_id?.startsWith("native:") &&
      source.notification_id !== target.notification_id) return false;
  const rawText = clean(source.raw_text).replace(/^New notification[.:] /i, "");
  return [target.explicit_type, source.explicit_type, source.test_type, explicitFinishEventTestType({rawText})]
    .every(type => !type || type === "unknown" || type === "title");
}

function consistentTiming(source, target) {
  const seen = timestamp(target.observed_at);
  const first = timestamp(target.first_seen);
  const action = timestamp(target.action_at);
  const replay = timestamp(source.observed_at);
  if (!(first <= seen && seen < action && action < replay)) return false;
  if (target.reviewed_at && !(seen < timestamp(target.reviewed_at) && timestamp(target.reviewed_at) < replay)) return false;
  // The edit-page observation is not an exact finish time. Intersect the
  // floored age bucket with the run's known lifetime up to results ready.
  const age = eventOccurrenceWindow({ observed_at: source.observed_at, notification_age: source.notification_age });
  const lo = timestamp(age.earliest), hi = timestamp(age.latest);
  if (!(lo <= seen && first <= hi && hi < action)) return false;
  if (source.precision_hint !== "exact") return true;
  const exact = timestamp(source.occurred_at);
  return Math.max(first, lo) <= exact && exact <= Math.min(seen, hi);
}

// Read-only quarantine suggestions, never a transfer of identity or decision.
// Callers must supply competing history and later runs, not just the chosen IDs.
export function planHistoricalBellReplays(rows) {
  const plans = [];
  for (const source of rows) {
    const title = resultTitle(source);
    if (!isReplayCandidate(source, title)) continue;
    const matches = rows.filter(row => row !== source && clean(row.historical_title) === title &&
      [row.verified_channel_id, row.channel_id, row.youtube_channel_id].includes(source.channel_id));
    if (matches.length !== 1) continue;
    const [target] = matches;
    if (!reviewedOriginal(target, source) || !consistentTiming(source, target)) continue;
    const conflict = rows.some(row => {
      if (row === source || row === target) return false;
      if ([source.test_id, target.test_id].includes(row.test_id) ||
          [source.event_id, target.event_id].includes(row.event_id)) return true;
      if (row.channel_id === source.channel_id && resultTitle(row) === title) return true;
      if (![row.video_id, row.event_video_id, row.evidence_video_id].includes(target.video_id)) return false;
      const when = timestamp(row.observed_at || row.first_seen || row.start_date);
      return !Number.isFinite(when) || when >= timestamp(target.first_seen);
    });
    if (!conflict) plans.push({source, target});
  }
  return plans;
}
