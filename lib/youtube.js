import { fetchWithTimeout } from "./fetch.js";
import { canonicalChannelName } from "./channels.mjs";
import { headerIndex, parseSheetRecords } from "./domain.mjs";

const YOUTUBE_BASE_URL = "https://www.googleapis.com/youtube/v3";
const SEARCH_CACHE_TTL_MS = 15 * 60 * 1000;
const searchCache = new Map();
const videoMetadataCache = new Map();

// In an XLSX export the visible video URL and the embedded hyperlink can
// disagree. Only resolve a single URL cell when *both* titles are available.
function conflictingLinks(record) {
  if (record.videoId || record.testType !== "title" ||
      !record.troubles?.some(item => item.code === "conflicting_video_ids")) return null;
  const { headers, row } = record.sourcePayload || {};
  if (!Array.isArray(headers) || !Array.isArray(row)) return null;
  const index = headerIndex(headers, ["Video URL", "Video Link", "YouTube URL"]);
  if (index === null) return null;
  const urls = String(row[index]).trim().split(/\s+/);
  const ids = urls.map(url => url.match(/^https:\/\/(?:youtu\.be\/|(?:www\.)?youtube\.com\/watch\?v=)([\w-]{11})(?:[?&#].*)?$/i)?.[1]);
  if (urls.length !== 2 || ids.some(id => !id) || ids[0] === ids[1]) return null;
  return { index, urls, ids };
}

function resolveConflictingLinks(record, links, metadata, today) {
  const normalize = s => String(s || "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
  const options = Object.values(record.options || {}).map(normalize).filter(Boolean);
  if (new Set(options).size < 2 || links.ids.some(id => !metadata[id]?.channelId || !metadata[id].title)) return false;
  const matches = links.ids.filter(id => options.includes(normalize(metadata[id].title)));
  if (matches.length !== 1) return false;
  const payload = record.sourcePayload;
  const row = [...payload.row];
  row[links.index] = links.urls[links.ids.indexOf(matches[0])];
  const values = [payload.headers];
  values[record.rowNumber - 1] = row;
  const [resolved] = parseSheetRecords({ ...payload, values, today });
  if (resolved?.videoId !== matches[0] || !record.startDate || resolved.startDate !== record.startDate ||
      resolved.troubles.some(t => t.code === "conflicting_video_ids")) return false;
  resolved.sourcePayload.row = payload.row;
  resolved.sourcePayload.urlResolution = { candidates: links.ids, matchedBy: "exact_youtube_title" };
  Object.assign(record, resolved);
  return true;
}

export async function enrichWithYouTubeMetadata(records, config, today = new Date().toISOString().slice(0, 10)) {
  if (!config.youtubeApiKey) return { records, warnings: [] };
  const conflicts = new Map();
  const videoIds = Array.from(new Set(records.flatMap(record => {
    const links = conflictingLinks(record);
    if (links) conflicts.set(record, links);
    return links?.ids || (record.videoId ? [record.videoId] : []);
  })));
  const warnings = [];
  const metadata = {};
  const unanswered = new Set();
  for (let idx = 0; idx < videoIds.length; idx += 50) {
    const batch = videoIds.slice(idx, idx + 50);
    const params = new URLSearchParams({
      part: "snippet,statistics",
      id: batch.join(","),
      key: config.youtubeApiKey
    });
    const response = await fetchWithTimeout(`${YOUTUBE_BASE_URL}/videos?${params.toString()}`, {
      headers: { Accept: "application/json" },
      timeoutMs: 15_000
    });
    if (!response.ok) {
      warnings.push(`YouTube metadata skipped for ${batch.length} videos: ${response.status}`);
      for (const id of batch) unanswered.add(id);
      continue;
    }
    const payload = await response.json();
    for (const item of payload.items || []) {
      const snippet = item.snippet || {};
      metadata[item.id] = {
        title: snippet.title || "",
        thumbnailUrl: bestThumbnailUrl(snippet.thumbnails || {}),
        channelId: snippet.channelId || "",
        channelTitle: snippet.channelTitle || "",
        views: Number(item.statistics?.viewCount)
      };
    }
  }
  const channelIds = Array.from(new Set(Object.values(metadata).map((item) => item.channelId).filter(Boolean)));
  const channelMetadata = await fetchChannelMetadata(channelIds, config.youtubeApiKey, warnings);
  for (const record of records) {
    const links = conflicts.get(record);
    if (links && !resolveConflictingLinks(record, links, metadata, today)) {
      warnings.push(`"${record.sheetName}" row ${record.rowNumber}: conflicting links. No unique exact YouTube title match.`);
    }
    const item = metadata[record.videoId];
    if (!item) {
      if (record.videoId) {
        record.troubles ||= [];
        record.troubles.push(unanswered.has(record.videoId) ? {
          severity: "warning",
          code: "youtube_check_failed",
          message: "YouTube did not answer in the last scan, often because the daily API quota ran out. The title and thumbnail shown are from an earlier scan."
        } : {
          severity: "warning",
          code: "youtube_video_unavailable",
          message: "YouTube Data API did not return this video. It may be private, deleted, or inaccessible to the API key."
        });
      }
      continue;
    }
    const channel = channelMetadata[item.channelId] || {};
    record.currentYoutubeTitle = item.title;
    record.youtubeViews = item.views;
    record.currentYoutubeThumbnailUrl = item.thumbnailUrl;
    record.youtubeChannelId = item.channelId || "";
    record.youtubeChannelTitle = channel.title || item.channelTitle;
    record.youtubeChannelThumbnailUrl = channel.thumbnailUrl || "";
    if (record.youtubeChannelTitle) {
      record.channel = canonicalChannelName(record.youtubeChannelTitle) || record.youtubeChannelTitle;
    }
  }
  return { records, warnings };
}

export async function findYouTubeVideoCandidates({ title, channel = "", channelId = "", apiKey, limit = 3 } = {}) {
  if (!apiKey || !title) return [];
  const cacheKey = `${normalizeBasic(title)}|${normalizeBasic(channel)}|${channelId}|${limit}`;
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.fetchedAt < SEARCH_CACHE_TTL_MS) {
    return cached.items;
  }
  const params = new URLSearchParams({
    part: "snippet",
    q: title,
    type: "video",
    maxResults: "5",
    key: apiKey
  });
  if (channelId) params.set("channelId", channelId);
  const response = await fetchWithTimeout(`${YOUTUBE_BASE_URL}/search?${params.toString()}`, {
    headers: { Accept: "application/json" },
    timeoutMs: 15_000
  });
  if (!response.ok) return [];
  const payload = await response.json();
  const items = (payload.items || [])
    .map((item) => {
      const snippet = item.snippet || {};
      const videoId = item.id?.videoId || "";
      const titleMatch = youtubeTitleMatchMetrics(title, snippet.title || "");
      const channelBonus =
        channelId && snippet.channelId === channelId
          ? 0.18
          : channel && normalizeBasic(channel) === normalizeBasic(snippet.channelTitle || "")
            ? 0.12
            : 0;
      return {
        videoId,
        title: snippet.title || "",
        channel: snippet.channelTitle || "",
        channelId: snippet.channelId || "",
        score: Math.min(1, titleMatch.score + channelBonus),
        exactTitle: titleMatch.exact,
        queryCoverage: titleMatch.queryCoverage,
        candidateCoverage: titleMatch.candidateCoverage
      };
    })
    .filter((item) => item.videoId && item.score >= 0.55)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
  searchCache.set(cacheKey, { fetchedAt: Date.now(), items });
  return items;
}

export function youtubeTitleMatchMetrics(requestedTitle, candidateTitle) {
  const requested = normalizeBasic(requestedTitle);
  const candidate = normalizeBasic(candidateTitle);
  if (!requested || !candidate) {
    return { exact: false, queryCoverage: 0, candidateCoverage: 0, score: 0 };
  }
  if (requested === candidate) {
    return { exact: true, queryCoverage: 1, candidateCoverage: 1, score: 1 };
  }
  const left = new Set(requested.split(" ").filter((token) => token.length >= 3));
  const right = new Set(candidate.split(" ").filter((token) => token.length >= 3));
  if (!left.size || !right.size) {
    return { exact: false, queryCoverage: 0, candidateCoverage: 0, score: 0 };
  }
  const overlap = [...left].filter((token) => right.has(token)).length;
  const queryCoverage = overlap / left.size;
  const candidateCoverage = overlap / right.size;
  return {
    exact: false,
    queryCoverage,
    candidateCoverage,
    score: Math.min(queryCoverage, candidateCoverage)
  };
}

// Search results suggest candidates, not identity. A channel bonus cannot
// compensate for missing words, even when the returned title sounds close.
export function isTrustedYouTubeSearchCandidate(event = {}, candidate = {}) {
  if (!candidate.videoId || !candidate.title) return false;
  const title = searchIdentity(event.videoTitle);
  if (!title || title !== searchIdentity(candidate.title)) return false;
  if (event.channelId) return candidate.channelId === event.channelId;
  const channel = canonicalChannelName(event.channel) || event.channel;
  const returned = canonicalChannelName(candidate.channel) || candidate.channel;
  return Boolean(channel && returned && searchIdentity(channel) === searchIdentity(returned));
}

function searchIdentity(text) {
  return String(text || "").normalize("NFKC").toLowerCase()
    .replace(/&amp;/g, "&").replace(/&quot;|&#34;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&/g, " and ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export async function fetchYouTubeVideoMetadata(videoIds = [], apiKey = "") {
  if (!apiKey) return {};
  const ids = Array.from(new Set(videoIds.map((value) => String(value || "").trim()).filter(Boolean)));
  const metadata = {};
  const missing = [];
  for (const videoId of ids) {
    const cached = videoMetadataCache.get(videoId);
    if (cached && Date.now() - cached.fetchedAt < SEARCH_CACHE_TTL_MS) metadata[videoId] = cached.item;
    else missing.push(videoId);
  }
  for (let idx = 0; idx < missing.length; idx += 50) {
    const batch = missing.slice(idx, idx + 50);
    const params = new URLSearchParams({
      part: "snippet",
      id: batch.join(","),
      key: apiKey
    });
    const response = await fetchWithTimeout(`${YOUTUBE_BASE_URL}/videos?${params.toString()}`, {
      headers: { Accept: "application/json" },
      timeoutMs: 15_000
    });
    if (!response.ok) continue;
    const payload = await response.json();
    for (const item of payload.items || []) {
      const snippet = item.snippet || {};
      const resolved = {
        videoId: item.id || "",
        title: snippet.title || "",
        thumbnailUrl: bestThumbnailUrl(snippet.thumbnails || {}),
        channelId: snippet.channelId || "",
        channelTitle: snippet.channelTitle || ""
      };
      metadata[item.id] = resolved;
      videoMetadataCache.set(item.id, { fetchedAt: Date.now(), item: resolved });
    }
  }
  return metadata;
}

const viewsCache = new Map();
export async function fetchYouTubeViews(videoIds, apiKey) {
  const ids = [...new Set(videoIds)];
  const missing = ids.filter(id => !(Date.now() - viewsCache.get(id)?.fetchedAt < 12 * 60 * 60_000));
  for (let idx = 0; idx < missing.length; idx += 50) {
    const params = new URLSearchParams({ part: "snippet,statistics", id: missing.slice(idx, idx + 50).join(","), key: apiKey });
    const response = await fetchWithTimeout(`${YOUTUBE_BASE_URL}/videos?${params}`, {
      headers: { Accept: "application/json" },
      timeoutMs: 15_000
    });
    if (!response.ok) throw Object.assign(new Error(`YouTube did not answer (${response.status}). Try again later.`), { status: 502 });
    for (const item of (await response.json()).items || []) {
      viewsCache.set(item.id, { fetchedAt: Date.now(), title: item.snippet?.title || "",
        publishedAt: item.snippet?.publishedAt || "", views: Number(item.statistics?.viewCount) });
    }
  }
  return Object.fromEntries(ids.filter(id => viewsCache.has(id)).map(id => [id, viewsCache.get(id)]));
}

export async function fetchYouTubeVideoContexts(videoIds = [], apiKey = "") {
  if (!apiKey) return [];
  const ids = Array.from(new Set(videoIds.map((value) => String(value || "").trim()).filter(Boolean)));
  const contexts = [];
  for (let idx = 0; idx < ids.length; idx += 50) {
    const batch = ids.slice(idx, idx + 50);
    const params = new URLSearchParams({
      part: "snippet,contentDetails,liveStreamingDetails,status",
      id: batch.join(","),
      key: apiKey
    });
    const response = await fetchWithTimeout(`${YOUTUBE_BASE_URL}/videos?${params.toString()}`, {
      headers: { Accept: "application/json" },
      timeoutMs: 15_000
    });
    if (!response.ok) {
      throw new Error(`YouTube video context request failed (${response.status}).`);
    }
    const payload = await response.json();
    contexts.push(...(payload.items || []).map(videoContextFromApiItem));
  }
  return contexts;
}

export function parseIsoDurationSeconds(value = "") {
  const match = String(value || "").match(
    /^P(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/
  );
  if (!match) return null;
  const [, days = 0, hours = 0, minutes = 0, seconds = 0] = match;
  return Math.round(
    Number(days) * 86_400 +
    Number(hours) * 3_600 +
    Number(minutes) * 60 +
    Number(seconds)
  );
}

async function fetchChannelMetadata(channelIds, apiKey, warnings) {
  const metadata = {};
  for (let idx = 0; idx < channelIds.length; idx += 50) {
    const batch = channelIds.slice(idx, idx + 50);
    const params = new URLSearchParams({
      part: "snippet",
      id: batch.join(","),
      key: apiKey
    });
    const response = await fetchWithTimeout(`${YOUTUBE_BASE_URL}/channels?${params.toString()}`, {
      headers: { Accept: "application/json" },
      timeoutMs: 15_000
    });
    if (!response.ok) {
      warnings.push(`YouTube channel logos skipped for ${batch.length} channels: ${response.status}`);
      continue;
    }
    const payload = await response.json();
    for (const item of payload.items || []) {
      const snippet = item.snippet || {};
      metadata[item.id] = {
        title: snippet.title || "",
        thumbnailUrl: bestThumbnailUrl(snippet.thumbnails || {})
      };
    }
  }
  return metadata;
}

function bestThumbnailUrl(thumbnails) {
  for (const key of ["maxres", "standard", "high", "medium", "default"]) {
    if (thumbnails[key]?.url) return thumbnails[key].url;
  }
  return "";
}

function videoContextFromApiItem(item) {
  return {
    videoId: item.id || "",
    publishedAt: item.snippet?.publishedAt || "",
    definition: item.contentDetails?.definition || "",
    durationSeconds: parseIsoDurationSeconds(item.contentDetails?.duration),
    liveArchive: Boolean(
      item.liveStreamingDetails?.actualStartTime &&
      item.liveStreamingDetails?.actualEndTime
    ),
    madeForKids:
      typeof item.status?.madeForKids === "boolean"
        ? item.status.madeForKids
        : null,
    privacyStatus: item.status?.privacyStatus || "",
    contextFetchedAt: new Date().toISOString()
  };
}

function normalizeBasic(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
