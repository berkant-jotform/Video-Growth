const MIN_TEXT_LENGTH = 18;
const MAX_TEXT_LENGTH = 700;
const MAX_EVENTS = 60;
globalThis.__youtubeAbTestsConnectorLoaded = true;
globalThis.__youtubeAbTestsConnectorVersion = "2.2.6";
let suppressPagePush = false;
const PARSER_VERSION = "structured-notifications-v2";
const DEFAULT_RUNTIME_CONFIG = {
  minTextLength: MIN_TEXT_LENGTH,
  maxTextLength: MAX_TEXT_LENGTH,
  maxEvents: MAX_EVENTS,
  waitAfterOpenMs: 1200,
  waitForRowsMs: 4500,
  scrollRounds: 3,
  scrollDelayMs: 650,
  includeSeenOnManualScan: true,
  accessibleLabelsEnabled: true,
  notificationSelectors: [],
  notificationButtonSelectors: [],
  notificationSurfaceSelectors: [],
  finishPhrases: [
    "A/B test won",
    "A/B test performed well for all",
    "A/B test inconclusive",
    "Test finished",
    "test completed",
    "performed well for all",
    "we updated your video",
    "updated your video to use the winner",
    "The test completed with no winner",
    "similar performance",
    "Results with very similar performance",
    "Not enough views to determine a winner",
    "not enough views",
    "not enough impressions",
    "not enough data",
    "not enough traffic",
    "could not determine a winner",
    "couldn't determine a winner",
    "no winner",
    "no clear",
    "inconclusive"
  ],
  ignorePhrases: [
    "A/B Test running",
    "Set a thumbnail that stands out",
    "made for kids",
    "COPPA",
    "age restriction",
    "personalized ads and notifications",
    "running... get suggestions",
    "running… get suggestions",
    "Video can't be monetized",
    "Video can’t be monetized",
    "Claimed content found",
    "claimed content",
    "tap to resolve"
  ]
};
const FINISH_TEXT_HINT = /\b(a\/b\s+test|test\s+finished|test\s+completed|performed\s+well\s+for\s+all|we\s+updated\s+your\s+video|similar\s+performance|not\s+enough\s+(?:views|impressions|data|traffic)|no\s+winner|inconclusive)\b/i;
const NOTIFICATION_SELECTORS = [
  "ytcp-inbox-item",
  "ytcp-notification", "ytcp-notification-item", "ytd-notification-renderer",
  "[data-notification-id]", "[notification-id]"
];
const ROW_SELECTOR = NOTIFICATION_SELECTORS.join(",");
const INBOX = "ytcp-inbox-content";
const STATUS_SELECTOR = [
  "ytcp-video-experiment-status", "ytcp-video-test-status", "ytcp-test-and-compare-status",
  "ytcp-video-experiments #test-status", "ytcp-video-experiments [role='status']",
  "ytcp-video-experiment #status", "ytcp-test-and-compare #status",
  "[data-test-status][data-test-type]"
].join(",");
const NOTIFICATION_BUTTON_SELECTORS = [
  "#notification-button",
  "ytcp-notification-button",
  "ytcp-notifications-button",
  "ytcp-notifications-button button",
  "ytcp-notifications-button tp-yt-paper-icon-button",
  "ytd-notification-topbar-button-renderer",
  "ytd-notification-topbar-button-renderer button",
  "ytd-notification-topbar-button-renderer #button",
  "button[aria-label*='Notification' i]",
  "button[aria-label*='Notifications' i]",
  "tp-yt-paper-icon-button[aria-label*='Notifications' i]",
  "ytcp-icon-button[aria-label*='Notifications' i]",
  "[tooltip-label*='Notifications' i]",
  "[aria-label*='Bildirim' i]"
];
const NOTIFICATION_SURFACE_SELECTORS = [
  INBOX,
  "ytd-multi-page-menu-renderer",
  "ytd-notification-renderer",
  "tp-yt-iron-dropdown",
  "ytcp-notifications-dialog",
  "ytcp-notification-menu"
];
let currentUrl = location.href;
let lastNotificationOpenResult = null;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.temporary) suppressPagePush = true;
  if (message?.type === "verify-studio-video") {
    readVideoStatus(message).then(sendResponse)
      .catch(() => sendResponse({ ok: false, error: "The video status could not be read." }));
    return true;
  }
  if (message?.type === "studio-tab-status") {
    sendResponse(studioTabStatus());
    return false;
  }
  if (message?.type !== "scrape-studio-notifications") return false;
  const config = normalizeRuntimeConfig(message.runtimeConfig);
  scrapeStudioNotifications(config, message.collectWitness === true, message.freshChannelId, message.expectedChannelId)
    .then(({ events, diagnostics }) => sendResponse({ ok: true, events, candidates: events.length,
      diagnostics: { ...diagnostics, runtimeConfigVersion: config.version || "" } }))
    .catch(error => sendResponse({ ok: false, error: error.message,
      diagnostics: { channelId: detectChannelId(), readMethod: "unread" } }));
  return true;
});

schedulePageStatusScans();
// Reports can open long after the editor settles. Only inspect visible report
// dialogs after an interaction, never click through Studio or send page copy.
let reportReadGeneration = 0;
const deliveredReports = new Set();
function scheduleReportRead() {
  if (!/\/video\/[\w-]+\/edit/.test(location.href)) return;
  const generation = ++reportReadGeneration;
  const url = location.href;
  // Studio loads the report, variant images and dates asynchronously.
  for (const delay of [450, 1600, 4200, 8500]) {
    window.setTimeout(() => {
      if (generation === reportReadGeneration && location.href === url) void autoSendStudioPageStatus(true);
    }, delay);
  }
}
document.addEventListener?.("click", scheduleReportRead, true);
document.addEventListener?.("keydown", event => {
  if (event.key === "Enter" || event.key === " ") scheduleReportRead();
}, true);
window.setInterval(() => {
  if (location.href === currentUrl) return;
  currentUrl = location.href;
  schedulePageStatusScans();
}, 2000);

function observedType(text, element) {
  const explicit = String(element?.getAttribute?.("data-test-type") || "").trim().toLowerCase();
  const prefix = (text.match(/^(?:your )?(title|thumbnail) (?:a\/b )?test\b/i) ||
    text.match(/^test (?:&|and) compare results? (?:are|is) ready for your (title|thumbnail) test\b/i))?.[1]?.toLowerCase();
  const type = ["title", "thumbnail"].includes(explicit) ? explicit : prefix;
  return type && (!prefix || type === prefix) ? { testType: type, explicitTestType: type } : {};
}

// Remote profiles can add Studio row tags, not arbitrary page copy, alerts
// or whole notification containers. A new tag must live inside the inbox.
function rowSelector(config) {
  return [ROW_SELECTOR, ...(config.notificationSelectors || []).filter(s =>
    /^ytcp-(?:inbox|notification)[\w-]*-(?:item|row)$/.test(s)).map(s => INBOX + " " + s)].join(",");
}

function inboxBlocked(panel, allowClosed = false) {
  const category = panel.closest("ytcp-inbox")?.querySelector('[aria-checked=true]') ||
    panel.querySelector('[aria-checked=true]');
  return Boolean((!allowClosed && panel.closest("[aria-hidden=true]")) || panel.closest("[aria-busy=true]") ||
    panel.querySelector("[aria-busy=true],[role=progressbar]") ||
    (category && category.id !== "chip-0" && !/^(all|tümü)$/i.test(category.innerText?.trim() || "")));
}

function hasInboxLinkLabel(row) {
  if (!row.matches("ytcp-inbox-item") || !row.closest(INBOX)) return false;
  const link = row.querySelector("a[aria-label]");
  return link && isVisible(link) && !link.closest("[aria-hidden=true],[aria-busy=true],[contenteditable=true]") &&
    link.getAttribute("aria-label").trim();
}

function notificationRows(config, root = document) {
  const selector = rowSelector(config);
  return queryAllDeep(selector, root)
    .filter(element => isVisible(element) && !element.closest("[aria-hidden=true],[aria-busy=true]") &&
      (!element.matches("ytcp-inbox-item") || element.closest(INBOX)) &&
      element.getAttribute("aria-busy") !== "true" && element.getAttribute("role") !== "progressbar" &&
      !element.querySelector?.(selector) &&
      (collapseText(element.innerText || element.textContent || element.getAttribute("aria-label")) ||
        (config.accessibleLabelsEnabled && hasInboxLinkLabel(element))));
}

function accessibleLabels(config) {
  if (!config.accessibleLabelsEnabled) return [];
  const selector = rowSelector(config);
  return queryAllDeep("[aria-label]").filter(element => {
    const label = (element.getAttribute("aria-label") || "").trim();
    if (!/^(?:new notification[.:]?\s*)?(?:title |thumbnail )?a\/b test (?:won|performed well for all|inconclusive)\b/i.test(label)) return false;
    if (element.closest("input,textarea,[contenteditable=true],ytcp-social-suggestions-textbox,[aria-hidden=true],[aria-busy=true]")) return false;
    if (element.closest("ytcp-inbox-item") && (!element.closest(INBOX) || !isVisible(element))) return false;
    return Boolean(element.closest(selector) || /^new notification[.:]/i.test(label) ||
      element.closest("ytcp-notifications-dialog,ytcp-notification-menu"));
  });
}

function collectNotificationEvents(config, inboxLabels = null) {
  const channel = detectChannelName();
  const channelId = detectChannelId();
  const selector = rowSelector(config);
  const rows = inboxLabels ? [] : notificationRows(config);
  const labels = inboxLabels || accessibleLabels(config);
  const events = [];
  let incomplete = false;
  for (const [index, element] of [...rows, ...labels].entries()) {
    const aria = index >= rows.length;
    const row = element.closest(selector) || element;
    const rowChannel = row.getAttribute("data-channel-id") || row.getAttribute("channel-id");
    if (rowChannel && rowChannel !== channelId) {
      incomplete = true;
      continue;
    }
    const textContent = aria ? element.getAttribute("aria-label") : element.innerText || element.textContent;
    const rawText = collapseLongText(textContent).replace(/^new notification[.:]?\s*/i, "");
    if (!/^(?:your )?(?:(?:title|thumbnail) )?(?:a\/b test|ab test|test\b|experiment\b|not enough (?:views|impressions))/i.test(rawText)) continue;
    // Aggregated labels have no single native ID, URL, type or age. Split
    // before extracting fields so identical titles at different ages survive.
    const offsets = Array.from(rawText.matchAll(/\b(?:new notification[.:]\s*)?(?:(?:thumbnail|title) )?a\/b test (?:won|performed well for all|inconclusive)\b/gi),
      match => match.index);
    const multiple = offsets.length > 1;
    const parts = multiple ? offsets.map((start, i) => rawText.slice(start, offsets[i + 1]).trim()) : [rawText];
    const linkedUrl = multiple ? "" : findStudioVideoUrl(row);
    for (const part of parts) {
      const copy = part.replace(/^new notification[.:]\s*/i, "");
      const text = trimNotificationTail(copy).replace(/^(?:title|thumbnail) (?=a\/b test )/i, "");
      if (!isRelevant(text, config)) {
        if (/^a\/b test (?:won|performed well for all|inconclusive)\b/i.test(text)) incomplete = true;
        continue;
      }
      const videoId = extractVideoId(linkedUrl);
      events.push({
        source: aria ? "studio_accessibility_label" : "notification_row",
        parserVersion: PARSER_VERSION, notificationId: extractNotificationId(multiple ? null : row, text, aria), rawText: text,
        url: videoId ? linkedUrl : "https://studio.youtube.com/channel/" + channelId,
        videoId, channel, channelId, ...observedType(copy, multiple ? null : row),
        videoTitle: extractNotificationVideoTitle(text), detectedOutcome: detectNotificationOutcome(text),
        notificationAge: extractAgeAfterSnippet(copy, text), observedAt: new Date().toISOString()
      });
    }
  }
  return { events, rows: rows.length, labels: labels.length, incomplete };
}

function verifiedEmpty() {
  return queryAllDeep("ytcp-notifications-dialog,ytcp-notification-menu,ytd-multi-page-menu-renderer,ytcp-inbox-content").some(panel =>
    isVisible(panel) && !inboxBlocked(panel) &&
    (/^(?:notifications\s*)?(?:no notifications(?: yet)?|you have no notifications|bildirim yok)[.!]?$/i.test(collapseText(panel.innerText)) ||
      queryAllDeep("ytcp-notifications-empty-state,[data-notifications-empty=true]", panel).some(isVisible)));
}

// Independent of the event parser: only a matched heading, title and its
// corresponding Studio sentence may leave the panel. Never retain raw copy.
const WITNESS_EVIDENCE = {
  won: /^We updated your video to use the winner/i,
  "performed well for all": /^Results? with very similar performance/i,
  inconclusive: /^(?:The test completed with no winner|Not enough (?:views|impressions|data|traffic) to (?:determine|declare) a winner)/i
};

function sampleBellText(witness, value) {
  if (!value) return;
  if (value.length > 64000) witness.truncated = true;
  const source = value.slice(0, 64000).replace(/[^\S\r\n]+/g, " ");
  const headings = /A\/B\s+test\s+(won|performed\s+well\s+for\s+all|inconclusive)\s+/gi;
  for (const heading of source.matchAll(headings)) {
    const status = heading[1].toLowerCase().replace(/\s+/g, " ");
    const start = heading.index + heading[0].length;
    const part = source.slice(start, start + 360);
    // Keep line breaks as row boundaries. A title can have its own colons.
    const boundary = part.match(/^([^\r\n]+?):\s*(?=We updated|Results? with|The test completed|Not enough)/i);
    if (!boundary) {
      if (/^[^\r\n]{201}/.test(part)) witness.truncated = true;
      continue;
    }
    const title = boundary[1].trim();
    if (!title || /A\/B\s+test|new notification|\d+ \w+ ago|https?:\/\/|\S+@\S+\.\S+/i.test(title)) continue;
    const rest = part.slice(boundary[0].length).replace(/\s+/g, " ");
    const evidence = rest.match(WITNESS_EVIDENCE[status])?.[0];
    if (!evidence) continue;
    const tail = rest.slice(evidence.length);
    if (!/^(?:$|[\s.,!\d]|(?:(?:title|thumbnail) )?A\/B test|New notification)/i.test(tail)) continue;
    if (title.length > 200) {
      witness.truncated = true;
      continue;
    }
    const age = tail.match(/^[.,!\s]*(\d{1,4} (?:second|minute|hour|day|week|month|year)s? ago|just now|today|yesterday)/i)?.[1].toLowerCase() || "";
    const text = "A/B test " + status + " " + title + ": " + evidence[0].toUpperCase() + evidence.slice(1).toLowerCase();
    // A label may omit the timestamp present in the rendered panel.
    const duplicate = witness.items.find(item => item.text === text && (!age || !item.age || item.age === age));
    if (duplicate) {
      duplicate.age ||= age;
    } else if (witness.items.length < 60) {
      witness.items.push({ text, age });
    } else {
      witness.truncated = true;
      return;
    }
  }
}

function sampleBellSurfaces(witness, config) {
  const selectors = [INBOX, "ytcp-notifications-dialog", "ytcp-notification-menu", ...NOTIFICATION_SELECTORS,
    "ytd-multi-page-menu-renderer", "tp-yt-iron-dropdown", ...selectorList(config.notificationSurfaceSelectors, [])];
  const busy = "[aria-busy=true],[role=progressbar]";
  const excluded = "input,textarea,[contenteditable=true],ytcp-social-suggestions-textbox,[aria-hidden=true]," + busy;
  function readVisibleText(text) {
    const content = text?.slice(0, 64000).trim().replace(/\s+/g, " ");
    if (!content || /^(?:(?:notifications|bildirimler|all|earn|policy|analytics|ideas|news|today|this week|older|loading[.\u2026]*)\s*)+$/i.test(content)) return;
    witness.readable = true;
    sampleBellText(witness, text);
  }
  for (const panel of queryAllDeep(selectors.join(","))) {
    if (panel === document.body || panel === document.documentElement || !isVisible(panel) ||
        panel.closest(excluded) || panel.querySelector?.(busy)) continue;
    const text = panel.innerText || "";
    const label = panel.getAttribute("aria-label") || "";
    // Generic dropdowns can also be account menus or other Studio controls.
    if (["ytd-multi-page-menu-renderer", "tp-yt-iron-dropdown"].includes(panel.localName) &&
        !/notifications?|bildirim/i.test(text + " " + label)) continue;
    readVisibleText(text);
    sampleBellText(witness, label);
    for (const node of queryAllDeep("*", panel)) {
      if (node === panel) continue;
      const shadowChild = node.parentNode?.host;
      const aria = node.getAttribute("aria-label");
      const empty = node.matches("ytcp-notifications-empty-state,[data-notifications-empty=true]");
      if ((!shadowChild && !aria && !empty) || !isVisible(node) || node.closest(excluded)) continue;
      if (empty) witness.readable = true;
      if (shadowChild) readVisibleText(node.innerText);
      if (aria && node.matches("a") && node.closest("ytcp-inbox-item") && node.closest(INBOX)) readVisibleText(aria);
      else sampleBellText(witness, aria);
    }
  }
  // Some Studio layouts expose only a marked notification label.
  for (const node of queryAllDeep("[aria-label]")) {
    const label = node.getAttribute("aria-label");
    if (/^new notification[.:]\s*(?:(?:title|thumbnail) )?A\/B test /i.test(label) &&
        isVisible(node) && !node.closest(excluded)) sampleBellText(witness, label);
  }
  if (witness.items.length) witness.readable = true;
}

// In an inactive tab Studio can populate the inbox without painting the
// dialog. Never certify a list left in the DOM from an earlier check.
function backgroundInbox(config, channelId) {
  if (!config.accessibleLabelsEnabled || !location.href.startsWith("https://studio.youtube.com/channel/" + channelId)) return null;
  const panels = queryAllDeep(INBOX);
  if (panels.length !== 1) return null;
  const panel = panels[0];
  if (isVisible(panel) && !panel.closest("[aria-hidden=true]")) return null;
  const dialog = panel.closest("tp-yt-paper-dialog,ytcp-inbox");
  if (!dialog || inboxBlocked(panel, true)) return null;
  const items = [...panel.querySelectorAll("ytcp-inbox-item")];
  if (!items.length) return null;
  const links = [];
  for (const item of items) {
    const anchors = item.querySelectorAll("a[aria-label]");
    if (anchors.length !== 1 || !anchors[0].getAttribute("aria-label").trim() ||
        item.closest("[contenteditable=true],input,textarea") ||
        ["data-channel-id","channel-id"].some(key => item.hasAttribute(key) && item.getAttribute(key) !== channelId)) return null;
    links.push(anchors[0]);
  }
  return links;
}

async function scrapeStudioNotifications(config, collectWitness = true, freshChannelId = "", expectedChannelId = "") {
  const url = location.href;
  // Leave headroom for the worker's boundedTabCall, including menu retries.
  const scrollDeadline = Date.now() + 8000 + config.waitAfterOpenMs + config.waitForRowsMs +
    config.scrollRounds * config.scrollDelayMs;
  const channelId = detectChannelId();
  if (!channelId) throw new Error("No verified channel ID.");
  if ((expectedChannelId && channelId !== expectedChannelId) || studioAccessBlocked()) {
    throw new Error("Wrong channel or Studio sign-in required.");
  }
  // Only the worker that just created this inactive dashboard can vouch
  // for preloaded rows. On a reused page require a newly populated inbox.
  const newDashboard = freshChannelId === channelId && performance.now() < 60000 &&
    url.replace(/\/$/, "") === "https://studio.youtube.com/channel/" + channelId;
  const hadInbox = queryAllDeep("ytcp-inbox-content ytcp-inbox-item").length > 0;
  const canReadBackground = newDashboard || !hadInbox;
  const readBackground = () => canReadBackground && backgroundInbox(config, channelId);
  const events = [];
  const witness = { readable: false, truncated: false, items: [] };
  let rows = 0;
  let labels = 0;
  let incomplete = false;
  function collect() {
    if (queryAllDeep(INBOX).some(panel=>isVisible(panel) && inboxBlocked(panel))) return false;
    try {
      if (collectWitness) sampleBellSurfaces(witness, config);
    } catch {
      // A failed diagnostic read must never change the normal scrape.
      witness.truncated = true;
    }
    const capture = collectNotificationEvents(config);
    incomplete ||= capture.incomplete;
    events.push(...capture.events);
    rows = Math.max(rows, capture.rows);
    labels = Math.max(labels, capture.labels);
    return true;
  }
  collect();
  const opened = await openNotificationMenu(config, readBackground, newDashboard);
  if (!opened && lastNotificationOpenResult?.attempts) collect();
  if (opened) {
    await delay(config.waitAfterOpenMs);
    const deadline = Date.now() + config.waitForRowsMs;
    collect();
    while (!rows && !events.length && !verifiedEmpty() && Date.now() < deadline) {
      await delay(400);
      collect();
    }
    if (!notificationSurfaceVisible(config) || !await scrollNotificationSurfaces(config, collect, scrollDeadline, url)) {
      incomplete = true;
      witness.truncated = true;
    }
  }
  let backgroundRows = 0;
  if (!rows && !events.length && (newDashboard || lastNotificationOpenResult?.attempts)) {
    const links = readBackground();
    if (links) {
      const capture = collectNotificationEvents(config, links);
      incomplete ||= capture.incomplete;
      events.push(...capture.events);
      backgroundRows = links.length;
      labels = Math.max(labels, backgroundRows);
      if (collectWitness) {
        witness.readable = true;
        for (const link of links) sampleBellText(witness, link.getAttribute("aria-label"));
      }
    }
  }
  if (url !== location.href || channelId !== detectChannelId() || studioAccessBlocked() ||
      events.some(event => event.channelId !== channelId)) {
    throw new Error("Channel changed during capture.");
  }
  const blocked = !backgroundRows && queryAllDeep(INBOX).some(panel=>isVisible(panel) && inboxBlocked(panel));
  const readMethod = blocked ? "unread" : rows ? "rows" : events.length || backgroundRows ? "accessibility" : verifiedEmpty() ? "empty" : "unread";
  if (blocked) witness.truncated = true;
  const combined = compactEvents([...events, ...collectStudioPageStatusEvents(detectChannelName())]);
  return {
    events: combined,
    diagnostics: {
      url, channel: detectChannelName(), channelId, menuOpened: opened, readMethod,
      backgroundRows, newDashboard, notificationButtonFound: Boolean(lastNotificationOpenResult?.foundButton),
      visibleNotificationContainers: rows, accessibleNotificationCount: labels,
      notificationOpenResult: lastNotificationOpenResult, checkedAt: new Date().toISOString(),
      truncated: incomplete, witness, eventCount: combined.length, pageIdentity: detectPageIdentity()
    }
  };
}

function studioTabStatus() {
  return {
    url: location.href, channel: detectChannelName(), channelId: detectChannelId(),
    notificationButtonFound: Boolean(findNotificationButton()), pageIdentity: detectPageIdentity(),
    visibleNotificationContainers: notificationRows(DEFAULT_RUNTIME_CONFIG).length,
    accessibleNotificationCount: accessibleLabels(DEFAULT_RUNTIME_CONFIG).length, checkedAt: new Date().toISOString()
  };
}

function schedulePageStatusScans() {
  window.setTimeout(autoSendStudioPageStatus, 2500);
  window.setTimeout(autoSendStudioPageStatus, 8000);
}

async function autoSendStudioPageStatus(reportsOnly = false) {
  if (suppressPagePush || globalThis.__abTemporaryDocument) return;
  const events = collectStudioPageStatusEvents(detectChannelName(), reportsOnly)
    .filter(event => !event.reportDetail || !deliveredReports.has(event.notificationId));
  if (!events.length) return;
  const result = await chrome.runtime.sendMessage({ type: "studio-notifications", events }).catch(() => null);
  if (result?.ok && !result.queued && !result.retryQueued) {
    for (const event of events) if (event.reportDetail) deliveredReports.add(event.notificationId);
  }
}

function studioAccessBlocked() {
  return queryAllDeep("ytcp-sign-in,ytcp-error-page,ytcp-access-denied,form[action*='accounts.google.com']").some(isVisible);
}

// Never open the bell for a case. Wait for the editor's own status element,
// not a title, notification, description or text elsewhere in the document.
async function readVideoStatus({ videoId, channelId, testType, requireRange = true, waitMs = 8000 }) {
  const url = "https://studio.youtube.com/video/" + videoId + "/edit";
  const until = Date.now() + Math.min(12000, Math.max(0, waitMs));
  let identified = false;
  do {
    const observed = detectChannelId();
    if (location.href !== url || studioAccessBlocked() || ((observed || identified) && observed !== channelId)) {
      return { ok: false, error: "Studio account, access or video changed." };
    }
    if (observed) {
      identified = true;
      const matches = collectStudioPageStatusEvents(detectChannelName()).filter(event =>
        !testType || testType === "all" || !event.explicitTestType || event.explicitTestType === testType);
      if (matches.length > 1) return { ok: false, error: "Multiple video statuses." };
      if (matches.length && (!requireRange || (matches[0].runStartText && matches[0].runEndText)) &&
          location.href === url && detectChannelId() === channelId) {
        const event = matches[0];
        return { ok: true, event: { ...event, readMethod: "structured_status",
          pageIdentity: { url, channelId: observed, videoId: event.videoId } } };
      }
    }
    if (Date.now() >= until) break;
    await delay(400);
  } while (Date.now() <= until);
  return { ok: false, error: identified ? "No distinct test status on the video." : "Studio channel not confirmed." };
}

function visibleTestReport(videoId) {
  const reports = new Map();
  for (const dialog of queryAllDeep('[role="dialog"],dialog,ytcp-dialog,ytcp-video-experiment-report,ytcp-test-and-compare-report')) {
    if (!isVisible(dialog) || dialog.closest('[aria-hidden=true],[aria-busy=true],[contenteditable=true]')) continue;
    const text = collapseLongText(dialog.innerText || "").slice(0, 8000);
    const verdict = "(Not enough (?:views|impressions|data|traffic) to (?:declare|determine) a winner|Performed similarly|Performed the same|No clear winner)";
    const header = text.match(new RegExp("^(?:(?:Close|Back) )?(?:(title|thumbnail) only A/B test report|A/B test report (title|thumbnail) only)\\s*[.:]?\\s*" + verdict + "\\b", "i"));
    if (!header || (text.match(/A\/B test report/gi) || []).length !== 1 ||
        (text.match(/test finished\. ran from /gi) || []).length !== 1 ||
        (text.match(/watch time share/gi) || []).length < 2) continue;
    const ids = [...queryAllDeep("[video-id],[data-video-id],img, a[href]", dialog), dialog].flatMap(node => [
      node.getAttribute("video-id"), node.getAttribute("data-video-id"),
      ...[node.currentSrc, node.getAttribute("src"), node.getAttribute("href")].map(value =>
        value?.match(/\/vi(?:_webp)?\/([\w-]{11})\//)?.[1])
    ]).filter(Boolean);
    if (!ids.length || ids.some(id => id !== videoId)) continue;
    const range = text.match(/test finished\. ran from ([^.]{6,75}?) to ([^.]{6,75}?)(?:\.|$)/i);
    if (!range) continue;
    const type = (header[1] || header[2]).toLowerCase();
    const rawText = type + " test finished. Ran from " + range[1] + " to " + range[2] + ". " + header[3] + ".";
    reports.set(rawText, { rawText, type, start: range[1], end: range[2],
      shares: reportShares(text.slice(header[0].length, range.index)) });
  }
  return reports.size === 1 ? [...reports.values()][0] : null;
}

// Each option is its title (none for thumbnails) and one percentage. YouTube shows a dash without enough data.
// Anything that is not one complete split of 100% is left for the reviewer to read.
function reportShares(body) {
  const shares = [];
  const rest = body.replace(/watch time share|now visible to all viewers/gi, " ")
    .replace(/(.*?)(\d{1,3}(?:[.,]\d+)?)\s?%/g, (_, title, share) => {
      shares.push({ title: collapseText(title), share: Number((share.replace(",", ".") / 100).toFixed(4)) });
      return "";
    });
  const labels = (body.match(/watch time share/gi) || []).length;
  const total = shares.reduce((sum, item) => sum + item.share, 0);
  return !rest.trim() && shares.length === labels && labels <= 3 && Math.abs(total - 1) <= 0.015 ? shares : undefined;
}

function collectStudioPageStatusEvents(channel, reportsOnly = false) {
  const videoId = extractVideoId(location.href);
  const channelId = detectChannelId();
  if (!channelId || !videoId || !/^https:\/\/studio\.youtube\.com\/video\/[\w-]+\/edit(?:[/?#]|$)/.test(location.href)) return [];
  const report = visibleTestReport(videoId);
  if (report && !studioAccessBlocked()) {
    return [{ source: "studio_page_status", reportDetail: true, structuredStatus: true, verifiedStatusElement: true, parserVersion: PARSER_VERSION,
      testType: report.type, explicitTestType: report.type, runStartText: report.start, runEndText: report.end,
      notificationId: "page:" + videoId + ":" + report.type + ":" + stableTextId(report.rawText),
      rawText: report.rawText, url: location.href, videoId, channel, channelId,
      ...(report.shares && { reportShares: report.shares }),
      detectedOutcome: detectNotificationOutcome(report.rawText), observedAt: new Date().toISOString() }];
  }
  const events = [];
  if (reportsOnly) return events;
  for (const node of queryAllDeep(STATUS_SELECTOR)) {
    if (!isVisible(node) || node.closest("input,textarea,[contenteditable=true],ytcp-social-suggestions-textbox")) continue;
    const owner = node.closest("[video-id],[data-video-id]");
    const boundId = owner?.getAttribute("video-id") || owner?.getAttribute("data-video-id");
    if (boundId && boundId !== videoId) continue;
    const rawText = collapseText(node.innerText || node.textContent || "");
    if (!/^(?:(?:title|thumbnail|a\/b) )?test finished\. ran from .{8,180}? to .{8,180}?\.?$/i.test(rawText) &&
        !/^(?:title |thumbnail )?a\/b test (?:won|performed well for all|inconclusive)\b/i.test(rawText)) continue;
    const type = observedType(rawText, node);
    const range = rawText.match(/\. ran from (.{8,180}?) to (.{8,180}?)\.?$/i);
    events.push({ source: "studio_page_status", structuredStatus: true, verifiedStatusElement: true, parserVersion: PARSER_VERSION,
      ...(range ? { runStartText: range[1], runEndText: range[2], timePrecision: /\d:\d\d/.test(rawText) ? "minute" : "day" } : {}),
      notificationId: "page:" + videoId + ":" + (type.testType || "") + ":" + stableTextId(rawText),
      rawText, url: location.href, videoId, channel, channelId, ...type,
      detectedOutcome: detectNotificationOutcome(rawText), observedAt: new Date().toISOString() });
  }
  return events;
}

function compactEvents(events) {
  const map = new Map();
  for (const event of events) {
    const key = event.notificationId.startsWith("native:") ?
      JSON.stringify([event.channelId, event.notificationId, event.testType, event.detectedOutcome]) :
      JSON.stringify([event.channelId, event.videoId, event.testType, event.rawText, event.notificationAge?.label,
        event.verifiedStatusElement === true]);
    const existing = map.get(key);
    if (!existing || (!existing.notificationAge?.label && event.notificationAge?.label) ||
        (!existing.videoId && event.videoId && !existing.notificationAge?.label)) map.set(key, event);
  }
  const unique = [...map.values()];
  // A hidden accessibility label can be a second view of a linked row. Match
  // only one unambiguous counterpart; never discard different native IDs.
  const merged = new Set();
  for (const label of unique) {
    if (label.source !== "studio_accessibility_label" || label.notificationId.startsWith("native:")) continue;
    const rows = unique.filter(row => row.source === "notification_row" &&
      row.rawText.replace(/\.$/, "") === label.rawText.replace(/\.$/, "") && row.channelId === label.channelId &&
      (!label.videoId || row.videoId === label.videoId) &&
      (!label.testType || label.testType === row.testType) &&
      (!label.notificationAge?.label || !row.notificationAge?.label || row.notificationAge.label === label.notificationAge.label));
    if (rows.length !== 1) continue;
    const [row] = rows;
    // Prefer the stable accessible copy for existing installations that
    // previously only recognized "New notification." labels.
    if (!row.notificationId.startsWith("native:") && row.rawText !== label.rawText) {
      row.rawText = label.rawText;
      row.notificationId = label.notificationId;
    }
    if (!row.notificationAge?.label && label.notificationAge?.label) {
      row.notificationAge = label.notificationAge;
      row.observedAt = label.observedAt;
    }
    merged.add(label);
  }
  return unique.filter(event => !merged.has(event));
}

function isRelevant(text, runtimeConfig = DEFAULT_RUNTIME_CONFIG) {
  const config = normalizeRuntimeConfig(runtimeConfig);
  if (/^(?:your )?(?:(?:a\/b|title|thumbnail) )?test (?:is )?(?:still )?running\b/i.test(text)) return false;
  if (!text || text.length < config.minTextLength) return false;
  if (text.length > config.maxTextLength) return false;
  const hasConfiguredFinishHint = FINISH_TEXT_HINT.test(text) || runtimePhraseMatch(text, config.finishPhrases);
  if (runtimePhraseMatch(text, config.ignorePhrases) && !hasConfiguredFinishHint) {
    return false;
  }
  if (/^(?:a\/b|ab|thumbnail|title)?\s*test\s+(?:completed|ready)(?:\s+set\s+test)?$/i.test(text)) {
    return false;
  }
  if (/^test finished\.\s*ran from .{8,180}? to .{8,180}?\.$/i.test(text)) {
    return true;
  }
  if (/\ba\/b\s+test\s+(?:won|performed well for all|inconclusive)\b/i.test(text)) {
    return true;
  }
  if (/\bwe updated your video to use the winner\b/i.test(text)) {
    return true;
  }
  if (/\bresults? with very similar performance\b/i.test(text)) {
    return true;
  }
  if (/\btest completed with no winner\b/i.test(text)) {
    return true;
  }
  if (/\brunning\b/i.test(text) && !/\b(finished|complete|completed|ended|result|results|winner|won|selected|ready|not enough|no clear)\b/i.test(text)) {
    return false;
  }
  if (/not enough (?:views|impressions|data|traffic)|no clear|inconclusive|could(?:\s+not|n't) determine/i.test(text)) return true;
  if (runtimePhraseMatch(text, config.finishPhrases)) return true;
  const hasTestContext = /\b(test and compare|test & compare|a\/b|ab test|experiment|thumbnail test|title test)\b/i.test(text);
  const hasFinishContext = /\b(finished|complete|completed|ended|result|results|winner|won|selected|ready)\b/i.test(text);
  return hasTestContext && hasFinishContext;
}

function extractNotificationVideoTitle(rawText) {
  const text = collapseText(rawText);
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
    .replace(/\s+(?:\d+\s+(?:minute|hour|day|week|month)s?\s+ago|Today|Yesterday|This week)(?:\s+(?:More|Options|Dismiss|Mark as read))?[.!]?$/i, "")
    .trim();
}

function extractAgeAfterSnippet(rawText, snippet) {
  const source = collapseLongText(rawText);
  const target = collapseText(snippet);
  const index = source.indexOf(target);
  const tail = index >= 0 ? source.slice(index + target.length, index + target.length + 120) : source;
  const match = tail.match(/\b(\d+)\s+(minute|hour|day|week|month)s?\s+ago\b/i);
  if (!match) return { label: "", days: null };
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const minutes = amount * ({ minute: 1, hour: 60, day: 1440, week: 10080, month: 43200 })[unit];
  return { label: match[0], days: minutes / 1440 };
}

function collapseText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
}

function collapseLongText(value) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 16000);
}

function isVisible(element) {
  const rect = element.getBoundingClientRect();
  if (!rect.width || !rect.height) return false;
  const style = window.getComputedStyle(element);
  return style.visibility !== "hidden" && style.display !== "none" && Number(style.opacity || 1) > 0;
}

function detectChannelName() {
  const selectors = [
    "#avatar-btn[aria-label]",
    "ytcp-account-menu #channel-title",
    "[data-channel-name]",
    "meta[itemprop='name']"
  ];
  for (const selector of selectors) {
    const element = queryOneDeep(selector);
    const value =
      element?.getAttribute("data-channel-name") ||
      element?.getAttribute("aria-label") ||
      element?.getAttribute("content") ||
      element?.textContent ||
      "";
    const cleaned = cleanChannelLabel(value);
    if (cleaned) return cleaned;
  }
  return "";
}

function detectChannelId() {
  const urlId = location.href.match(/^https:\/\/studio\.youtube\.com\/channel\/(UC[\w-]{10,})(?:[/?#]|$)/)?.[1] || "";
  const ids = new Set(urlId ? [urlId] : []);
  for (const element of queryAllDeep("ytcp-app[channel-id],ytcp-app[data-channel-id],ytcp-account-menu [aria-current=true],#avatar-btn[data-channel-id],ytcp-navigation-drawer a[href*='/channel/UC']")) {
    const value = element.getAttribute("data-channel-id") || element.getAttribute("channel-id") ||
      element.getAttribute("href")?.match(/\/channel\/(UC[\w-]{10,})(?:[/?#]|$)/)?.[1];
    if (/^UC[\w-]{10,}$/.test(value)) ids.add(value);
  }
  return ids.size === 1 ? [...ids][0] : "";
}

function cleanChannelLabel(value) {
  return String(value || "")
    .replace(/^Account menu[:\s]*/i, "")
    .replace(/^Current account[:\s]*/i, "")
    .replace(/\s+-\s+YouTube Studio.*$/i, "")
    .trim();
}

function findStudioVideoUrl(element) {
  const links = [element.closest("a[href]"), ...queryAllDeep("a[href]", element)];
  const videos = new Map();
  for (const link of links) {
    const href = link?.href || "";
    if (!/^https:\/\/(?:(?:www\.|studio\.)?youtube\.com|youtu\.be)\//i.test(href)) continue;
    const videoId = extractVideoId(href);
    if (videoId) videos.set(videoId, href);
  }
  return videos.size === 1 ? videos.values().next().value : "";
}

async function openNotificationMenu(runtimeConfig = DEFAULT_RUNTIME_CONFIG, readBackground = () => null, newDashboard = false) {
  const config = normalizeRuntimeConfig(runtimeConfig);
  let button = findNotificationButton(config);
  if (newDashboard && !button && !readBackground()) {
    const deadline = Date.now() + config.waitForRowsMs;
    while (!button && !readBackground() && Date.now() < deadline) {
      await delay(300);
      button = findNotificationButton(config);
    }
  }
  lastNotificationOpenResult = {
    foundButton: Boolean(button),
    buttonLabel: button ? notificationButtonLabel(button) : "",
    opened: false,
    attempts: 0,
    surfaceVisible: notificationSurfaceVisible(config)
  };
  if (lastNotificationOpenResult.surfaceVisible) {
    lastNotificationOpenResult.opened = true;
    return true;
  }
  if (!button || readBackground()) return false;
  const started = Date.now();
  const wait = newDashboard ? Math.max(config.waitForRowsMs, 5000) :
    document.hidden ? Math.min(config.waitForRowsMs, 2000) : config.waitForRowsMs;
  for (let attempt = 0; Date.now() - started < wait; attempt += 1) {
    lastNotificationOpenResult.attempts = attempt + 1;
    const expanded = button.getAttribute("aria-expanded") === "true";
    if (!expanded && attempt === 0) clickLikeUser(button);
    await delay(400);
    lastNotificationOpenResult.surfaceVisible = notificationSurfaceVisible(config);
    if (lastNotificationOpenResult.surfaceVisible) {
      lastNotificationOpenResult.opened = true;
      return true;
    }
    if (readBackground()) {
      // Let Studio finish hydrating a batch before taking the snapshot.
      await delay(350);
      if (readBackground()) return false;
    }
  }
  lastNotificationOpenResult.surfaceVisible = notificationSurfaceVisible(config);
  lastNotificationOpenResult.opened = lastNotificationOpenResult.surfaceVisible;
  return lastNotificationOpenResult.opened;
}

function findNotificationButton(runtimeConfig = DEFAULT_RUNTIME_CONFIG) {
  const selectors = selectorList(runtimeConfig.notificationButtonSelectors, NOTIFICATION_BUTTON_SELECTORS);
  if (!selectors.length) return null;
  for (const element of queryAllDeep(selectors.join(","))) {
    const clickable = findClickable(element);
    if (!clickable || !isVisible(clickable) || clickable.disabled || clickable.getAttribute("aria-disabled") === "true") continue;
    // Broad selectors also match settings, subscription toggles and
    // "mark notification as read". Only the bell itself is a scan control.
    if (element.matches("#notification-button,ytcp-notification-button,ytcp-notifications-button,ytd-notification-topbar-button-renderer") ||
        element.closest("ytcp-notification-button,ytcp-notifications-button,ytd-notification-topbar-button-renderer")) return clickable;
    const label = clickable.getAttribute("aria-label") || clickable.getAttribute("tooltip-label") ||
      clickable.getAttribute("title") || clickable.textContent;
    if (/^(?:notifications|bildirimler)(?:[,:. ]+[\d+]+(?: unread notifications?)?)?$/i.test(collapseText(label))) return clickable;
  }
  return null;
}

function extractNotificationId(element, text, aria) {
  const nativeId = element?.getAttribute?.("data-notification-id") || element?.getAttribute?.("notification-id") || "";
  if (nativeId) return "native:" + nativeId;
  return (aria ? "aria:" : "synthetic:") + stableTextId(stableNotificationIdentityText(text));
}

function stableNotificationIdentityText(value) {
  return trimNotificationTail(collapseText(value));
}

function detectNotificationOutcome(value) {
  const text = String(value || "");
  const bell = text.match(/^(?:new notification[.:]?\s*)?(?:(?:your )?(?:title|thumbnail) )?a\/b test (won|performed well for all|inconclusive)\b/i);
  if (bell) return {won:"winner", "performed well for all":"performed_same", inconclusive:"inconclusive"}[bell[1].toLowerCase()];
  if (/not enough (?:views|impressions|data|traffic)/i.test(text)) return "inconclusive";
  if (/performed well for all|very similar performance|performed similarly|performed the same/i.test(text)) return "performed_same";
  if (/completed with no winner|no winner|no clear|inconclusive/i.test(text)) return "inconclusive";
  if (/a\/b test won|updated your video to use the winner/i.test(text)) return "winner";
  return "unknown";
}

function stableTextId(value) {
  let hash = 0x811c9dc5;
  const text = String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function notificationScrollers(config) {
  const surfaces = queryAllDeep(
    selectorList(config.notificationSurfaceSelectors, NOTIFICATION_SURFACE_SELECTORS).join(",")
  ).filter(panel => isVisible(panel) && !panel.closest("[aria-hidden=true]"));
  const containers = new Set();
  function add(candidate) {
    if (!candidate || candidate === document.body || candidate === document.documentElement ||
        !candidate.clientHeight || candidate.scrollHeight <= candidate.clientHeight + 1 ||
        window.getComputedStyle(candidate).overflowY === "visible" || !isVisible(candidate)) return;
    containers.add(candidate);
  }
  for (const surface of surfaces) {
    // Look inside the dialog, never at the dashboard behind it. A virtual
    // list may temporarily have no row while the next window is loading.
    if (surface.matches("tp-yt-iron-dropdown") && !surface.querySelector(INBOX + "," + ROW_SELECTOR)) continue;
    add(surface);
    if (surface.matches("ytd-notification-renderer")) {
      add(surface.parentElement);
      add(surface.parentElement?.parentElement);
    } else if (surface.matches(NOTIFICATION_SURFACE_SELECTORS.join(","))) {
      for (const child of queryAllDeep("*", surface)) {
        if (child !== surface && !child.closest(ROW_SELECTOR)) add(child);
      }
    }
  }
  return containers;
}

// Offscreen rows are already parsed. Only treat a list as fully mounted if
// readable rows span its extent, not just the ends of a virtual spacer.
function mountedRows(panel, config) {
  const top = panel.getBoundingClientRect().top + panel.clientTop;
  const origin = top - panel.scrollTop;
  const rows = notificationRows(config, panel).map(row => row.getBoundingClientRect()).sort((a,b) => a.top-b.top);
  let end = 0;
  for (const row of rows) {
    if (row.top - origin > end + 16) break;
    end = Math.max(end, row.bottom - origin);
  }
  // An old row in the overlapping margin is not evidence of a new window.
  const middle = top + panel.clientHeight / 2;
  return {
    height: panel.scrollHeight,
    full: end > 0 && end >= panel.scrollHeight - 16,
    populated: rows.length > 0,
    centered: rows.some(row => row.bottom >= middle - 16 && row.top <= middle + 16)
  };
}

function movePanel(panel, top) {
  if (panel.scrollTo) panel.scrollTo({top, behavior:"instant"});
  else panel.scrollTop = top;
}

async function scrollNotificationSurfaces(config, collect, deadline, url) {
  const panels = notificationScrollers(config);
  const completed = new Map();
  let remaining = 96;
  for (const panel of panels) {
    const initial = panel.scrollTop ?? 0;
    const inbox = panel.closest(INBOX);
    const bottom = () => Math.max(0, panel.scrollHeight - panel.clientHeight);
    const stride = () => Math.floor(panel.clientHeight * 0.8);
    if ((inbox && inboxBlocked(inbox)) || !stride()) return false;
    let mounted = mountedRows(panel, config);
    // A complete DOM snapshot needs no scrolling to prove coverage. Keep
    // probing ordinary short lists for lazy appends when scrolling is on.
    if (!config.scrollRounds || (mounted.full && initial + bottom() >= remaining * stride())) {
      if (!mounted.full) return false;
      completed.set(panel, panel.scrollHeight);
      continue;
    }
    let last = initial;
    let interrupted = false;
    const cancel = () => { interrupted = true; };
    const inputs = ["wheel", "touchstart", "pointerdown"];
    for (const type of inputs) panel.addEventListener?.(type, cancel, {passive:true, capture:true});
    let changedAt = 0;
    const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => { changedAt = Date.now(); });
    observer?.observe(panel, {subtree:true, childList:true, characterData:true, attributes:true,
      attributeFilter:["aria-label","aria-busy","aria-hidden"]});
    const current = () => !interrupted && location.href === url && panel.isConnected !== false && isVisible(panel) &&
      panel.scrollTop === last && !panel.closest("[aria-hidden=true]");
    try {
      let ascending = true;
      while (true) {
        if (Date.now() >= deadline || remaining-- <= 0 || !stride()) return false;
        // Recompute after every render, including on the way up from a
        // user's saved position. Never stretch a stride to meet a budget.
        const target = ascending ? Math.max(0, last - stride()) : Math.min(bottom(), last + stride());
        changedAt = 0;
        const started = Date.now();
        movePanel(panel, target);
        last = panel.scrollTop;
        if (Math.abs(last - target) > 1) return false;
        if (target === 0) ascending = false;
        panel.dispatchEvent(new Event("scroll", { bubbles: true }));
        // Static lists need no repeat parse. Recycled rows need time to
        // change and settle; the tail also needs time to append another page.
        const tail = last >= bottom() - 1;
        const wait = Math.max(config.scrollDelayMs, 500);
        const limit = Math.min(deadline, started + wait + 1000);
        while (true) {
          await delay(observer ? 40 : wait);
          if (!current() || Date.now() >= limit) return false;
          if (inbox && inboxBlocked(inbox)) continue;
          const elapsed = Date.now() - started;
          if (observer && (tail || (!mounted.full && !changedAt)) && elapsed < wait) continue;
          if (changedAt && Date.now() - changedAt < 100) continue;
          if (mounted.full && !changedAt && !tail && mounted.height === panel.scrollHeight) break;
          mounted = mountedRows(panel, config);
          if (inbox && (!mounted.populated || (!mounted.full && !mounted.centered && !changedAt))) continue;
          if (!collect()) return false;
          break;
        }
        if (!ascending && last >= bottom() - 1) break;
      }
      completed.set(panel, panel.scrollHeight);
    } finally {
      observer?.disconnect();
      for (const type of inputs) panel.removeEventListener?.(type, cancel, true);
      if (!interrupted && panel.isConnected !== false && panel.scrollTop === last && last !== initial) {
        movePanel(panel, initial);
      }
    }
  }
  return [...notificationScrollers(config)].every(panel => completed.get(panel) === panel.scrollHeight);
}

function findClickable(element) {
  if (!element) return null;
  const inner = queryOneDeep(
    "button, #button, [role='button'], ytcp-icon-button, tp-yt-paper-icon-button, yt-icon-button",
    element
  );
  if (inner && inner !== element && isVisible(inner)) return inner;
  if (element.matches?.("button, [role='button'], ytcp-icon-button, tp-yt-paper-icon-button, yt-icon-button")) {
    return element;
  }
  return inner || null;
}

function notificationSurfaceVisible(runtimeConfig = DEFAULT_RUNTIME_CONFIG) {
  return queryAllDeep(
    selectorList(runtimeConfig.notificationSurfaceSelectors, NOTIFICATION_SURFACE_SELECTORS).join(",")
  ).some(panel => isVisible(panel) && !panel.closest("[aria-hidden=true]") &&
    (panel.localName !== "tp-yt-iron-dropdown" || panel.querySelector(INBOX + "," + ROW_SELECTOR)));
}

function clickLikeUser(element) {
  try {
    element.scrollIntoView?.({ block: "center", inline: "center" });
    element.focus?.();
  } catch {}
  const mouseOptions = { bubbles: true, cancelable: true, composed: true, view: window, button: 0 };
  if (typeof PointerEvent === "function") {
    element.dispatchEvent(new PointerEvent("pointerdown", { ...mouseOptions, pointerId: 1, pointerType: "mouse", isPrimary: true }));
  }
  element.dispatchEvent(new MouseEvent("mousedown", mouseOptions));
  element.dispatchEvent(new MouseEvent("mouseup", mouseOptions));
  element.click?.();
}

function notificationButtonLabel(element) {
  if (!element) return "";
  return [
    element.getAttribute("aria-label"),
    element.getAttribute("title"),
    element.getAttribute("tooltip-label"),
    element.textContent
  ]
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function detectPageIdentity() {
  const text = collapseText(document.body?.innerText || "").slice(0, 5000);
  return {
    title: document.title || "",
    url: location.href,
    accountHints: [],
    hasStudioText: /youtube studio|dashboard|content|analytics/i.test(text),
    hasYoutubeNotificationsText: /notifications|bildirimler|a\/b test/i.test(text)
  };
}

function queryOneDeep(selector, root = document) {
  return queryAllDeep(selector, root)[0] || null;
}

function queryAllDeep(selector, root = document) {
  const results = [];
  const roots = [root];
  const seenRoots = new Set();
  for (let index = 0; index < roots.length; index += 1) {
    const scope = roots[index];
    if (!scope || seenRoots.has(scope)) continue;
    seenRoots.add(scope);
    if (scope.nodeType === Node.ELEMENT_NODE && scope.matches?.(selector)) results.push(scope);
    if (scope.shadowRoot) roots.push(scope.shadowRoot);
    for (const match of scope.querySelectorAll?.(selector) || []) results.push(match);
    const elements = scope.querySelectorAll?.("*") || [];
    for (const element of elements) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
    }
  }
  return Array.from(new Set(results));
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeRuntimeConfig(value = {}) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  return {
    ...DEFAULT_RUNTIME_CONFIG,
    ...input,
    minTextLength: clampNumber(input.minTextLength, 8, 120, DEFAULT_RUNTIME_CONFIG.minTextLength),
    maxTextLength: clampNumber(input.maxTextLength, 140, 2000, DEFAULT_RUNTIME_CONFIG.maxTextLength),
    maxEvents: clampNumber(input.maxEvents, 5, 120, DEFAULT_RUNTIME_CONFIG.maxEvents),
    waitAfterOpenMs: clampNumber(input.waitAfterOpenMs, 300, 6000, DEFAULT_RUNTIME_CONFIG.waitAfterOpenMs),
    waitForRowsMs: clampNumber(input.waitForRowsMs, 1000, 12000, DEFAULT_RUNTIME_CONFIG.waitForRowsMs),
    scrollRounds: clampNumber(input.scrollRounds, 0, 8, DEFAULT_RUNTIME_CONFIG.scrollRounds),
    scrollDelayMs: clampNumber(input.scrollDelayMs, 150, 3000, DEFAULT_RUNTIME_CONFIG.scrollDelayMs),
    includeSeenOnManualScan: input.includeSeenOnManualScan !== false,
    accessibleLabelsEnabled: input.accessibleLabelsEnabled !== false,
    notificationSelectors: mergeSelectorList(input.notificationSelectors, 48),
    notificationButtonSelectors: mergeSelectorList(input.notificationButtonSelectors, 48),
    notificationSurfaceSelectors: mergeSelectorList(input.notificationSurfaceSelectors, 32),
    finishPhrases: mergeRuntimePhrases(DEFAULT_RUNTIME_CONFIG.finishPhrases, input.finishPhrases, 80),
    ignorePhrases: mergeRuntimePhrases(DEFAULT_RUNTIME_CONFIG.ignorePhrases, input.ignorePhrases, 100)
  };
}

function mergeSelectorList(value, maxItems) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(value
    .map((item) => String(item || "").trim())
    .filter((item) => item.length >= 2 && item.length <= 180)
    .filter((item) => !/[{};<>]/.test(item))))
    .slice(0, maxItems);
}

function selectorList(configured, fallback) {
  const candidates = Array.from(new Set([...(configured || []), ...fallback]));
  return candidates.filter((selector) => {
    try {
      document.createDocumentFragment().querySelector(selector);
      return true;
    } catch {
      return false;
    }
  });
}

function mergeRuntimePhrases(required, custom, maxItems) {
  const values = [
    ...(Array.isArray(required) ? required : []),
    ...(Array.isArray(custom) ? custom : [])
  ]
    .map((item) => String(item || "").trim())
    .filter((item) => item.length >= 2 && item.length <= 140);
  return Array.from(new Set(values)).slice(0, maxItems);
}

function runtimePhraseMatch(text, phrases = []) {
  const source = String(text || "").toLowerCase();
  return phrases.some((phrase) => {
    const value = String(phrase || "").trim().toLowerCase();
    return value.length >= 2 && source.includes(value);
  });
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.round(number)));
}

function extractVideoId(value) {
  const raw = String(value || "");
  const path = raw.match(/^https:\/\/(?:youtu\.be\/|(?:www\.)?youtube\.com\/(?:shorts|live)\/|studio\.youtube\.com\/video\/)([\w-]{6,})(?:[/?#]|$)/);
  if (path) return path[1];
  if (!/^https:\/\/(?:www\.)?youtube\.com\/watch\?/.test(raw)) return "";
  const id = new URL(raw).searchParams.get("v");
  return /^[\w-]{6,}$/.test(id) ? id : "";
}
