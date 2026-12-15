import { canonicalChannelName } from "./channels.mjs";

export function normalizeChannelFilters(value) {
  const raw = Array.isArray(value) ? value : [value];
  return raw
    .map((item) => String(item || "").trim())
    .filter((item) => item && item !== "all");
}

export function pruneChannelFilters(selected = [], available = []) {
  const allowed = new Set((available || []).map((item) => String(item || "").trim()).filter((item) => item && item !== "all"));
  return normalizeChannelFilters(selected).filter((item) => allowed.has(item));
}

export function matchesScanFilters(record, filters) {
  if (filters.testType && record.testType !== filters.testType) return false;
  if (!filters.channels?.length) return true;
  const owner = normalizeText(record.youtubeChannelTitle || record.channel || record.sheetName);
  const id = record.youtubeChannelId || "";
  return filters.channels.some(channel => {
    const label = normalizeText(channel);
    const ids = filters.channelIds?.get(label);
    if (id && ids?.size) return ids.size === 1 && ids.has(id);
    return Boolean(owner && label === owner);
  });
}

export function watcherChannelIds(watchers = []) {
  const byName = new Map();
  for (const {label, url} of watchers) {
    const name = normalizeText(label);
    const id = url?.match(/^https:\/\/studio\.youtube\.com\/channel\/(UC[\w-]{22})(?:[/?#]|$)/)?.[1];
    if (!id || !name) continue;
    if (!byName.has(name)) byName.set(name, new Set());
    byName.get(name).add(id);
  }
  return byName;
}

export function matchesPreEnrichmentScanFilters(record, filters) {
  if (matchesScanFilters(record, filters)) return true;
  if (filters.testType && record.testType !== filters.testType) return false;

  // Either workbook may contain videos from multiple channels or renamed tabs.
  // A tab name cannot veto a video before its owner is resolved.
  return Boolean(filters.channels?.length && (record.videoId || record.sourceKind === "thumbnail" ||
    record.troubles?.some(issue => issue.code === "conflicting_video_ids")));
}

export function matchesPostEnrichmentScanFilters(record, filters) {
  return matchesScanFilters(record, filters);
}

function normalizeText(value) {
  return String(canonicalChannelName(value) || value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}
