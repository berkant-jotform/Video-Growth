import { formatDateOnly } from "./date-only.mjs";
import { canonicalChannelName } from "./channels.mjs";

const STATUS_PRIORITY = {
  action_conflict: 100,
  confirmed_finished: 90,
  applied_change_observed: 80,
  past_due_check: 70,
  running: 50,
  uncovered: 50,
  watching: 40,
  missing_data: 10
};

export function dedupeQueueRuns(runs = []) {
  const clusters = [];
  const byKey = new Map();
  const owners = sheetVideoOwners(runs);

  for (const run of runs) {
    const key = logicalRunKey(run);
    const owner = owners.get(run);
    const candidates = byKey.get(key) || [];
    const cluster = candidates.find(item => run.sourceKind === "app_registry"
      ? item.rows.every(row => sameAppManagedRun(row, run))
      : item.owner === owner);
    if (!cluster) {
      const created = { rows: [run], owner, key };
      candidates.push(created);
      if (key) byKey.set(key, candidates);
      if (key && owner) {
        owner.testCounts.set(run.testType, (owner.testCounts.get(run.testType) || 0) + 1);
      }
      clusters.push(created);
      continue;
    }
    cluster.rows.push(run);
  }

  return clusters.map(({ rows, owner, key }) => {
    const run = mergeDuplicateRuns(rows, owner);
    return {
      ...run,
      duplicateCount: rows.length - 1,
      duplicateSources: uniqueSources(rows.map(sourceReference)),
      possibleRetest: Boolean(key && owner && owner.testCounts.get(run.testType) > 1)
    };
  });
}

// Compare actual YouTube titles, not broad dashboard aliases (or ASCII-only search keys).
function ownerTitle(run) {
  return String(run.youtubeChannelTitle || "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
}

function channelId(run) {
  return String(run.youtubeChannelId || "").trim();
}

function authority(row) {
  return Number(Boolean(channelId(row))) + Number(Boolean(ownerTitle(row)));
}

function compareMetadata(a, b) {
  const aligned = row => Boolean(ownerTitle(row) &&
    canonicalChannelName(row.channel) === canonicalChannelName(row.youtubeChannelTitle));
  const updated = row => new Date(row.updatedAt || 0).getTime() || 0;
  return updated(b) - updated(a) || Number(aligned(b)) - Number(aligned(a)) ||
    String(a.testRunId || "").localeCompare(String(b.testRunId || ""));
}

// Ownership and current YouTube fields belong to the video, not one particular
// workbook copy or retest. Resolve conflicts before attaching any sparse rows.
function sheetVideoOwners(runs) {
  const videos = new Map();
  const owners = new Map();
  for (const run of runs) {
    const videoId = String(run.videoId || "").trim();
    if (!videoId || run.unregistered || run.uncertainVideo || run.sourceKind === "app_registry") continue;
    const rows = videos.get(videoId) || [];
    rows.push(run);
    videos.set(videoId, rows);
  }
  for (const rows of videos.values()) {
    const ids = new Set(rows.map(channelId).filter(Boolean));
    const titles = new Set(rows.map(ownerTitle).filter(Boolean));
    const ambiguous = ids.size > 1 || titles.size > 1 ||
      (ids.size && titles.size && !rows.some(row => channelId(row) && ownerTitle(row)));
    const groups = new Map();
    for (const row of rows) {
      const key = ambiguous ? JSON.stringify([channelId(row), ownerTitle(row)]) :
        !ids.size && !titles.size ? canonicalChannelName(row.channel).toLowerCase() : "";
      const owner = groups.get(key) || { rows: [], testCounts: new Map() };
      owner.rows.push(row);
      groups.set(key, owner);
      owners.set(row, owner);
    }
    for (const owner of groups.values()) {
      owner.rows.sort((a, b) => authority(b) - authority(a) || compareMetadata(a, b));
      owner.metadata = youtubeMetadata(owner.rows);
    }
  }
  return owners;
}

function youtubeMetadata(rows) {
  const metadata = {};
  for (const field of ["youtubeChannelId", "youtubeChannelTitle", "youtubeChannelThumbnailUrl",
    "currentYoutubeTitle", "currentYoutubeThumbnailUrl"]) {
    const source = rows.find(row => String(row[field] || "").trim());
    if (source) metadata[field] = String(source[field]).trim();
  }
  if (metadata.youtubeChannelTitle) metadata.channel = canonicalChannelName(metadata.youtubeChannelTitle);
  return metadata;
}

export function logicalRunKey(run) {
  if (!run || run.unregistered || run.uncertainVideo) return "";
  const videoId = String(run.videoId || "").trim();
  const testType = String(run.testType || "").trim();
  if (run.sourceKind === "app_registry") {
    const occurrence = String(run.occurrenceId || "").trim();
    const event = String(run.finishEventId || run.eventId || "").trim();
    if (!occurrence && !event) return "";
    return JSON.stringify(["studio-only", occurrence, event, testType]);
  }
  const startDate = formatDateOnly(run.startDate);
  const optionFingerprint = String(run.optionFingerprint || "").trim();
  if (!videoId || !testType || (!startDate && !optionFingerprint)) return "";
  return [videoId, testType, startDate, optionFingerprint].join("|");
}

function mergeDuplicateRuns(rows, owner) {
  // Rank original rows only. Borrowed fields must not increase a stale row's score.
  const ranked = [...rows].sort((a, b) =>
    (STATUS_PRIORITY[b.queueStatus] || 0) - (STATUS_PRIORITY[a.queueStatus] || 0) ||
    runScore(b) - runScore(a) || authority(b) - authority(a) || compareMetadata(a, b));
  const [preferred] = ranked;
  const merged = {
    ...preferred,
    ...(owner?.metadata || (rows.length > 1 ? youtubeMetadata(ranked) : {}))
  };
  if (rows.length > 1) {
    merged.videoTitle ||= ranked.find(row => row.videoTitle)?.videoTitle;
    merged.thumbnailPreviews = {};
    for (const row of ranked) {
      for (const [option, preview] of Object.entries(row.thumbnailPreviews || {})) {
        if (preview) merged.thumbnailPreviews[option] ||= preview;
      }
    }
    const resolved = ranked.find(row => row.videoId);
    if (!merged.videoId && resolved) {
      merged.videoId = resolved.videoId;
      merged.videoUrl = resolved.videoUrl;
      merged.studioUrl = resolved.studioUrl;
    }
  }
  // Name-only coverage from an old workbook channel cannot follow an ownership
  // correction. Keep the receipt as one unit, scoped to this run and test type.
  const correctedOwner = channelId(preferred) !== channelId(merged) ||
    (!channelId(merged) && canonicalChannelName(preferred.channel) !== canonicalChannelName(merged.channel));
  if (correctedOwner && rows.some(row => typeof row.connectorCovered === "boolean")) {
    const proof = ranked.find(row => channelId(merged) ? channelId(row) === channelId(merged) :
      canonicalChannelName(row.channel) === merged.channel);
    merged.connectorCovered = Boolean(proof?.connectorCovered);
    merged.connectorActorName = merged.connectorCovered ? proof.connectorActorName || "" : "";
    merged.connectorLastSeenAt = merged.connectorCovered ? proof.connectorLastSeenAt || "" : "";
    if (["watching", "uncovered"].includes(merged.queueStatus)) {
      merged.queueStatus = merged.connectorCovered ? "watching" : "uncovered";
    }
  }
  return merged;
}

function runScore(run) {
  const finishSignal = run.finishEventId ? 20 : 0;
  const currentMetadata = run.currentYoutubeTitle ? 5 : 0;
  const optionCount = Object.values(run.options || {}).filter(Boolean).length;
  const troublePenalty = Array.isArray(run.troubles) ? run.troubles.length : 0;
  const resolvedVideo = run.videoId ? 10 : 0;
  return finishSignal + currentMetadata + resolvedVideo + optionCount - troublePenalty;
}

function sameAppManagedRun(left, right) {
  if (left?.sourceKind !== "app_registry" || right?.sourceKind !== "app_registry") return false;
  if (left.testId && right.testId && left.testId !== right.testId) return false;
  if (channelId(left) && channelId(right) && channelId(left) !== channelId(right)) return false;
  if (ownerTitle(left) && ownerTitle(right) && ownerTitle(left) !== ownerTitle(right)) return false;
  if (left.videoId && right.videoId) return left.videoId === right.videoId;
  const leftTitles = titleCandidates(left);
  const rightTitles = titleCandidates(right);
  if (!leftTitles.some((title) => rightTitles.includes(title))) return false;
  const leftChannel = normalizeText(left.youtubeChannelTitle || left.channel);
  const rightChannel = normalizeText(right.youtubeChannelTitle || right.channel);
  const unknownChannel = (value) => !value || value === "unknown source" || value === "account" || value === "channel";
  if (unknownChannel(leftChannel) || unknownChannel(rightChannel)) return true;
  if (leftChannel === rightChannel) return true;
  return Boolean(left.youtubeChannelId && left.youtubeChannelId === right.youtubeChannelId);
}

function titleCandidates(run) {
  return Array.from(new Set([run?.currentYoutubeTitle, run?.videoTitle].map(normalizeText).filter(Boolean)));
}

function sourceReference(run) {
  return {
    spreadsheetId: String(run.spreadsheetId || ""),
    sheetName: String(run.sheetName || ""),
    rowNumber: Number(run.rowNumber || 0)
  };
}

function uniqueSources(sources) {
  const seen = new Set();
  return sources.filter((source) => {
    const key = `${source.spreadsheetId}|${source.sheetName}|${source.rowNumber}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function normalizeText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
