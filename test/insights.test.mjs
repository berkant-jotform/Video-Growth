import test from "node:test";
import assert from "node:assert/strict";
import { buildInsights, completeShares, guessPairs, rateRange } from "../lib/insights.mjs";

const titleTest = (a, b, share, changes) => ({ id: a + b, channel: "Jotform", testType: "title", result: "unknown",
  options: { A: a, B: b }, shares: { A: share, B: Number((1 - share).toFixed(4)) }, ...changes });
const repeat = (count, make) => Array.from({ length: count }, (_, index) => make(index));

test("ranges match the Wilson formula and stay cautious with few tests", () => {
  const range = rateRange(208, 358);
  assert.deepEqual([range.rate, range.low, range.high].map(value => value.toFixed(3)), ["0.581", "0.529", "0.631"]);
  assert.equal(range.verdict, "above");
  assert.equal(rateRange(76, 145).verdict, "unclear");
  assert.equal(rateRange(1, 40).verdict, "below");
  assert.equal(rateRange(9, 9).verdict, "few");
  assert.equal(rateRange(0, 0), null);
});

test("shares count only when every option has one and they add up", () => {
  assert.equal(completeShares(titleTest("One", "Two", 0.4)).length, 2);
  assert.equal(completeShares({ shares: { A: 0.4, B: 0.6 }, options: { A: "1", B: "2", C: "3" } }), null);
  assert.equal(completeShares({ shares: { A: 0.4, B: 0.4 }, options: {} }), null);
  assert.equal(completeShares({ shares: { A: 1 }, options: {} }), null);
  assert.equal(completeShares({}), null);
});

test("channels report dead ends and how often a new option beats A", () => {
  const { total, channels, noAnswer } = buildInsights([
    ...repeat(12, index => titleTest("Old " + index, "New " + index, 0.3)),
    ...repeat(12, index => ({ id: "x" + index, channel: "Jotform Apps AB Test", testType: "title", result: "inconclusive" })),
    titleTest("Tie", "Tied", 0.5)
  ]);
  assert.equal(total, 25);
  assert.deepEqual([noAnswer.hits, noAnswer.total], [12, 25]);
  assert.deepEqual(channels.map(item => [item.name, item.noAnswer.verdict, item.challenger?.hits, item.challenger?.verdict]),
    [["Jotform", "below", 12, "above"], ["Apps", "above", undefined, undefined]]);
});

test("a title pattern is judged only inside tests where the options differ on it", () => {
  const { patterns } = buildInsights([
    ...repeat(30, index => titleTest("Build forms", "How to Build forms", 0.45, { id: index })),
    ...repeat(50, index => titleTest("How to Build", "How to Build it", 0.1, { id: "same" + index })),
    titleTest("Best tools 2026", "Best tools", 0.6), titleTest("7 tools", "Tools", 0.6)
  ]);
  const rate = label => patterns.find(item => item.label === label)?.rate;
  assert.deepEqual([rate("Starts with “How to”").hits, rate("Starts with “How to”").total, rate("Starts with “How to”").verdict], [30, 30, "above"]);
  assert.deepEqual([rate("Has a year").total, rate("Has a number").total], [1, 1]);
  assert.equal(rate("Has a year").verdict, "few");
  assert.equal(rate("Says “free”"), undefined);
});

test("the guessing game never shows a tie, a thumbnail or a missing title", () => {
  const pairs = guessPairs([titleTest("One", "Two", 0.4), titleTest("Close", "Closer", 0.49), titleTest("Three", "", 0.3),
    titleTest("Four", "Five", 0.2, { testType: "thumbnail" })]);
  assert.deepEqual(pairs.map(pair => pair.options.map(item => item.title)), [["One", "Two"]]);
});
