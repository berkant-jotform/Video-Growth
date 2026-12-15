import { requireSession } from "@/lib/auth.js";
import { hasSensitiveAdmin, requireSensitiveAdmin, auditAdmin, adminError, adminJson } from "@/lib/sensitive-admin.js";
import { listNotificationProfiles, saveNotificationProfiles } from "@/lib/notification-profiles.js";

export const runtime = "nodejs";

export async function GET() {
  try {
    const session = await requireSession();
    const admin = await hasSensitiveAdmin();
    const profiles = await listNotificationProfiles();
    if (!admin) {
      // Detector needs only this session's browser filters, never delivery settings.
      const own = profiles.filter(p => p.enabled &&
        p.displayName?.trim().toLowerCase() === session.actorName.trim().toLowerCase());
      return adminJson({ ok: true, locked: true, profiles: own.map(({ rules = {} }) => ({
        displayName: session.actorName, enabled: true,
        rules: { channels: rules.channels, testTypes: rules.testTypes, statuses: rules.statuses }
      })) });
    }
    return adminJson({ ok: true, locked: false, profiles: profiles.map(maskWebhook) });
  } catch (error) {
    return adminError(error);
  }
}

export async function POST(request) {
  try {
    const session = await requireSensitiveAdmin(request);
    const body = await request.json();
    if (!Array.isArray(body?.profiles)) return adminJson({ ok: false, error: "Missing profiles." }, { status: 400 });
    const profiles = await saveNotificationProfiles(body.profiles);
    auditAdmin(session, "profiles.saved");
    return adminJson({ ok: true, profiles: profiles.map(maskWebhook) });
  } catch (error) {
    return adminError(error);
  }
}

function maskWebhook(profile) {
  return { ...profile, slackWebhookUrl: profile.slackWebhookUrl ? "********" : "" };
}
