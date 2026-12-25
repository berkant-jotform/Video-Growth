import { buildInsights, guessPairs, titleHas } from "./insights.mjs";

const COMMON = new Set("a an and are as at best by can do for from get guide how in is it jotform make more new of on or step the this to tutorial use using what when why with you your".split(" "));

function words(title) {
  return new Set(String(title).toLowerCase().match(/[\p{L}\p{N}]+/gu)?.filter(word => word.length > 1 && !COMMON.has(word)) || []);
}

// What past tests say about a new title for this video. The writing itself stays with a person or their own AI chat.
export function titleIdeas(title, tests) {
  const pairs = guessPairs(tests);
  const seen = new Map();
  const texts = pairs.map(pair => {
    const own = words(pair.options.map(option => option.title).join(" "));
    for (const word of own) seen.set(word, (seen.get(word) || 0) + 1);
    return own;
  });
  // A rare shared word says more than one that is in every title.
  const similar = pairs.map((pair, index) => ({ pair, score: [...words(title)].filter(word => texts[index].has(word))
    .reduce((sum, word) => sum + Math.log(1 + pairs.length / seen.get(word)), 0) }))
    .filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, 5)
    .map(({ pair }) => {
      const [better, other] = [...pair.options].sort((a, b) => b.share - a.share);
      return { id: pair.id, better: better.title, other: other.title, share: better.share };
    });
  const proven = buildInsights(tests).patterns.filter(item => ["above", "below"].includes(item.rate.verdict) && titleHas(item.label, title) !== null);
  return {
    similar,
    add: proven.filter(item => item.rate.verdict === "above" && !titleHas(item.label, title)),
    drop: proven.filter(item => item.rate.verdict === "below" && titleHas(item.label, title))
  };
}

export function titlePrompt(title, { similar, add, drop }) {
  const list = (heading, items) => items.length ? [heading, ...items.map(item => "- " + item), ""] : [];
  return [
    `Write 5 alternative YouTube titles to A/B test against this one: "${title}"`,
    "",
    ...list("In our past tests, similar titles did like this:", similar.map(item =>
      `"${item.better}" got ${Math.round(item.share * 100)}% of the watch time against "${item.other}"`)),
    ...list("Titles like these did better in our tests:", add.map(item => `${item.label} (${item.rate.hits} of ${item.rate.total})`)),
    ...list("Titles like these did worse in our tests:", drop.map(item => `${item.label} (better in only ${item.rate.hits} of ${item.rate.total})`)),
    "Rules: keep the main keyword, stay under 70 characters, promise only what the video shows, and make each title clearly different from the current one."
  ].join("\n");
}
