import assert from "node:assert/strict";
import test from "node:test";
import {
  deriveQueueStatus,
  explicitOutcomeAction,
  isActionableQueueStatus,
  isActionConflict,
  resolveBaseQueueStatus
} from "../lib/queue-status.mjs";

test("default action queue excludes metadata observations and passive monitoring", () => {
  assert.equal(isActionableQueueStatus("confirmed_finished"), true);
  assert.equal(isActionableQueueStatus("past_due_check"), false);
  assert.equal(isActionableQueueStatus("action_conflict"), true);
  assert.equal(isActionableQueueStatus("applied_change_observed"), false);
  assert.equal(isActionableQueueStatus("watching"), false);
  assert.equal(isActionableQueueStatus("uncovered"), false);
});

test("terminal sheet state takes precedence over an older Studio event", () => {
  assert.equal(
    resolveBaseQueueStatus({
      rowStatus: "sheet_marked_done",
      finishEventStatus: "confirmed_finished"
    }),
    "sheet_marked_done"
  );
  assert.equal(
    resolveBaseQueueStatus({
      rowStatus: "result_logged",
      finishEventStatus: "confirmed_finished"
    }),
    "result_logged"
  );
});

test("Studio event still promotes an unfinished row", () => {
  assert.equal(
    resolveBaseQueueStatus({
      rowStatus: "running",
      finishEventStatus: "confirmed_finished"
    }),
    "confirmed_finished"
  );
});

test("sheet result entered after tool action does not reopen active queue", () => {
  assert.equal(
    deriveQueueStatus({
      drifted: true,
      hasAction: true,
      baseQueueStatus: "result_logged",
      startDate: "2020-01-01"
    }),
    "result_logged"
  );
});

test("source drift after a tool action stays closed unless a real result conflicts", () => {
  assert.equal(
    deriveQueueStatus({
      drifted: true,
      hasAction: true,
      baseQueueStatus: "running",
      startDate: "2020-01-01"
    }),
    "done"
  );
});

test("blank sheet after tool action stays closed", () => {
  assert.equal(
    deriveQueueStatus({
      drifted: true,
      hasAction: true,
      baseQueueStatus: "running",
      latestAction: "B",
      result: "unknown",
      resultEvidence: "unknown",
      startDate: "2020-01-01"
    }),
    "done"
  );
});

test("blank sheet after tool action does not create an action conflict", () => {
  assert.equal(
    isActionConflict({
      latestAction: "B",
      result: "unknown",
      resultEvidence: "unknown"
    }),
    false
  );
});

test("matching sheet result after tool action stays closed", () => {
  assert.equal(
    deriveQueueStatus({
      drifted: true,
      hasAction: true,
      baseQueueStatus: "result_logged",
      latestAction: "B",
      result: "winner",
      resultEvidence: "sheet_explicit",
      explicitWinnerVariant: "B",
      startDate: "2020-01-01"
    }),
    "result_logged"
  );
});

test("conflicting sheet result after tool action becomes action conflict", () => {
  assert.equal(
    deriveQueueStatus({
      drifted: true,
      hasAction: true,
      baseQueueStatus: "result_logged",
      latestAction: "B",
      result: "winner",
      resultEvidence: "sheet_explicit",
      explicitWinnerVariant: "A",
      startDate: "2020-01-01"
    }),
    "action_conflict"
  );
});

test("conflicting sheet-marked-done result after tool action becomes action conflict", () => {
  assert.equal(
    deriveQueueStatus({
      drifted: true,
      hasAction: true,
      baseQueueStatus: "sheet_marked_done",
      latestAction: "B",
      result: "winner",
      resultEvidence: "sheet_explicit",
      explicitWinnerVariant: "A",
      startDate: "2020-01-01"
    }),
    "action_conflict"
  );
});

test("inconclusive result does not conflict with a reviewer operational choice", () => {
  assert.equal(
    explicitOutcomeAction({
      result: "inconclusive",
      resultEvidence: "sheet_explicit",
      explicitWinnerVariant: ""
    }),
    ""
  );
});
