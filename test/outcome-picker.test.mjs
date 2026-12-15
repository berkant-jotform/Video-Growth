import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { displayInconclusiveReason } from "../lib/result-semantics.mjs";
import { explicitOutcomeAction } from "../lib/queue-status.mjs";
import { REVIEW_OUTCOMES, reviewActionLabel } from "../lib/review-outcomes.mjs";
import { reviewOutcomeGuidance } from "../lib/review-session.mjs";

const require = createRequire(import.meta.url);
const { core, presetReact } = require("next/dist/compiled/babel/bundle");
const src = await readFile(new URL("../components/OutcomePicker.jsx", import.meta.url), "utf8");
const { code } = core().transformSync(src.replace(/^import [^;]+;/gm, "").replace(/^export (default )?/gm, ""),
  { configFile:false, babelrc:false, presets:[presetReact()] });
const { OutcomePicker, reportedOutcome } = vm.runInNewContext(code + "\n({ OutcomePicker, reportedOutcome })",
  { React, ...require("lucide-react"), displayInconclusiveReason, explicitOutcomeAction, reviewActionLabel, reviewOutcomeGuidance });
const render = props => renderToStaticMarkup(React.createElement(OutcomePicker, props));
const run = { queueStatus:"confirmed_finished", resultEvidence:"studio_explicit", result:"inconclusive",
  inconclusiveReason:"insufficient_views" };

test("team guidance is visible but does not select an outcome", () => {
  assert.match(render({run}), /A is the usual choice/);
  const html = render({ run: {...run,inconclusiveReason:"",watchTimeShare:{A:0.43,B:0.57}}, variants:["A","B"] });
  assert.match(html, /Consider B: highest watch-time share \(57\.0%\)/);
  assert.match(html, /aria-label="Use variant"/);
  assert.match(html, /<details class="op-alternatives"><summary>Close without choosing a variant/);
  assert.doesNotMatch(html, /aria-pressed="true"/);
});

test("a reported outcome is a hint, never the reviewer selection", () => {
  const html = render({ run });
  assert.doesNotMatch(html, /aria-pressed="true"|<select/);
  assert.match(html, /aria-label="Not enough views" data-reported="true"/);
  const chosen = render({ run, value:"INSUFFICIENT_IMPRESSIONS" });
  assert.match(chosen, /aria-pressed="true" aria-label="Not enough impressions" data-reported="false"/);
  assert.equal(chosen.match(/aria-pressed="true"/g).length, 1);
  assert.equal(reportedOutcome({ ...run, finishEventText:"Not enough data to determine a winner" }), "INSUFFICIENT_DATA");
  assert.equal(reportedOutcome({ ...run, result:"performed_same" }), "PERFORMED_SIMILARLY");
});

test("disputed, unknown and unconfirmed evidence never recommends a decision", () => {
  for (const patch of [{ evidenceDisputed:true }, { resultEvidence:"unknown" }, { queueStatus:"possible_finish" },
    { queueStatus:"action_conflict" }, { result:"winner", highestShareVariant:"B" }, { inconclusiveReason:"" }]) {
    assert.equal(reportedOutcome({ ...run, ...patch }), "");
  }
});

test("correction and detector choices preserve every saved reason and legacy choice", () => {
  for (const value of [...REVIEW_OUTCOMES.map(([id]) => id),"NO_CLEAR","SKIP"]) {
    const html = render({ variants:["A","B","C"], value, disabled:true });
    assert.equal(html.match(/aria-pressed="true"/g).length, 1, value);
    assert.equal(html.match(/disabled=""/g).length, REVIEW_OUTCOMES.length + 2);
  }
});
