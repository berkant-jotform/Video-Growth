import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { countNewToday, istanbulDay, manualCheckView } from "../lib/detector-dates.mjs";
import * as manualChecks from "../lib/manual-checks.mjs";
import { matchesDetectorScope } from "../lib/finish-check-workflow.mjs";
import { buildReviewQueue, reviewHref, scopedTests } from "../lib/review-session.mjs";

const require = createRequire(import.meta.url);
const { core, presetReact } = require("next/dist/compiled/babel/bundle");
const detector = await readFile(new URL("../components/DetectorPage.jsx", import.meta.url), "utf8");
const pulse = await readFile(new URL("../components/StudioPulse.jsx", import.meta.url), "utf8");
const { matchesQueueView, queueSection } = vm.runInNewContext(
  detector.slice(detector.indexOf("function statusKey("), detector.indexOf("function suggestRunsForEvent(")) +
    "\n({ matchesQueueView, queueSection })", { manualCheckView, matchesDetectorScope }
);

// Render real metric buttons in memory, without mounting the dashboard's I/O effects.
const metrics = pulse.slice(pulse.indexOf("function Count("), pulse.indexOf("function time("));
const ReviewMetrics = vm.runInNewContext(core().transformSync(metrics.replace("export function", "function"), {
  configFile: false, babelrc: false, presets: [presetReact()]
}).code + "\nReviewMetrics", {
  ...require("lucide-react"), ...manualChecks, React, useRef: React.useRef, useEffect: React.useEffect, reviewHref
});

const today = "2026-12-15";
const recent = "past_due_check";
const historical = "historical_manual";
const manual = Object.freeze({ queueStatus: recent, startDate: "2026-09-16", channel: "Apps", testType: "title" });
const view = (runs, filter, day = today) => runs.filter(run => matchesQueueView(run, filter, day));

test("server and dashboard share the same calendar, threshold and manual classification", async () => {
  const dashboard = await import("../lib/detector-dates.mjs");
  assert.equal(manualChecks.HISTORICAL_MANUAL_DAYS, 90);
  assert.equal(dashboard.HISTORICAL_MANUAL_DAYS, manualChecks.HISTORICAL_MANUAL_DAYS);
  assert.equal(istanbulDay, manualChecks.istanbulDay);
  assert.equal(manualCheckView, manualChecks.manualCheckView);
});

test("manual age uses the Istanbul start day, including day 90 and leap days", () => {
  const before = istanbulDay("2026-12-14T20:59:59.999Z");
  const after = istanbulDay("2026-12-14T21:00:00Z");
  const run = { ...manual, finishDate: today, finishEventOccurredAt: today, updatedAt: today };
  assert.equal(manualCheckView(run, before), recent);
  assert.equal(manualCheckView(run, after), historical);
  assert.equal(manualCheckView({ ...manual, startDate: "2026-09-16T20:59:59Z" }, today), historical);
  assert.equal(manualCheckView({ ...manual, startDate: "2026-09-16T21:00:00Z" }, today), recent);
  assert.equal(manualCheckView({ ...manual, startDate: "2026-09-16T23:59:00" }, today), historical);
  assert.equal(manualCheckView({ ...manual, startDate: "2026-09-17T01:00:00+05:00" }, today), historical);
  assert.equal(manualCheckView({ ...manual, startDate: "2023-12-01" }, "2024-02-29"), historical);
  for (const startDate of [null, undefined, "", "bad", "2026-02-30", "2026-13-01", "2027-01-01", 0]) {
    const row = { ...manual, startDate, createdAt: "2020-01-01" };
    assert.equal(manualCheckView(row, today), recent, String(startDate));
    assert.equal(view([row], "all").length, 1);
  }
});

test("264 synthetic manual rows partition without changing status, evidence or review eligibility", () => {
  const rows = Array.from({ length: 264 }, (_, index) => Object.freeze({
    ...manual, testRunId: String(index), startDate: index < 192 ? manual.startDate : "2026-09-17"
  }));
  const active = scopedTests(rows);
  assert.deepEqual(view(active, historical), rows.slice(0, 192));
  assert.deepEqual(view(active, recent), rows.slice(192));
  assert.deepEqual(view(active, "all"), rows);
  for (const filter of ["monitoring", "actionable", "studio_inbox", "observed"]) {
    assert.deepEqual(view(active, filter), []);
  }
  assert.equal(countNewToday(active, today), 0);
  assert.deepEqual(buildReviewQueue(active), []);
  for (const run of active) {
    assert.equal(queueSection(run, today), Number(run.testRunId) < 192 ? historical : recent);
    assert.equal(run.queueStatus, recent);
  }
  const html = renderToStaticMarkup(React.createElement(ReviewMetrics, {
    runs: active, matchesView: matchesQueueView, today, selected: historical, channel: "all", testType: "all"
  }));
  assert.match(html, /aria-label="Manual checks: 72"/);
  assert.match(html, /aria-pressed="true"[^>]*aria-label="Manual 90d\+: 192"/);
  assert.match(html, /aria-label="Monitoring: 0"/);
  assert.match(html, /Review session \(0\)/);
});

test("scope and logical deduplication precede manual age; old non-manual rows keep their views", () => {
  const rows = [recent, "watching", "uncovered", "confirmed_finished", "action_conflict", "applied_change_observed"]
    .map(queueStatus => ({ ...manual, queueStatus, testRunId: queueStatus, testId: queueStatus }));
  const scoped = scopedTests([...rows,
    { ...rows[0], testRunId: "copy" },
    { ...rows[0], testId: "elsewhere", testRunId: "elsewhere", channel: "Sign" },
    { ...rows[0], testId: "other-type", testRunId: "other-type", testType: "thumbnail" },
    { ...rows[0], testId: "confirmed_finished", testRunId: "shadow" }
  ], { channel: "Apps", testType: "title" });
  assert.equal(scoped.length, 6);
  assert.equal(view(scoped, historical).length, 1);
  assert.deepEqual(view(scoped, "monitoring"), rows.slice(1, 3));
  assert.deepEqual(view(scoped, "actionable"), rows.slice(3, 5));
  assert.deepEqual(view(scoped, "observed"), [rows[5]]);
  assert.deepEqual(view(scoped, "all"), scoped);
});

test("visible midnight and tab resume reclassify the same loaded rows without refreshing", () => {
  let now = Date.parse("2026-12-14T20:59:59.750Z");
  let clock, tick, cleanup;
  const listeners = new Map();
  const target = {
    addEventListener: (name, callback) => listeners.set(name, callback),
    removeEventListener: name => listeners.delete(name)
  };
  vm.runInNewContext(detector.slice(detector.indexOf("const [clock,"), detector.indexOf("const [preferencesLoaded,")), {
    Date: { now: () => now }, window: target, document: target,
    useState: init => {
      clock = init();
      return [clock, value => { clock = value; }];
    },
    useEffect: effect => { cleanup = effect(); },
    setTimeout: (fn, delay) => { tick = { fn, delay }; }, clearTimeout() {}
  });
  const current = filter => view([manual], filter, istanbulDay(clock)).length;
  assert.equal(current(recent), 1);
  assert.equal(tick.delay, 250);
  now += tick.delay;
  tick.fn();
  assert.equal(current(recent), 0);
  assert.equal(current(historical), 1);
  target.hidden = true;
  now += 86400000;
  tick.fn();
  assert.equal(istanbulDay(clock), today);
  target.hidden = false;
  listeners.get("visibilitychange")();
  assert.equal(istanbulDay(clock), "2026-12-16");
  now += 86400000;
  listeners.get("pageshow")();
  assert.equal(istanbulDay(clock), "2026-12-17");
  cleanup();
  assert.equal(listeners.size, 0);
});
