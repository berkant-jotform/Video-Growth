import { requireConnector } from "@/lib/connector-auth.js";
import { badRequest, errorJson, json } from "@/lib/http.js";
import { listKnownYouTubeChannels } from "@/lib/repository.js";
import { resolveWatcherTabsFromRuns } from "@/lib/finish-events.mjs";
import { verifyCase } from "@/lib/verify-case.js";
import { dispatchAlerts } from "@/lib/dispatch-alerts.js";

export async function POST(request) {
  try {
    const config = await requireConnector(request);
    const body = await request.json().catch(() => null);
    if (!body || JSON.stringify(body).length > 16000) throw badRequest("Invalid verification.");
    const allowed = resolveWatcherTabsFromRuns(config.connectorWatcherTabs,await listKnownYouTubeChannels())
      .flatMap(tab => tab.url.match(/\/channel\/(UC[\w-]{22})$/)?.[1] || []);
    const result = await verifyCase(body,config.connectorDevice?.connectorId || body.connectorId,allowed);
    dispatchAlerts();
    return json({ok:true,...result});
  } catch (error) { return errorJson(error); }
}
