import { buildUnregisteredRuns, enrichUnregisteredRun } from "@/lib/unmatched-studio-runs.mjs";
import { queueStamp } from "@/lib/queue-stamp.js";
import { requireSession } from "@/lib/auth.js";
import { applyChannelLogoFallbacks, loadConfiguredChannelLogos } from "@/lib/channel-logos.js";
import { getAppConfig } from "@/lib/config.js";
import {
  getConnectorStatus,
  listFinishSignalMatchCandidates,
  listQueue,
  listRecentResolvedFinishSignals,
  listUnmatchedFinishEvents,
  summarizeQueue
} from "@/lib/repository.js";
import { errorJson, json } from "@/lib/http.js";
import { fetchYouTubeVideoMetadata } from "@/lib/youtube.js";

export const runtime = "nodejs";

export async function GET() {
  try {
    await requireSession();
    const stamp = await queueStamp();
    const status = getConnectorStatus({ includeHistory: true });
    const [runs, unmatchedEvents, connectorStatus, config, recentResolved] = await Promise.all([
      status.then(listQueue),
      listUnmatchedFinishEvents(),
      status,
      getAppConfig(),
      listRecentResolvedFinishSignals()
    ]);
    const videoIds = [...new Set(unmatchedEvents.map((event) => event.videoId).filter(Boolean))];
    // A preview service outage must not hide Studio finishes or block decisions.
    const [channelLogos, matchCandidates, metadata] = await Promise.all([
      loadConfiguredChannelLogos(config).catch(() => ({})),
      unmatchedEvents.length ? listFinishSignalMatchCandidates() : [],
      videoIds.length ? fetchYouTubeVideoMetadata(videoIds, config.youtubeApiKey).catch(() => ({})) : {}
    ]);
    const projected = buildUnregisteredRuns(unmatchedEvents, matchCandidates);
    const unregisteredRuns = projected.map((run) => enrichUnregisteredRun(run, metadata));
    const runsWithLogos = applyChannelLogoFallbacks([...runs, ...unregisteredRuns], channelLogos);
    return json({
      ok: true,
      runs: runsWithLogos,
      stamp,
      channelLogos,
      queueRevision: runs.revision,
      unmatchedEvents: [],
      connectorStatus,
      recentResolved,
      summary: summarizeQueue(runsWithLogos)
    }, { headers: { "Cache-Control":"private, no-store" } });
  } catch (error) {
    return errorJson(error);
  }
}
