import { appManagedDecisionKey } from "./app-registry.mjs";
import { eventOccurrenceWindow, isPromotableStudioFinishEvent } from "./finish-events.mjs";

export function priorBellObservation(event, evidence) {
  if (!event.channelId || !event.notificationAge) return null;
  const incoming = {
    source_kind: "app_registry", test_run_id: "incoming", test_id: "incoming",
    source: event.source, channel_id: event.channelId, raw_text: event.rawText,
    video_id: event.videoId, notification_id: event.notificationId, event_count: 1,
    observed_at: event.observedAt, occurred_at: event.occurredAt, notification_age: event.notificationAge,
    precision_hint: event.occurrencePrecision, explicit_type: event.explicitTestType
  };
  const matches = planStudioReplays([...evidence, incoming]).filter(plan => plan.source.test_id === "incoming");
  return matches.length === 1 ? matches[0].target : null;
}

// Relative bell ages change buckets and old connectors assumed "title" for
// untyped notifications. Never use either that default or a title substring
// as proof of identity. A real sheet run can anchor a replay only when it
// already owns that exact bell sentence.
export function planStudioReplays(rows) {
  const groups = new Map();
  for (const row of rows) {
    const text = String(row.raw_text || "").normalize("NFC").replace(/\s+/g, " ").trim().replace(/\.$/, "");
    if (!row.channel_id || !row.test_id || !row.test_run_id || !text) continue;
    const key = JSON.stringify([row.channel_id, text]);
    const group = groups.get(key) || [];
    const time = eventOccurrenceWindow({...row, occurrencePrecision: row.precision_hint});
    group.push({...row, lo: Date.parse(time.earliest), hi: Date.parse(time.latest)});
    groups.set(key, group);
  }
  const plans = [];
  for (const group of groups.values()) {
    if (group.length < 2 || !group.some(r => r.source_kind === "app_registry")) continue;
    if (group.some(r => !Number.isFinite(r.lo) || !Number.isFinite(r.hi) ||
      Number(r.event_count) !== 1 || (r.youtube_channel_id && r.youtube_channel_id !== r.channel_id) ||
      !isPromotableStudioFinishEvent({source: r.source, rawText: r.raw_text, videoId: r.video_id}))) continue;
    const unique = values => new Set(values.filter(Boolean)).size <= 1;
    if (!unique(group.flatMap(r => [r.video_id, r.event_video_id])) ||
        !unique(group.map(r => r.notification_id).filter(id => id && !/^aria:/i.test(id))) ||
        !unique(group.flatMap(r => [r.explicit_type, r.test_type === "unknown" ? "" : r.test_type])) ||
        new Set(group.map(r => r.test_id)).size !== group.length) continue;
    // Require a common intersection. Pairwise chains could swallow a retest.
    if (Math.max(...group.map(r => r.lo)) > Math.min(...group.map(r => r.hi))) continue;
    const anchors = group.filter(r => r.has_decision || r.source_kind !== "app_registry" || r.manual);
    if (anchors.length > 1) continue;
    const target = anchors[0] || group.sort((a,b) => Number(Boolean(b.video_id)) - Number(Boolean(a.video_id)) ||
      Date.parse(a.observed_at) - Date.parse(b.observed_at) || a.test_run_id.localeCompare(b.test_run_id))[0];
    for (const source of group) {
      if (source === target || source.source_kind !== "app_registry" || source.explicit_type && !target.explicit_type) continue;
      plans.push({ source, target });
    }
  }
  return plans;
}

export function planAppManagedConsolidation(runs = []) {
  const groups = new Map();

  for (const run of runs) {
    const key = appManagedGroupKey(run);
    if (!key) continue;
    const group = groups.get(key) || [];
    group.push(run);
    groups.set(key, group);
  }

  return Array.from(groups.values())
    .filter((group) => group.length > 1 &&
      new Set(group.map((run) => run.testRunId)).size === group.length &&
      group.reduce((total, run) => total + Number(run.activeActionCount || 0), 0) <= 1)
    .map((group) => {
      const ranked = [...group].sort(compareCanonicalRuns);
      return {
        canonicalId: ranked[0].testRunId,
        duplicateIds: ranked.slice(1).map((run) => run.testRunId),
        key: appManagedGroupKey(ranked[0])
      };
    });
}

function appManagedGroupKey(run = {}) {
  if (run.sourceKind !== "app_registry" || run.status === "source_removed") return "";
  return run.testRunId ? appManagedDecisionKey(run) : "";
}

function compareCanonicalRuns(left, right) {
  const scoreDifference = canonicalScore(right) - canonicalScore(left);
  if (scoreDifference) return scoreDifference;
  const timeDifference = new Date(right.updatedAt || 0) - new Date(left.updatedAt || 0);
  if (timeDifference) return timeDifference;
  return String(left.testRunId || "").localeCompare(String(right.testRunId || ""));
}

function canonicalScore(run = {}) {
  return (
    (Number(run.activeActionCount || 0) > 0 ? 10_000 : 0) +
    Math.min(100, Number(run.matchedEventCount || 0)) * 100 +
    (run.videoId ? 50 : 0) +
    (run.currentYoutubeTitle ? 20 : 0) +
    (run.youtubeChannelId ? 10 : 0) +
    (run.currentYoutubeThumbnailUrl ? 5 : 0)
  );
}
