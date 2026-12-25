import test from "node:test";
import assert from "node:assert/strict";
import { titleIdeas, titlePrompt } from "../lib/title-ideas.mjs";

const past = (id, A, B, share) => ({ id, channel: "Jotform", testType: "title", options: { A, B }, shares: { A: share, B: Number((1 - share).toFixed(4)) } });

test("ideas come from past tests on the same topic and only from proven patterns", () => {
  const tests = [
    ...Array.from({ length: 30 }, (_, i) => past("free" + i, "Survey maker " + i, "Free survey maker " + i, 0.4)),
    past("order", "Build an order form", "Order form in 5 minutes", 0.3), past("other", "Sign a PDF", "PDF signing explained", 0.6)
  ];
  const ideas = titleIdeas("How to Create an Order Form", tests);
  assert.deepEqual(ideas.similar, [{ id: "order", better: "Order form in 5 minutes", other: "Build an order form", share: 0.7 }]);
  assert.deepEqual(ideas.add.map(item => item.label), ["Says “free”"]);
  assert.deepEqual(titleIdeas("Free order form", tests).add, []);
  const prompt = titlePrompt("How to Create an Order Form", ideas);
  assert.match(prompt, /"Order form in 5 minutes" got 70% of the watch time/);
  assert.match(prompt, /Says “free” \(30 of 30\)/);
  assert.doesNotMatch(prompt, /did worse/);
  assert.deepEqual(titleIdeas("How to use Jotform", tests).similar, []);
  assert.deepEqual(titleIdeas("Anything", []), { similar: [], add: [], drop: [] });
});
