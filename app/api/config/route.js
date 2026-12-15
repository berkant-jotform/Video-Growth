import { getAppConfig, publicConfig, saveAppConfig } from "@/lib/config.js";
import { requireSensitiveAdmin, auditAdmin, adminError, adminJson } from "@/lib/sensitive-admin.js";
import { applySourceTabModes, getConnectorStatus, listKnownYouTubeChannels } from "@/lib/repository.js";
import { databaseConfigured } from "@/lib/db.js";
import { hasActiveConnectorDeviceTokens } from "@/lib/connector-tokens.js";
import { resolveWatcherTabsFromRuns } from "@/lib/finish-events.mjs";
import { changedSourceTabPolicies } from "@/lib/source-tabs.mjs";

export const runtime = "nodejs";

export async function GET() {
  try {
    await requireSensitiveAdmin();
    const [config, connectorStatus, deviceTokensConfigured, knownChannels] = await Promise.all([
      getAppConfig(),
      databaseConfigured() ? getConnectorStatus() : [],
      databaseConfigured() ? hasActiveConnectorDeviceTokens() : false,
      databaseConfigured() ? listKnownYouTubeChannels() : []
    ]);
    return adminJson({ ok: true, config: responseConfig(config, connectorStatus, deviceTokensConfigured, knownChannels) });
  } catch (error) {
    return adminError(error);
  }
}

export async function POST(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    const body = await request.json();
    const previousConfig = await getAppConfig();
    await saveAppConfig(body);
    auditAdmin(session, "settings.saved");
    const [config, connectorStatus, deviceTokensConfigured, knownChannels] = await Promise.all([
      getAppConfig(),
      databaseConfigured() ? getConnectorStatus() : [],
      databaseConfigured() ? hasActiveConnectorDeviceTokens() : false,
      databaseConfigured() ? listKnownYouTubeChannels() : []
    ]);
    if (databaseConfigured()) {
      await applySourceTabModes(changedSourceTabPolicies(previousConfig.sourceTabPolicies, config.sourceTabPolicies));
    }
    return adminJson({ ok: true, config: responseConfig(config, connectorStatus, deviceTokensConfigured, knownChannels) });
  } catch (error) {
    return adminError(error);
  }
}

function responseConfig(config, connectorStatus, deviceTokensConfigured, knownChannels) {
  const result = publicConfig(config);
  result.configured.connectorToken = Boolean(result.configured.connectorToken || deviceTokensConfigured);
  result.resolvedWatcherTabs = resolveWatcherTabsFromRuns(config.connectorWatcherTabs, knownChannels || []);
  return { ...result, connectorStatus };
}
