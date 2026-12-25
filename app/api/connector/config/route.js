import { requireConnector } from "@/lib/connector-auth.js";
import { json, errorJson } from "@/lib/http.js";
import { listConnectorActiveRuns, listDueRuns, listKnownYouTubeChannels } from "@/lib/repository.js";
import { revisionRead } from "@/lib/revision-read.mjs";
import { LATEST_EXTENSION_VERSION } from "@/lib/app-version.js";
import { resolveWatcherTabsFromRuns } from "@/lib/finish-events.mjs";
import crypto from "node:crypto";

export const runtime = "nodejs";

// Every idle browser on 2.2.0-2.2.5 calls this once a minute, but only a deep scan reads the test list.
const readActiveRuns = revisionRead(listConnectorActiveRuns, { ttlMs: 60 * 60000 });

export async function GET(request) {
  try {
    const config = await requireConnector(request);
    const tests = new URL(request.url).searchParams.get("tests");
    const dueOff = process.env.DISABLE_TARGETED_CHECKS === "1";
    const [runs, knownChannels] = await Promise.all([
      tests === "0" || (tests === "due" && dueOff) ? [] :
        readActiveRuns("active").then(active => tests === "due" ? listDueRuns(active) : active),
      listKnownYouTubeChannels()
    ]);
    const watcherTabs = resolveWatcherTabsFromRuns(config.connectorWatcherTabs, knownChannels);
    const configRevision = crypto.createHash("sha256").update(JSON.stringify({
      channels: config.connectorChannels,
      watcherTabs,
      runtime: config.extensionRuntimeConfig
    })).digest("hex").slice(0, 16);
    return json({
      ok: true,
      targetedVerification: process.env.DISABLE_TARGETED_CHECKS !== "1",
      channels: config.connectorChannels,
      watcherTabs,
      configRevision,
      pollMinutes: config.extensionRuntimeConfig?.passiveScanMinutes || 60,
      commandPollMinutes: config.extensionRuntimeConfig?.commandPollMinutes || 1,
      startupCatchupMinutes: config.extensionRuntimeConfig?.startupCatchupMinutes || 20,
      latestExtensionVersion: LATEST_EXTENSION_VERSION,
      capabilitiesRequired: {
        durableJobs: true,
        acknowledgedOutbox: true,
        ownedWatchers: true,
        exactChannelIdentity: true,
        remoteProfiles: true,
        remoteWatcherSync: true,
        verifiedBellCoverage: true,
        retestAwareDedupe: true
      },
      activeTests: runs.map((run) => ({
        testRunId: run.testRunId,
	        videoId: run.videoId,
	        channel: run.channel,
	        youtubeChannelId: run.youtubeChannelId || "",
	        testType: run.testType,
        videoTitle: run.videoTitle || run.currentYoutubeTitle,
        studioUrl: run.studioUrl,
        options: run.options,
        startDate: run.startDate,
        source: {
          sheetName: run.sheetName,
          rowNumber: run.rowNumber
        }
      })),
      // Extensions only check that this reply names their own device.
      connectorStatus: config.connectorDevice?.connectorId ? [{ connectorId: config.connectorDevice.connectorId }] : []
    });
  } catch (error) {
    return errorJson(error);
  }
}
