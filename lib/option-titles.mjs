import { normalizeMatchText } from "./finish-events.mjs";

const SLOTS = ["A", "B", "C"];
const exact = value => String(value || "").normalize("NFC").replace(/\s+/g, " ").trim();

// Exact text first: two options may differ only in punctuation.
function slotsWithTitle(options, title) {
  for (const clean of [exact, normalizeMatchText]) {
    const slots = SLOTS.filter(slot => clean(options?.[slot]) && clean(options[slot]) === clean(title));
    if (slots.length) return slots;
  }
  return [];
}

// Studio's report names the options by title, not by letter.
// Thumbnails have no text to match, so their shares stay in report order.
export function sharesByOption(shares, { options, testType }) {
  if (!shares || testType !== "title") return null;
  const slots = shares.map(item => slotsWithTitle(options, item.title));
  if (slots.some(found => found.length !== 1) || new Set(slots.flat()).size !== shares.length) return null;
  return Object.fromEntries(slots.map(([slot], index) => [slot, shares[index].share]).sort());
}

// Without a clear winner YouTube keeps showing the first option, so a B or C decision
// needs a manual change in Studio. Compare the decision with what YouTube shows now.
export function liveCheck({ testType, options, currentYoutubeTitle, youtubeAppliedVariant, checkedAt, retested, troubles, action }) {
  const choice = action?.action;
  if (action?.status !== "current" || !SLOTS.includes(choice) || retested) return null;
  if (testType === "thumbnail") {
    // shortcut: scans compare images only while a test is open, so a later swap is checked by eye. Send decided tests to compareScanThumbnails to automate it.
    if (youtubeAppliedVariant === choice) return { state: "live" };
    return choice === "A" ? null : { state: "compare" };
  }
  if (testType !== "title" || !options?.[choice] || !exact(currentYoutubeTitle) ||
      troubles?.some(trouble => trouble.code === "youtube_check_failed")) return null;
  if (!(Date.parse(checkedAt) > Date.parse(action.createdAt))) return { state: "pending" };
  const shown = slotsWithTitle(options, currentYoutubeTitle);
  if (shown.includes(choice)) return { state: "live" };
  return shown.length ? { state: "not_live", shows: shown[0] } : { state: "changed" };
}
