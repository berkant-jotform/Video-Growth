import { appManagedDecisionKey } from "./app-registry.mjs";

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
