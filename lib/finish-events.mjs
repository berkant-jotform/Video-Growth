import crypto from "node:crypto";
import { extractVideoId } from "./domain.mjs";
import { formatDateOnly } from "./date-only.mjs";
import { canonicalChannelName } from "./channels.mjs";
import {
  classifyStudioResult,
  explicitFinishEventTestType,
  hasConflictingStudioResults,
  RESULT_SEMANTICS_VERSION
} from "./result-semantics.mjs";

export const TOP_CONNECTOR_CHANNELS = ["Jotform", "AI Agents Podcast", "AI Agents"];

export function normalizeMatchText(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function parseConnectorChannels(value) {
  if (Array.isArray(value)) return value.map(String).map((item) => item.trim()).filter(Boolean);
  return String(value || "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseWatcherTabs(value) {
  if (Array.isArray(value)) {
    return dedupeWatcherTabs(value.map(normalizeWatcherTab).filter((item) => item.label || item.url));
  }
  return dedupeWatcherTabs(String(value || "")
    .split(/\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map(parseWatcherTabLine)
    .filter((item) => item.label || item.url));
}

function dedupeWatcherTabs(items) {
  const result = [];
  const indexByTarget = new Map();
  for (const item of items) {
    const targetKey = watcherTargetKey(item.url);
    if (!targetKey || !indexByTarget.has(targetKey)) {
      if (targetKey) indexByTarget.set(targetKey, result.length);
      result.push(item);
      continue;
    }
    const existingIndex = indexByTarget.get(targetKey);
    if (!result[existingIndex].label && item.label) result[existingIndex] = item;
  }
  return result;
}

function watcherTargetKey(value) {
  const target = String(value || "").trim();
  if (!target) return "";
  const channelId = target.match(/(UC[A-Za-z0-9_-]{10,})/i)?.[1];
  if (channelId) return channelId;
  return target.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();
}

function parseWatcherTabLine(line) {
  const separatorIndex = String(line).search(/[|=]/);
  if (separatorIndex < 0) return normalizeWatcherTab({ label: "", target: line });
  return normalizeWatcherTab({
    label: line.slice(0, separatorIndex).trim(),
    target: line.slice(separatorIndex + 1).trim()
  });
}

export function normalizeWatcherTab(item) {
  const label = String(item?.label || item?.channel || "").trim();
  const target = String(item?.target || item?.url || item?.channelId || "").trim();
  if (!target) return { label, url: "" };
  if (/^https:\/\/studio\.youtube\.com\//i.test(target)) {
    const channelId = target.match(/^https:\/\/studio\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{10,})(?:[/?#]|$)/i)?.[1] || "";
    return { label: label || channelId || target, url: channelId ? `https://studio.youtube.com/channel/${channelId}` : "" };
  }
  if (/^UC[A-Za-z0-9_-]{10,}$/i.test(target)) {
    return { label: label || target, url: `https://studio.youtube.com/channel/${target}` };
  }
  if (/^https:\/\/www\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{10,})/i.test(target)) {
    const channelId = target.match(/\/channel\/(UC[A-Za-z0-9_-]{10,})/i)?.[1] || "";
    return { label: label || channelId, url: channelId ? `https://studio.youtube.com/channel/${channelId}` : "" };
  }
  return { label: label || target, url: "" };
}

export function resolveWatcherTabsFromRuns(watcherTabs = [], runs = []) {
  const channelIds = new Map();
  for (const run of runs) {
    const channel = canonicalChannelName(run?.channel || run?.youtubeChannelTitle || "");
    const channelId = String(run?.youtubeChannelId || "").trim();
    if (!channel || !channelId) continue;
    channelIds.set(channel, channelIds.has(channel) && channelIds.get(channel) !== channelId ? "" : channelId);
  }
  return watcherTabs.map((watcher) => {
    if (watcher.url) return { ...watcher, resolvedFrom: "saved" };
    const channel = canonicalChannelName(watcher.label || "");
    const channelId = channelIds.get(channel) || "";
    return {
      ...watcher,
      url: channelId ? `https://studio.youtube.com/channel/${channelId}` : "",
      resolvedFrom: channelId ? "youtube_metadata" : "unresolved"
    };
  });
}

const COMPLETE_RESULT_TAIL = /:\s*(?:we updated your video to use the winner|results? with very similar performance|the test completed with no winner|not enough (?:views|impressions|data|traffic) to (?:determine|declare) a winner)\b/i;
const STATUS_RANGE = /^(?:(?:title|thumbnail|a\/b) )?test finished\.\s*ran from (.{5,180}?) to (.{5,180}?)(?:\. (not enough (?:impressions|views|traffic|data) to (?:declare|determine) a winner|performed similarly|performed the same|no clear winner))?\.?$/i;
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function verifiedRangeText(event) {
  if (event.source !== "studio_page_status" ||
      !(event.verifiedStatusElement === true || event.structuredStatus === true)) return null;
  return String(event.rawText || event.raw_text || "").replace(/\s+/g, " ").trim().match(STATUS_RANGE);
}

function statusEndpoint(value) {
  // Never let Date.parse supply a year, browser timezone or ambiguous numeric date.
  const match = value.match(/^(?:([a-z]+) (\d{1,2}),? (\d{4})|(\d{4}-\d{2}-\d{2}))(?:(?: at | |T)(\d{1,2}):(\d{2})\s*(am|pm)?\s*(UTC|GMT|Z|[+-]\d{2}:?\d{2})?)?$/i);
  if (!match) return null;
  const [, name, day, year, isoDay, hour, minute, meridiem, zone] = match;
  const month = MONTHS.findIndex(item => name && [item, item.slice(0, 3)].includes(name.toLowerCase())) + 1;
  const date = isoDay || [year, String(month).padStart(2, "0"), day.padStart(2, "0")].join("-");
  if (date < "2005-01-01" || !sheetDay(date)) return null;
  const midnight = Date.parse(date);
  if (!hour) return { date, wall: midnight, duration: DAY_MS, exact: "" };
  if (+minute > 59 || (meridiem ? +hour < 1 || +hour > 12 : +hour > 23)) return null;
  const hours = meridiem ? +hour % 12 + (/pm/i.test(meridiem) ? 12 : 0) : +hour;
  const wall = midnight + (hours * 60 + +minute) * 60000;
  const offset = zone?.match(/^([+-])(\d{2}):?(\d{2})$/);
  const minutes = offset ? +offset[2] * 60 + +offset[3] : 0;
  if (offset && (+offset[3] > 59 || minutes > (offset[1] === "-" ? 720 : 840))) return null;
  const exact = zone ? isoTime(wall - (offset?.[1] === "-" ? -minutes : minutes) * 60000) : "";
  return { date, wall, duration: 60000, exact };
}

export function verifiedStatusRange(event) {
  const match = verifiedRangeText(event);
  if (!match) return null;
  const start = statusEndpoint(match[1]);
  const end = statusEndpoint(match[2]);
  if (!start || !end || start.date > end.date || Boolean(start.exact) !== Boolean(end.exact)) return null;
  if (start.exact ? start.exact > end.exact : start.wall >= end.wall + end.duration) return null;
  // Bound an unzoned wall time by UTC+14 to UTC-12, never by the server's timezone.
  const earliest = end.exact || isoTime(end.wall - 14 * 3600000);
  const latest = end.exact || isoTime(end.wall + end.duration - 1 + 12 * 3600000);
  const observed = isoTime(event.observedAt || event.observed_at);
  if (observed && earliest > observed) return null;
  return {
    startDate: start.date, finishDate: end.date,
    window: { earliest, latest: observed && observed < latest ? observed : latest, precision: end.exact ? "exact" : "estimated" }
  };
}

// The extension reads a web page, so keep only a complete split of the watch time.
function readReportShares(value) {
  if (!Array.isArray(value) || value.length < 2 || value.length > 3) return undefined;
  const shares = value.map(item => ({ title: String(item?.title || "").trim().slice(0, 150), share: Number(item?.share) }));
  const total = shares.reduce((sum, item) => sum + item.share, 0);
  return shares.every(item => item.share >= 0 && item.share <= 1) && Math.abs(total - 1) <= 0.015 ? shares : undefined;
}

export function parseStudioNotification(input = {}) {
  const rawText = String(input.rawText || input.text || input.title || "").trim();
  const url = String(input.url || input.href || "").trim();
  const explicitVideoId = String(input.videoId || input.video_id || "").trim();
  // Accessibility labels can be read on an unrelated video's edit page.
  const pageContext = ["studio_accessibility_label", "notification_row"].includes(input.source);
  const videoId = explicitVideoId || extractVideoId(pageContext ? "" : url, rawText);
  const channel = String(input.channel || input.channelTitle || input.channel_title || "").trim();
  const channelId = String(input.channelId || input.channel_id || "").trim();
  const extractedTitle = extractNotificationVideoTitle(rawText);
  // A complete bell result names its own video. Cached page/registry titles
  // must not replace that identity when several notifications are read together.
  const completeBellResult = COMPLETE_RESULT_TAIL.test(rawText);
  const videoTitle = String((completeBellResult && extractedTitle) || input.videoTitle || input.video_title || extractedTitle).trim();
  const observedAt = isoTime(input.observedAt || input.observed_at);
  const age = input.notificationAge || input.notification_age;
  const notificationAge = parseNotificationAge(age) ? age : null;
  const explicitTestType = explicitFinishEventTestType({ ...input, rawText });
  const timing = { ...input, rawText, observedAt, notificationAge };
  const report = verifiedRangeText(timing)?.[3] && verifiedStatusRange(timing);
  const occurrence = eventOccurrenceWindow(timing);
  const result = classifyStudioResult(rawText);
  return {
    source: input.source || "studio_bell",
    parserVersion: String(input.parserVersion || input.parser_version || "").trim(),
    explicitTestType,
    testType: explicitTestType,
    verifiedStatusElement: input.verifiedStatusElement === true || input.structuredStatus === true,
    ...(report && { reportDetail: true, reportStart: report.startDate, reportEnd: report.finishDate,
      reportShares: readReportShares(input.reportShares) }),
    optionFingerprint: String(input.optionFingerprint || "").trim(),
    evidenceVideoId: input.evidenceVideoId ?? videoId,
    occurrencePrecision: occurrence.precision,
    notificationId: String(input.notificationId || input.notification_id || "").trim(),
    channelIdentitySource: String(input.channelIdentitySource || "").trim(),
    channelIdentityConfidence: String(input.channelIdentityConfidence || "").trim(),
    sourceTabId: Number(input.sourceTabId || 0),
    rawText,
    url,
    videoId,
    channel,
    channelId,
    videoTitle,
    notificationAge,
    detectedOutcome: detectNotificationOutcome(rawText),
    result: result.result,
    resultEvidence: result.resultEvidence,
    resultSemanticsVersion: result.resultSemanticsVersion,
    explicitWinnerVariant: result.explicitWinnerVariant,
    inconclusiveReason: result.inconclusiveReason,
    inconclusiveReasonEvidence: result.inconclusiveReasonEvidence,
    observedAt,
    occurredAt: resolvedOccurrence(timing, occurrence)
  };
}

export function queueFinishEventPriority(event = {}) {
  const source = String(event.source || "");
  const result = String(event.result || "");
  const evidence = String(event.resultEvidence || event.result_evidence || "");
  const outcome = String(event.detectedOutcome || event.detected_outcome || "");
  if (
    source !== "metadata" &&
    evidence === "studio_explicit" &&
    ["winner", "performed_same", "inconclusive"].includes(result)
  ) {
    return 0;
  }
  if (
    source !== "metadata" &&
    !["", "unknown", "finished_unknown"].includes(outcome)
  ) {
    return 1;
  }
  if (source !== "metadata") return 2;
  return 3;
}

export function choosePreferredQueueFinishEvent(events = []) {
  const current = events.filter((event) => {
    const status = event.processingStatus || event.processing_status;
    return !status || status === "matched";
  });
  if (hasConflictingStudioResults(current)) return null;
  return current.sort((left, right) => {
    const priority = queueFinishEventPriority(left) - queueFinishEventPriority(right);
    if (priority !== 0) return priority;
    const resultTextQuality = studioResultTextQuality(right) - studioResultTextQuality(left);
    if (resultTextQuality !== 0) return resultTextQuality;
    const ageQuality = Number(Boolean(right.notificationAge || right.notification_age)) -
      Number(Boolean(left.notificationAge || left.notification_age));
    if (ageQuality !== 0) return ageQuality;
    return eventTimestamp(right) - eventTimestamp(left);
  })[0] || null;
}

export function studioResultTextQuality(event = {}) {
  const text = String(event.rawText || event.raw_text || "").replace(/\s+/g, " ").trim();
  if (!text) return 0;
  if (verifiedRangeText(event)?.[3] && verifiedStatusRange(event)) return 3;
  const completeTail = /(?:we updated your video to use the winner|results? with very similar performance|not enough (?:views|impressions)(?: to (?:determine|declare) a winner)?|(?:the )?test completed with no winner)[.!]?$/i;
  if (completeTail.test(text)) return 2;
  if (/we updated your video|results? with very similar performance|not enough (?:views|impressions)|completed with no winner/i.test(text)) {
    return 1;
  }
  return 0;
}

function eventTimestamp(event = {}) {
  const value = event.observedAt || event.observed_at || "";
  const timestamp = new Date(value).valueOf();
  return Number.isFinite(timestamp) ? timestamp : 0;
}

const DAY_MS = 86400000;
const AGE_UNITS = { minute: 60000, hour: 3600000, day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS };

function isoTime(value) {
  if (value == null || value === "") return "";
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : "";
}

function ageDetails(value) {
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const label = String(typeof value === "object" ? value?.label || "" : value || "").trim();
  const match = label.match(/^(\d+)\s+(minute|hour|day|week|month)s?\s+ago$/i);
  // Older connectors rounded all sub-day values down to days: 0.
  if (match) {
    const unit = AGE_UNITS[match[2].toLowerCase()];
    const milliseconds = Number(match[1]) * unit;
    return Number.isSafeInteger(milliseconds) ? { milliseconds, label, unit } : null;
  }
  if (/^today$/i.test(label)) return { milliseconds: 0, label, unit: DAY_MS };
  if (/^yesterday$/i.test(label)) return { milliseconds: DAY_MS, label, unit: DAY_MS };
  if (label || !/^\d+(?:\.\d+)?$/.test(String(value?.days))) return null;
  const milliseconds = Number(value.days) * DAY_MS;
  return Number.isFinite(milliseconds) ? { milliseconds, label, unit: DAY_MS } : null;
}

export function parseNotificationAge(value) {
  const age = ageDetails(value);
  return age ? { milliseconds: age.milliseconds, label: age.label } : null;
}

export function eventOccurrenceWindow(event = {}) {
  const observed = isoTime(event.observedAt || event.observed_at);
  const occurred = isoTime(event.occurredAt || event.occurred_at);
  const age = ageDetails(event.notificationAge || event.notification_age);
  const unknown = { earliest: "", latest: "", precision: "unknown" };
  if (verifiedRangeText(event)) return verifiedStatusRange(event)?.window || unknown;
  if (age && event.occurrencePrecision !== "exact") {
    if (!observed) return unknown;
    if (/^(today|yesterday)$/i.test(age.label)) {
      const first = Date.parse(observed.slice(0, 10)) - age.milliseconds;
      return { earliest: isoTime(first), latest: isoTime(Math.min(first + DAY_MS - 1, Date.parse(observed))), precision: "estimated" };
    }
    // A floored "N units ago" label covers [N, N+1) units of age.
    const latestMs = Date.parse(observed) - age.milliseconds;
    const latest = isoTime(latestMs);
    const earliest = isoTime(latestMs - age.unit + 1);
    if (!earliest || !latest) return unknown;
    return { earliest, latest, precision: "estimated" };
  }
  if (!occurred || (occurred === observed && event.occurrencePrecision !== "exact")) return unknown;
  return { earliest: occurred, latest: occurred, precision: "exact" };
}

export function estimateEventOccurredAt(observedAt, notificationAge) {
  return eventOccurrenceWindow({ observedAt, notificationAge }).latest;
}

function resolvedOccurrence(event, window) {
  // The edge of a timezone uncertainty interval isn't a finish timestamp.
  return verifiedRangeText(event) && window.precision !== "exact" ? "" : window.latest;
}

export function resolveEventOccurredAt(event = {}) {
  return resolvedOccurrence(event, eventOccurrenceWindow(event));
}

export function isLikelyFinishNotification(rawText) {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (text.length < 18 || text.length > 700) return false;
  if (/\bAll\s+(?:Earn\s+)?(?:Policy\s+)?Analytics\s+(?:Ideas\s+)?News\s+Updates\b/i.test(text)) return false;
  const hasTestContext = /\b(test and compare|test & compare|a\/b|ab test|experiment|thumbnail test|title test)\b/i.test(text);
  const canonicalBellResult = /^(?:new notification[.:]?\s*)?(?:(?:your )?(?:title|thumbnail) )?a\/b\s+test\s+(?:won|performed well for all|inconclusive)\b/i.test(text);
  if (!canonicalBellResult && !/^(?:your\s+)?(?:test (?:and|&) compare|(?:thumbnail|title|ab|a\/b) test|test finished|not enough)\b/i.test(text)) return false;
  if (
    /set a thumbnail that stands out|made for kids|coppa|age restriction|personalized ads and notifications|description i tested|running… get suggestions|video can['’]t be monetized|claimed content found/i.test(
      text
    ) &&
    !/\ba\/b\s+test\b/i.test(text)
  ) {
    return false;
  }
  if (/^(?:a\/b|ab|thumbnail|title)?\s*test\s+(?:completed|ready)(?:\s+set\s+test)?$/i.test(text)) {
    return false;
  }
  if (/\ba\/b\s+test\s+completed\b/i.test(text) && !canonicalBellResult) {
    return false;
  }
  if (STATUS_RANGE.test(text)) {
    return true;
  }
  if (canonicalBellResult) {
    return true;
  }
  if (/^not enough (?:views|impressions|data|traffic)(?: to (?:determine|declare) a winner)?[.!]?$/i.test(text)) {
    return true;
  }
  if (hasTestContext && /\bwe updated your video to use the winner\b/i.test(text)) {
    return true;
  }
  if (hasTestContext && /\bresults? with very similar performance\b/i.test(text)) {
    return true;
  }
  if (hasTestContext && /\btest completed with no winner\b/i.test(text)) {
    return true;
  }
  if (/\brunning\b/i.test(text) && !/\b(finished|complete|completed|ended|result|results|winner|won|selected|ready|not enough|no clear)\b/i.test(text)) {
    return false;
  }
  if (/not enough (?:views|impressions|data|traffic)|no clear|inconclusive|could(?:\s+not|n't) determine/i.test(text)) {
    return hasTestContext;
  }
  const hasFinishContext = /\b(finished|complete|completed|ended|result|results|winner|won|selected|ready)\b/i.test(text);
  return hasTestContext && hasFinishContext;
}

export function isStudioFinishEvidence(event = {}) {
  const source = event.source || "studio_bell";
  const text = String(event.rawText || "").replace(/\s+/g, " ").trim();
  if (text.match(STATUS_RANGE)?.[3]) {
    const type = text.match(/^(title|thumbnail) test/i)?.[1]?.toLowerCase();
    return Boolean(type && event.channelId && event.videoId && type === explicitFinishEventTestType(event) &&
      verifiedStatusRange(event) && /^https:\/\/studio\.youtube\.com\/video\/([\w-]{11})\/edit(?:[/?#]|$)/.exec(event.url)?.[1] === event.videoId);
  }
  if (source === "studio_page_status") {
    return (event.verifiedStatusElement === true || event.structuredStatus === true) &&
      isLikelyFinishNotification(event.rawText);
  }
  if (source === "manual_bell_text") {
    const title = normalizeMatchText(extractNotificationVideoTitle(event.rawText));
    const supplied = normalizeMatchText(event.videoTitle);
    if (!title || (supplied && supplied !== title)) return false;
    if (!isLikelyFinishNotification(event.rawText) || !/\ba\/b test (?:won|performed well for all|inconclusive)\b/i.test(event.rawText)) return false;
    if (!COMPLETE_RESULT_TAIL.test(event.rawText)) return false;
    return title.length >= 6 && title.split(" ").filter((word) => word.length >= 3).length >= 2;
  }
  return ["studio_bell", "notification_row", "studio_accessibility_label"].includes(source) &&
    isLikelyFinishNotification(event.rawText);
}

// Manual review accepts genuine short or title-only notifications even when
// there isn't enough information to promote them to a named test.
export function isUnregisteredStudioFinishEvent(event = {}) {
  if (!isStudioFinishEvidence(event)) return false;
  return Boolean(event.videoId || event.videoTitle || extractNotificationVideoTitle(event.rawText));
}

export function isPromotableStudioFinishEvent(input = {}) {
  const event = parseStudioNotification(input);
  const text = String(event.rawText || "").replace(/\s+/g, " ").trim();
  if (!isStudioFinishEvidence(event)) return false;

  const title = cleanNotificationVideoTitle(
    event.videoTitle || extractNotificationVideoTitle(text)
  );
  const normalizedTitle = normalizeMatchText(title);
  const meaningfulTitleTokens = normalizedTitle
    .split(" ")
    .filter((token) => token.length >= 3);
  const hasBasicTitle =
    normalizedTitle.length >= 6 &&
    meaningfulTitleTokens.length >= 2;
  const hasStrongTitle =
    normalizedTitle.length >= 14 &&
    meaningfulTitleTokens.length >= 3;
  const youtubeResolved = Boolean(
    input.youtubeResolved ||
    input.youtubeResolution?.resolved ||
    input.payload?.youtubeResolution?.resolved
  );
  const hasResolvedIdentity = Boolean(
    String(event.videoId || "").trim() ||
    youtubeResolved
  );
  const hasCompleteResultTail = COMPLETE_RESULT_TAIL.test(text);
  const hasExplicitStudioStatus = STATUS_RANGE.test(text);
  const hasCanonicalBellPrefix =
    /\ba\/b\s+test\s+(?:won|performed well for all|inconclusive)\b/i.test(text);

  if (hasExplicitStudioStatus) return true;
  if (hasCompleteResultTail) return hasBasicTitle;
  return hasCanonicalBellPrefix && hasStrongTitle && hasResolvedIdentity;
}

export function extractFinishNotificationSnippets(rawText) {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (!text) return [];
  const matches = [];
  const patterns = [
    /A\/B test won .{8,220}?(?=(?: \d+ (?:minute|hour|day|week|month)s? ago\b)| This week\b| Today\b| Yesterday\b| A\/B test (?:won|performed well for all|inconclusive)\b|$)/gi,
    /A\/B test performed well for all .{8,220}?(?=(?: \d+ (?:minute|hour|day|week|month)s? ago\b)| This week\b| Today\b| Yesterday\b| A\/B test (?:won|performed well for all|inconclusive)\b|$)/gi,
    /A\/B test inconclusive .{8,220}?(?=(?: \d+ (?:minute|hour|day|week|month)s? ago\b)| This week\b| Today\b| Yesterday\b| A\/B test (?:won|performed well for all|inconclusive)\b|$)/gi,
    /(?:Title|Thumbnail|A\/B)?\s*Test finished\.\s*Ran from .{8,220}? to .{8,220}?\./gi,
    /(?:test and compare|test & compare|thumbnail test|title test).{0,220}(?:finished|completed|ended|results? ready|no winner|similar performance)/gi
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const snippet = trimNotificationTail(match[0]);
      if (snippet && isLikelyFinishNotification(snippet)) matches.push(snippet);
    }
  }
  return matches;
}

export function expandConnectorEventInputs(events = []) {
  const expanded = [];
  for (const input of events) {
    const rawText = String(input?.rawText || input?.text || input?.title || "");
    if (verifiedRangeText(input)) {
      expanded.push(input);
      continue;
    }
    const snippets = extractFinishNotificationSnippets(rawText);
    if (!snippets.length) {
      expanded.push(input);
      continue;
    }
    const source = rawText.replace(/\s+/g, " ").trim();
    const offsets = new Map();
    for (const snippet of snippets) {
      const offset = offsets.get(snippet) || 0;
      const index = source.indexOf(snippet, offset);
      offsets.set(snippet, index + snippet.length);
      const multiple = snippets.length > 1;
      expanded.push({
        ...input,
        rawText: snippet,
        ...(multiple
          ? { videoId: "", video_id: "", url: "", href: "", notificationId: "", notification_id: "",
              notification_age: null, occurredAt: "", occurred_at: "", testType: "", explicitTestType: "" }
          : { explicitTestType: explicitFinishEventTestType({ ...input, rawText }) }),
        videoTitle: extractNotificationVideoTitle(snippet) || (multiple ? "" : input.videoTitle),
        notificationAge: extractNotificationAgeLabel(source.slice(offset), snippet) ||
          (multiple ? null : input.notificationAge || input.notification_age || null),
        source: input.source || "studio_bell"
      });
    }
  }
  return dedupeExpandedEvents(expanded);
}

export function extractAccessibleFinishEventsFromScan(lastStudioScan = {}) {
  if (lastStudioScan.cancelled || lastStudioScan.ok === false) return [];
  const observedAt = isoTime(lastStudioScan.checkedAt);
  const events = [];
  for (const tab of Array.isArray(lastStudioScan.tabs) ? lastStudioScan.tabs : []) {
    if (!tab || tab.ok === false || tab.error || tab.cancelled || tab.identityConflict || Number(tab.identityRejected) > 0) continue;
    const tabUrl = String(tab.tabUrl || tab.pageIdentity?.url || "");
    const urls = [tab.tabUrl, tab.pageIdentity?.url].filter(Boolean);
    if (urls.some((url) => !/^https:\/\/studio\.youtube\.com\//i.test(url))) continue;
    const ids = new Set([
      tab.observedChannelId, tab.pageIdentity?.channelId,
      ...urls.map((url) => url.match(/^https:\/\/studio\.youtube\.com\/channel\/(UC[A-Za-z0-9_-]{10,})(?:[/?#]|$)/)?.[1])
    ].filter(Boolean));
    if (ids.size !== 1) continue;
    const [channelId] = ids;
    if (!normalizeChannelId(channelId) || [tab.channelId, tab.expectedChannelId, tab.expectedWatcher?.channelId]
      .some((id) => id && id !== channelId)) continue;
    const rawChannel = String(tab.channel || "").trim();
    const channel = /^(?:account|channel)$/i.test(rawChannel) ? "" : rawChannel;
    for (const hint of Array.isArray(tab.pageIdentity?.accountHints) ? tab.pageIdentity.accountHints : []) {
      const rawText = String(hint || "").replace(/^new notification[.:]?\s*/i, "").trim();
      if (!/^(?:(?:title|thumbnail) )?a\/b\s+test\s+(?:won|performed well for all|inconclusive)\b/i.test(rawText)) continue;
      events.push({
        source: "studio_accessibility_label",
        rawText,
        url: tabUrl,
        channel,
        channelId,
        notificationAge: rawText.match(/\b\d+\s+(?:minute|hour|day|week|month)s?\s+ago\b/i)?.[0] || "",
        observedAt
      });
      if (events.length >= 80) return expandConnectorEventInputs(events);
    }
  }
  return expandConnectorEventInputs(events).filter((event) => isLikelyFinishNotification(event.rawText));
}

export function consolidateUnmatchedFinishEvents(events = []) {
  const duplicateIds = [];
  const rejectedIds = [];
  const accepted = [];
  const seen = new Set();
  const ranked = events
    .map((event) => ({
      ...event,
      videoTitle: cleanNotificationVideoTitle(event.videoTitle || "")
    }))
    .sort((left, right) => unmatchedEventQuality(right) - unmatchedEventQuality(left));

  for (const event of ranked) {
    if (!isUsefulUnmatchedEvent(event)) {
      if (event.eventId) rejectedIds.push(event.eventId);
      continue;
    }
    const identity = finishEventHash(event);
    if (seen.has(identity)) {
      if (event.eventId) duplicateIds.push(event.eventId);
      continue;
    }
    seen.add(identity);
    accepted.push(event);
  }

  accepted.sort((left, right) => new Date(right.observedAt || 0) - new Date(left.observedAt || 0));
  return { events: accepted, duplicateIds, rejectedIds };
}

function isUsefulUnmatchedEvent(event) {
  const title = String(event.videoTitle || "").trim();
  if (!isUnregisteredStudioFinishEvent(event)) return false;
  const normalized = normalizeMatchText(title);
  const uiTokens = ["notifications", "analytics", "policy", "ideas", "news", "updates", "earn", "known issues"];
  const uiTokenCount = uiTokens.filter((token) => normalized.includes(token)).length;
  if (uiTokenCount >= 3 || /\ball earn\b|\bknown issues policy\b|\banalytics ideas news\b/i.test(title)) return false;
  return true;
}

function unmatchedEventQuality(event) {
  const channel = String(event.channel || "").trim();
  const rawText = String(event.rawText || "");
  const observedAt = new Date(event.observedAt || 0).valueOf();
  return (
    (event.videoId ? 60 : 0) +
    (event.channelId ? 100 : 0) +
    (channel && !/^(?:unknown source|account|channel)$/i.test(channel) ? 50 : 0) +
    (/we updated your video|results? with very similar performance|not enough (?:views|impressions)|completed with no winner/i.test(rawText) ? 20 : 0) +
    (event.notificationAge ? 5 : 0) +
    Math.min(String(event.videoTitle || "").length, 180) / 1000 +
    (Number.isFinite(observedAt) ? observedAt : 0) / 1e16
  );
}

function dedupeExpandedEvents(events = []) {
  const result = new Map();
  for (const original of events) {
    const rawText = String(original.rawText || original.text || "");
    const event = {
      ...original,
      videoTitle: original.videoTitle || original.video_title || extractNotificationVideoTitle(rawText)
    };
    const hash = finishEventHash(event);
    if (!result.has(hash) || notificationRichness(event) > notificationRichness(result.get(hash))) {
      result.set(hash, event);
    }
  }
  return [...result.values()];
}

function notificationRichness(event) {
  const text = String(event.rawText || event.text || "");
  const completeTail = /we updated your video|results? with very similar performance|not enough (?:views|impressions)|completed with no winner/i.test(text);
  return (completeTail ? 1000 : 0) + (event.notificationAge || event.notification_age ? 200 : 0) + Math.min(text.length, 500);
}

function extractNotificationAgeLabel(rawText, snippet) {
  const source = String(rawText || "").replace(/\s+/g, " ").trim();
  const target = String(snippet || "").replace(/\s+/g, " ").trim();
  const index = source.indexOf(target);
  const tail = index >= 0 ? source.slice(index + target.length, index + target.length + 140) : source;
  const match = tail.match(/^\s*(\d+\s+(?:minute|hour|day|week|month)s?\s+ago)\b/i);
  return match?.[1] || "";
}

function extractNotificationVideoTitle(rawText) {
  const text = String(rawText || "").replace(/\s+/g, " ").trim();
  if (/\ba\/b test (?:won|performed well for all|inconclusive)\s*:/i.test(text)) return "";
  const directResult = text.match(
    /\b(?:your\s+)?(?:title|thumbnail|a\/b)\s+test\s+(?:finished|completed|ended)\s+(?:for|on)\s+(.+?)(?::\s*(?:results?|winner|not enough|no winner)\b|$)/i
  );
  if (directResult?.[1]) return cleanNotificationVideoTitle(directResult[1]);
  const partial = text.match(
    /\bA\/B test (?:won|performed well for all|inconclusive)\s+(.+?)(?::\s*(?:We\b|Results?\b|The test\b|Not enough\b|No winner\b)|$)/i
  );
  if (partial?.[1]) return cleanNotificationVideoTitle(partial[1]);
  const current = text.match(
    /\bA\/B test (?:won|performed well for all|inconclusive)\s+(.+?)(?::\s*(?:We updated your video to use the winner|Results with very similar performance|The test completed with no winner)\b|$)/i
  );
  if (current?.[1]) return cleanNotificationVideoTitle(current[1]);
  return "";
}

function cleanNotificationVideoTitle(value) {
  return String(value || "")
    .replace(/:\s*(?:older|today|yesterday|this week)?\s*$/i, "")
    .trim();
}

function trimNotificationTail(value) {
  return String(value || "")
    .replace(/\s+\d+\s+(?:minute|hour|day|week|month)s?\s+ago\b.*$/i, "")
    .replace(/\s+(?:Today|Yesterday|This week)\b.*$/i, "")
    .trim();
}

export function detectNotificationOutcome(rawText) {
  const text = String(rawText || "");
  const result = classifyStudioResult(text);
  if (result.result === "winner") {
    return result.explicitWinnerVariant
      ? `winner_${result.explicitWinnerVariant.toLowerCase()}`
      : "winner";
  }
  if (result.result === "performed_same") return "performed_same";
  if (result.result === "inconclusive") return "inconclusive";
  if (/(?:test|compare|a\/b|ab test|thumbnail|title).{0,120}(?:finish|finished|complete|completed|ended|result|results)/i.test(text)) {
    return "finished_unknown";
  }
  if (/(?:finish|finished|complete|completed|ended|result|results)/i.test(text)) {
    return "finished_unknown";
  }
  return "unknown";
}

function sheetDay(value) {
  if (!value) return "";
  if (typeof value === "string" && !/^\d{4}-\d{2}-\d{2}(?:T|$)/.test(value)) return "";
  const day = formatDateOnly(value);
  return day && isoTime(day).slice(0, 10) === day ? day : "";
}

function runCompatibility(event, run, type, window, range) {
  if (run.sourceKind === "app_registry" || ["source_removed", "scheduled"].includes(run.status)) return "unmatched";
  const channelId = String(event.channelId || "").trim();
  const runChannelId = String(run.youtubeChannelId || run.channelId || "").trim();
  if (channelId && runChannelId && channelId !== runChannelId) return "channel_id_conflict";
  const runType = run.testType || run.sourceKind;
  if (type && runType && type !== runType) return "test_type_conflict";
  if (event.optionFingerprint && run.optionFingerprint && event.optionFingerprint !== run.optionFingerprint) {
    return "test_material_conflict";
  }
  const start = sheetDay(run.startDate);
  const end = sheetDay(run.finishDate);
  if ((run.startDate && !start) || (run.finishDate && !end) || (start && end && start > end)) {
    return "invalid_run_dates";
  }
  if (range) {
    if (event.reportDetail && (!start || !channelId || channelId !== runChannelId ||
        !type || type !== runType || event.videoId !== run.videoId)) return "unverified_identity";
    if ((!start && !end) || (start && start !== range.startDate) || (end && end !== range.finishDate)) {
      return "outside_run_window";
    }
    return "";
  }
  if (window.latest && ((start && window.latest.slice(0, 10) < start) || (end && window.earliest.slice(0, 10) > end))) {
    return "outside_run_window";
  }
  return "";
}

export function matchFinishEventToRun(event = {}, activeRuns = []) {
  const explicitTestType = explicitFinishEventTestType(event);
  const range = verifiedStatusRange(event);
  const window = range?.window || eventOccurrenceWindow(event);
  const eventTitle = normalizeMatchText(event.videoTitle || extractNotificationVideoTitle(event.rawText));
  const unresolved = (matchedConfidence, candidates = []) => ({
    run: null,
    matchedConfidence,
    score: 0,
    ambiguous: ["ambiguous", "possible_retest"].includes(matchedConfidence),
    unregistered: isUnregisteredStudioFinishEvent(event),
    candidateTestRunIds: candidates.map((run) => run.testRunId).filter(Boolean).sort(),
    explicitTestType
  });
  if (event.source === "metadata" || (event.rawText && !isStudioFinishEvidence(event))) {
    return unresolved("unverified_evidence");
  }
  if (verifiedRangeText(event) && !range) return unresolved("missing_occurrence");
  if (!event.videoId && !eventTitle) return unresolved("missing_video_title");

  const candidates = [];
  const conflicts = new Set();
  const ended = [];
  let alternativeTitle = false;
  for (const run of activeRuns) {
    if (run.sourceKind === "app_registry" || run.status === "source_removed") continue;
    const sameVideo = event.videoId && run.videoId === event.videoId;
    if (!sameVideo && !eventTitle) continue;
    if (!sameVideo && !eventTitleExactlyMatchesRun(eventTitle, run)) continue;
    const conflict = runCompatibility(event, run, explicitTestType, window, range);
    if (conflict) {
      if (conflict === "outside_run_window" && !range && !explicitTestType &&
          (!event.videoId || sameVideo) && event.channelId && event.channelId === run.youtubeChannelId &&
          run.finishDate && window.earliest?.slice(0,10) > sheetDay(run.finishDate)) ended.push(run);
      if (sameVideo) conflicts.add(conflict);
      continue;
    }
    const sameChannelId = event.channelId && event.channelId === (run.youtubeChannelId || run.channelId);
    const relation = channelMatchRelation(normalizeMatchText(event.channel), normalizeMatchText(run.channel || run.youtubeChannelTitle));
    if (!sameChannelId && relation === "variant") {
      if (sameVideo) conflicts.add("channel_conflict");
      continue;
    }
    if (!sameVideo && event.videoId) {
      alternativeTitle = true;
      continue;
    }
    if (!sameVideo && !sameChannelId && relation === "unknown") continue;
    candidates.push(run);
  }

  // Multiple sheet rows can describe one logical test. Do not let a title
  // variation or a newer metadata snapshot break ties between concurrent tests.
  const logical = new Map();
  for (const run of candidates) {
    const key = run.testId ? "test:" + run.testId : run.testRunId ? "run:" + run.testRunId : run;
    const prior = logical.get(key);
    if (!prior || String(run.testRunId) < String(prior.testRunId)) logical.set(key, run);
  }
  if (logical.size > 1) return unresolved("ambiguous", candidates);
  // A decision closes one attempt. It isn't evidence that a later bell
  // belongs to it. Native delivery retries are handled before matching.
  if (!range && candidates.some(candidate => !candidate.finishDate && (
      ["sheet_marked_done", "result_logged", "winner_found", "no_clear"].includes(candidate.status) ||
      (candidate.reviewedAt && (!window.latest || Date.parse(window.latest) > Date.parse(candidate.reviewedAt))) ||
      ended.some(prior => prior.videoId === candidate.videoId && prior.testType !== candidate.testType &&
        (!candidate.startDate || sheetDay(candidate.startDate) <= sheetDay(prior.finishDate)))
  ))) {
    return unresolved("possible_retest", candidates);
  }
  const [run] = logical.values();
  if (!run) {
    return unresolved([...conflicts].sort()[0] || (alternativeTitle ? "video_id_title_conflict" : "unmatched"));
  }
  if (!window.latest && (run.startDate || run.finishDate)) return unresolved("missing_occurrence", candidates);
  if (event.videoId && eventTitle && !eventTitleExactlyMatchesRun(eventTitle, run) &&
      (alternativeTitle || !eventTitleMatchesRun(eventTitle, run))) {
    return unresolved("video_id_title_conflict");
  }
  const sameId = event.channelId && event.channelId === (run.youtubeChannelId || run.channelId);
  const relation = channelMatchRelation(normalizeMatchText(event.channel), normalizeMatchText(run.channel || run.youtubeChannelTitle));
  return {
    run,
    matchedConfidence: event.videoId ? "video_id" : sameId ? "title_channel_id" :
      relation === "alias" ? "title_channel_alias" : "title_channel",
    score: event.videoId ? sameId ? 1 : 0.96 : sameId ? 0.98 : 0.94,
    ambiguous: false,
    unregistered: false,
    candidateTestRunIds: candidates.map((item) => item.testRunId).filter(Boolean).sort(),
    explicitTestType
  };
}

export function eventTitleMatchesRun(eventTitle, run) {
  const candidates = [
    run.videoTitle,
    run.currentYoutubeTitle,
    ...(Object.values(run.options || {}))
  ]
    .map(normalizeMatchText)
    .filter((item) => item.length >= 8);
  if (!candidates.length) return true;
  return candidates.some((candidate) => {
    if (eventTitle.includes(candidate) || candidate.includes(eventTitle)) return true;
    if (!hasEnoughTitleTokens(eventTitle) || sharedTitleTokenCount(eventTitle, candidate) < 3) return false;
    return titleSimilarity(eventTitle, candidate) >= 0.74;
  });
}

export function eventTitleExactlyMatchesRun(eventTitle, run) {
  const normalizedTitle = normalizeMatchText(eventTitle);
  if (!normalizedTitle) return false;
  return [
    run.videoTitle,
    run.currentYoutubeTitle,
    ...(Object.values(run.options || {}))
  ]
    .map(normalizeMatchText)
    .filter(Boolean)
    .some((candidate) => candidate === normalizedTitle);
}

export function notificationTitleMatchesVideoMetadata(event = {}, metadata = {}) {
  const eventTitle = normalizeMatchText(
    event.videoTitle || extractNotificationVideoTitle(event.rawText || "")
  );
  const metadataTitle = String(metadata.title || "").trim();
  if (!eventTitle || !metadataTitle) return true;
  return eventTitleMatchesRun(eventTitle, {
    videoTitle: metadataTitle,
    currentYoutubeTitle: metadataTitle,
    options: {}
  });
}

export function alignFinishEventToMatchedRun(event = {}, match = {}) {
  const runVideoId = String(match?.run?.videoId || "").trim();
  if (!runVideoId) {
    return match?.run?.sourceKind === "app_registry"
      ? { ...event, videoId: "" }
      : event;
  }
  const eventVideoId = String(event.videoId || "").trim();
  const confidence = String(match.matchedConfidence || "");
  const matchedByVideoId = confidence === "video_id" || confidence.endsWith("_video_id");
  const eventTitle = normalizeMatchText(
    event.videoTitle || extractNotificationVideoTitle(event.rawText || "")
  );
  const titleSupportsRun = eventTitle && eventTitleMatchesRun(eventTitle, match.run);
  const shouldReplaceConflict =
    eventVideoId &&
    eventVideoId !== runVideoId &&
    !matchedByVideoId &&
    (confidence.includes("title") || confidence.includes("app_registry")) &&
    titleSupportsRun;
  if (!eventVideoId || shouldReplaceConflict) {
    return {
      ...event,
      videoId: runVideoId
    };
  }
  return event;
}

export function suggestFinishEventMatches(event, runs = [], { limit = 3 } = {}) {
  const type = explicitFinishEventTestType(event);
  const range = verifiedStatusRange(event);
  const window = range?.window || eventOccurrenceWindow(event);
  const suggestions = runs
    .filter((run) => !runCompatibility(event, run, type, window, range))
    .map((run) => scoreFinishEventRun(event, run))
    .filter((item) => item.score >= 0.52)
    .sort((a, b) => b.score - a.score || new Date(b.run.updatedAt || 0) - new Date(a.run.updatedAt || 0))
    .slice(0, limit);

  return suggestions.map((item) => ({
    testRunId: item.run.testRunId,
    videoId: item.run.videoId || "",
    channel: item.run.channel || item.run.youtubeChannelTitle || "",
    youtubeChannelId: item.run.youtubeChannelId || "",
    testType: item.run.testType || "",
    sheetName: item.run.sheetName || "",
    rowNumber: item.run.rowNumber || 0,
    title: item.run.videoTitle || item.run.currentYoutubeTitle || item.run.videoId || "",
    confidence: item.confidence,
    score: Number(item.score.toFixed(2)),
    reason: item.reason
  }));
}

export function explainUnmatchedFinishEvent(event, suggestions = []) {
  if (event.videoId && !suggestions.length) return "No sheet row has this YouTube video ID.";
  if (suggestions.length) return "Possible sheet row found; review before accepting the match.";
  if (!event.videoId) return "Studio notification did not include a video ID, and no confident title match was found.";
  return "No matching sheet row found.";
}

function scoreFinishEventRun(event, run) {
  const eventVideoId = String(event.videoId || "").trim();
  const runVideoId = String(run.videoId || "").trim();
  const normalizedEventChannel = normalizeMatchText(event.channel);
  const eventChannelId = normalizeChannelId(event.channelId);
  const runChannelId = normalizeChannelId(run.youtubeChannelId);
  const runChannel = normalizeMatchText(run.channel || run.youtubeChannelTitle);
  const channelIdMatches = Boolean(eventChannelId && runChannelId && eventChannelId === runChannelId);
  const channelIdMismatch = Boolean(eventChannelId && runChannelId && eventChannelId !== runChannelId);
  const relation = channelMatchRelation(normalizedEventChannel, runChannel);
  if (eventVideoId && runVideoId === eventVideoId) {
    return {
      run,
      score: channelIdMatches ? 1 : relation === "exact" ? 0.99 : relation === "alias" ? 0.97 : 0.95,
      confidence: "high",
      reason: "Matched by YouTube video ID"
    };
  }
  if (eventVideoId && runVideoId && eventVideoId !== runVideoId) {
    return {
      run,
      score: 0,
      confidence: "low",
      reason: "YouTube video ID differs"
    };
  }
  if (channelIdMismatch) {
    return {
      run,
      score: 0,
      confidence: "low",
      reason: "Channel ID differs"
    };
  }

  const eventTitle = normalizeMatchText(event.videoTitle);
  const eventText = normalizeMatchText([event.videoTitle, event.rawText].filter(Boolean).join(" "));
  const candidates = [
    ["sheet title", run.videoTitle],
    ["YouTube title", run.currentYoutubeTitle],
    ...Object.entries(run.options || {}).map(([key, value]) => [`option ${key}`, value])
  ]
    .map(([label, value]) => [label, normalizeMatchText(value)])
    .filter(([, value]) => value.length >= 8);

  let best = { run, score: 0, confidence: "low", reason: "No close title match" };
  for (const [label, candidate] of candidates) {
    const comparisonText = eventTitle || eventText;
    const similarity = titleSimilarity(comparisonText, candidate);
    const exactTitleMatch =
      (eventText && eventText.includes(candidate)) ||
      (eventTitle && candidate.includes(eventTitle)) ||
      (eventTitle && eventTitle.includes(candidate));
    if (!exactTitleMatch && !hasEnoughTitleTokens(comparisonText)) continue;
    let score = exactTitleMatch ? 0.9 : similarity;
    if (channelIdMatches) score += 0.14;
    else if (channelIdMismatch) score -= exactTitleMatch ? 0.08 : 0.3;
    else if (relation === "exact") score += 0.08;
    else if (relation === "alias") score += 0.05;
    else if (relation === "variant") score -= exactTitleMatch ? 0.04 : 0.15;
    else score -= 0.08;
    score = Math.max(0, Math.min(1, score));
    if (score > best.score) {
      best = {
        run,
        score,
        confidence: score >= 0.82 ? "high" : score >= 0.66 ? "medium" : "low",
        reason: exactTitleMatch
          ? relation === "alias"
            ? `Exact ${label} match; related channel name`
            : channelIdMatches
              ? `Exact ${label} match; same channel ID`
              : relation === "exact"
              ? `Exact ${label} match`
              : channelIdMismatch
                ? `Exact ${label} match; channel ID differs`
                : `Exact ${label} match; channel name differs`
          : relation === "alias"
            ? `Similar ${label}; related channel name`
            : channelIdMatches
              ? `Similar ${label}; same channel ID`
              : relation === "exact"
              ? `Similar ${label}; same channel`
              : `Similar ${label}`
      };
    }
  }
  return best;
}

function channelMatchRelation(left, right) {
  if (!left || !right) return "unknown";
  if (left === right) return "exact";
  if (channelAliasKey(left) && channelAliasKey(left) === channelAliasKey(right)) return "alias";
  return "variant";
}

function channelAliasKey(channel) {
  const normalized = normalizeMatchText(channel);
  if (["jotform apps", "apps"].includes(normalized)) return "apps";
  if (["jotform sign", "sign"].includes(normalized)) return "sign";
  if (["jotform boards", "boards"].includes(normalized)) return "boards";
  if (["jotform pdf", "jotform pdf editor", "pdf editor"].includes(normalized)) return "pdf editor";
  if (["jotform workflow", "workflow"].includes(normalized)) return "workflow";
  if (["noupe", "jotform noupe"].includes(normalized)) return "noupe";
  return normalized;
}

function normalizeChannelId(value) {
  const text = String(value || "").trim();
  return /^UC[A-Za-z0-9_-]{10,}$/.test(text) ? text : "";
}

function titleSimilarity(a, b) {
  const left = significantTokens(a);
  const right = significantTokens(b);
  if (!left.size || !right.size) return 0;
  const overlap = [...left].filter((token) => right.has(token)).length;
  return (2 * overlap) / (left.size + right.size);
}

function sharedTitleTokenCount(a, b) {
  const left = significantTokens(a);
  const right = significantTokens(b);
  return [...left].filter((token) => right.has(token)).length;
}

function hasEnoughTitleTokens(value, minimum = 3) {
  return significantTokens(value).size >= minimum;
}

function significantTokens(value) {
  return new Set(
    normalizeMatchText(value)
      .split(" ")
      .filter((token) => token.length >= 3)
      .filter((token) => !STOP_TITLE_TOKENS.has(token))
  );
}

const STOP_TITLE_TOKENS = new Set([
  "the",
  "and",
  "for",
  "with",
  "your",
  "you",
  "how",
  "what",
  "why",
  "use",
  "using",
  "test",
  "tests",
  "result",
  "results",
  "winner",
  "similar",
  "performance",
  "completed",
  "views",
  "determine"
]);

export function detectAppliedChange(record) {
  if (!record || record.status === "result_logged" || record.status === "sheet_marked_done") return null;
  if (record.testType === "title") {
    const current = normalizeMatchText(record.currentYoutubeTitle);
    if (!current) return null;
    for (const option of ["B", "C"]) {
      const optionText = normalizeMatchText(record.options?.[option]);
      if (optionText && current === optionText) {
        return buildMetadataEvent(record, option, "current title matches a non-A option");
      }
    }
  }

  if (record.testType === "thumbnail") {
    const option = String(record.matchedThumbnailOption || "").toUpperCase();
    if (["B", "C"].includes(option)) {
      const confidence = record.thumbnailMatchConfidence || "medium";
      return buildMetadataEvent(
        record,
        option,
        `current thumbnail visually matches option ${option} (${confidence} confidence)`
      );
    }
  }

  return null;
}

function buildMetadataEvent(record, option, reason) {
  return {
    source: "metadata",
    testRunId: record.testRunId,
    videoId: record.videoId,
    channel: record.channel,
    videoTitle: record.videoTitle || record.currentYoutubeTitle,
    rawText: `Applied change observed: option ${option}; ${reason}.`,
    url: record.studioUrl || record.videoUrl || "",
    detectedOutcome: `applied_${option.toLowerCase()}`,
    result: "unknown",
    resultEvidence: "unknown",
    resultSemanticsVersion: RESULT_SEMANTICS_VERSION,
    explicitWinnerVariant: "",
    youtubeAppliedVariant: option,
    inconclusiveReason: "",
    inconclusiveReasonEvidence: "",
    observedAt: new Date().toISOString()
  };
}

export function finishEventHash(event) {
  if (event.source === "metadata") {
    return crypto
      .createHash("sha1")
      .update(
        [
          "metadata",
          event.testRunId || "",
          event.videoId || "",
          event.detectedOutcome || detectNotificationOutcome(event.rawText)
        ].join("|"),
        "utf8"
      )
      .digest("hex");
  }
  const id = String(event.notificationId || event.notification_id || "").trim();
  const native = id && !/^(?:synthetic|aria|page|text|dom):/i.test(id);
  const window = eventOccurrenceWindow(event);
  const observed = isoTime(event.observedAt || event.observed_at);
  const range = verifiedRangeText(event);
  const occurrence = range ? [range[1], range[2]].join(" to ").toLowerCase() :
    window.precision === "exact" ? window.latest : (window.latest || observed).slice(0, 10);
  const rawText = event.rawText || event.raw_text;
  const title = normalizeMatchText(extractNotificationVideoTitle(rawText) || event.videoTitle || rawText);
  const channel = event.channelId || event.channel_id || normalizeMatchText(event.channel);
  const type = explicitFinishEventTestType(event);
  const outcome = event.detectedOutcome || detectNotificationOutcome(rawText);
  // A native ID survives later enrichment. ARIA IDs are derived from the
  // label, so a heartbeat replay without that synthetic ID must hash equally.
  const evidenceVideoId = event.evidenceVideoId ?? (event.videoId || event.video_id);
  const identity = native
    ? ["studio-notification", id, channel, type, outcome]
    : ["studio-finish", evidenceVideoId || title, channel, occurrence, title, outcome];
  if (!native && type) identity.push(type);
  if (!native && id && !/^aria:/i.test(id)) identity.push(id);
  return crypto.createHash("sha1").update(identity.join("|"), "utf8").digest("hex");
}

export function defaultConnectorChannels() {
  return TOP_CONNECTOR_CHANNELS.join(", ");
}

export function defaultWatcherTabs() {
  return TOP_CONNECTOR_CHANNELS.map((channel) => `${channel} | `).join("\n");
}
