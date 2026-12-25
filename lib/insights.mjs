import { canonicalChannelName, compareChannels } from "./channels.mjs";

const SLOTS = ["A", "B", "C"];
export const MIN_TESTS = 10;

// Wilson range: a rate from few tests stays wide instead of looking certain.
export function rateRange(hits, total, z = 1.96) {
  if (!total) return null;
  const rate = hits / total;
  const square = z * z / total;
  const middle = (rate + square / 2) / (1 + square);
  const half = z * Math.sqrt(rate * (1 - rate) / total + square / (4 * total)) / (1 + square);
  const low = Math.max(0, middle - half);
  const high = Math.min(1, middle + half);
  return { hits, total, rate, low, high, verdict: total < MIN_TESTS ? "few" : low > 0.5 ? "above" : high < 0.5 ? "below" : "unclear" };
}

// Every option needs a share and together they must make 100%, as in the strict export.
export function completeShares({ shares = {}, options = {} }) {
  const slots = SLOTS.filter(slot => Number.isFinite(shares[slot]));
  const total = slots.reduce((sum, slot) => sum + shares[slot], 0);
  return slots.length >= 2 && SLOTS.every(slot => !options[slot] || slots.includes(slot)) && Math.abs(total - 1) <= 0.015
    ? slots.map(slot => ({ slot, share: shares[slot], title: String(options[slot] || "") })) : null;
}

const YEAR = /\b20\d\d\b/g;
const PATTERNS = [
  ["Starts with “How to”", title => /^how to\b/i.test(title)],
  ["Asks a question", title => title.includes("?")],
  ["Has a number", title => /\d/.test(title.replace(YEAR, ""))],
  ["Has a year", title => title.search(YEAR) >= 0],
  ["Has brackets", title => /[([]/.test(title)],
  ["Has a colon, dash or bar", title => /[:|–—]| - /.test(title)],
  ["Says “you” or “your”", title => /\byour?\b/i.test(title)],
  ["Says “AI”", title => /\bAI\b/.test(title)],
  ["Says “free”", title => /\bfree\b/i.test(title)],
  ["Says “Jotform”", title => /\bjotform\b/i.test(title)]
];

// null: the pattern compares two titles and says nothing about one alone.
export function titleHas(label, title) {
  const pattern = PATTERNS.find(([name]) => name === label);
  return pattern ? pattern[1](title) : null;
}

const average = items => items.reduce((sum, item) => sum + item.share, 0) / items.length;

// Compare options only inside the same test: same video, same days, same audience.
function patternRate(tests, sides) {
  let hits = 0;
  let total = 0;
  for (const test of tests) {
    const [left, right] = sides(test);
    if (!left.length || !right.length) continue;
    const difference = average(left) - average(right);
    if (Math.abs(difference) < 0.0005) continue;
    total++;
    if (difference > 0) hits++;
  }
  // Many patterns are checked at once, so ask for a 99% range before calling one real.
  return rateRange(hits, total, 2.576);
}

function longerTitle(test) {
  const [shortest, ...rest] = [...test].sort((a, b) => a.title.length - b.title.length);
  const longest = rest.at(-1);
  return longest.title.length - shortest.title.length >= 8 ? [[longest], [shortest]] : [[], []];
}

export function buildInsights(tests = []) {
  const byChannel = new Map();
  for (const test of tests) {
    const name = canonicalChannelName(test.channel) || "Unknown channel";
    if (!byChannel.has(name)) byChannel.set(name, []);
    byChannel.get(name).push(test);
  }
  const summary = items => {
    const pairs = items.map(completeShares).filter(options => options?.length === 2 && options[0].share !== options[1].share);
    return {
      noAnswer: rateRange(items.filter(item => item.result === "inconclusive").length, items.length),
      challenger: rateRange(pairs.filter(([a, b]) => b.share > a.share).length, pairs.length)
    };
  };
  const titled = tests.filter(test => test.testType === "title").map(completeShares)
    .filter(options => options?.every(option => option.title));
  const patterns = [["Is the longer title", longerTitle], ...PATTERNS.map(([label, has]) =>
    [label, options => [options.filter(item => has(item.title)), options.filter(item => !has(item.title))]])]
    .map(([label, sides]) => ({ label, rate: patternRate(titled, sides) })).filter(item => item.rate);
  return {
    total: tests.length,
    ...summary(tests),
    channels: [...byChannel].map(([name, items]) => ({ name, ...summary(items) })).sort((a, b) => compareChannels(a.name, b.name)),
    patterns: patterns.sort((a, b) => Math.abs(b.rate.rate - 0.5) - Math.abs(a.rate.rate - 0.5)),
    titled: titled.length
  };
}

// Pairs with a visible gap, so a guess can be right or wrong.
export function guessPairs(tests = []) {
  return tests.filter(test => test.testType === "title").flatMap(test => {
    const options = completeShares(test);
    return options?.length === 2 && options.every(item => item.title) && Math.abs(options[0].share - options[1].share) >= 0.05
      ? [{ id: test.id, channel: canonicalChannelName(test.channel) || "Unknown channel", options }] : [];
  });
}
