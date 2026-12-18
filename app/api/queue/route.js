import { enrichUnregisteredRun } from "@/lib/unmatched-studio-runs.mjs";
import { listInbox } from "@/lib/inbox.js";
import { queueStamp } from "@/lib/queue-stamp.js";
import { revisionRead } from "@/lib/revision-read.mjs";
import { requireSession } from "@/lib/auth.js";
import { applyChannelLogoFallbacks, loadConfiguredChannelLogos } from "@/lib/channel-logos.js";
import { getAppConfig } from "@/lib/config.js";
import {
  getConnectorStatus,
  listRecentResolvedFinishSignals,
  summarizeQueue
} from "@/lib/repository.js";
import { errorJson, json } from "@/lib/http.js";
import { fetchYouTubeVideoMetadata } from "@/lib/youtube.js";

export const runtime = "nodejs";
const readRuns = revisionRead(listInbox, { ttlMs: 30000 });

export async function GET() {
  try {
    await requireSession();
    const stamp = await queueStamp();
    const status = getConnectorStatus({ includeHistory: true });
    const [runs, connectorStatus, config, recentResolved] = await Promise.all([
      status.then(snapshot => readRuns(stamp, snapshot)),
      status,
      getAppConfig(),
      listRecentResolvedFinishSignals()
    ]);
    const videoIds = [...new Set(runs.filter(r => r.unregistered).map(r => r.videoId).filter(Boolean))];
    // A preview service outage must not hide Studio finishes or block decisions.
    const [channelLogos, metadata] = await Promise.all([
      loadConfiguredChannelLogos(config).catch(() => ({})),
      videoIds.length ? fetchYouTubeVideoMetadata(videoIds, config.youtubeApiKey).catch(() => ({})) : {}
    ]);
    const runsWithLogos = applyChannelLogoFallbacks(runs.map(r => r.unregistered ? enrichUnregisteredRun(r, metadata) : r), channelLogos);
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
