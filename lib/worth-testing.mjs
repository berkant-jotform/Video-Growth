import { rateRange } from "./insights.mjs";

const NEIGHBOURS = 30;

export function dailyViews({ views, publishedAt }, now = Date.now()) {
  const days = Math.max(1, (now - Date.parse(publishedAt)) / 86400000);
  return Number.isFinite(views / days) ? views / days : null;
}

// How often did tests give an answer on the videos with the most similar daily views?
// shortcut: daily views are the lifetime average, not the views during the test. Use impressions from the Reporting API if access becomes possible.
export function worthTesting(perDay, past) {
  const distance = item => Math.abs(Math.log((item.perDay + 1) / (perDay + 1)));
  const similar = [...past].sort((a, b) => distance(a) - distance(b)).slice(0, NEIGHBOURS);
  return { perDay: Math.round(perDay), rate: rateRange(similar.filter(item => item.answered).length, similar.length) };
}
