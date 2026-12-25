import assert from "node:assert/strict";
import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { normalizeReviewDecision, sameReviewDecision } from "../lib/review-outcomes.mjs";
import { deriveQueueStatus } from "../lib/queue-status.mjs";
import { parseStudioNotification } from "../lib/finish-events.mjs";
import { buildReviewQueue, reviewResultLabel } from "../lib/review-session.mjs";
import { filterHistoryItems } from "../lib/history-filters.mjs";
import { liveCheck } from "../lib/option-titles.mjs";

// Exercise the production decision functions without loading the app's Neon client.
const source = await readFile(new URL("../lib/repository.js", import.meta.url), "utf8");

test("Unknown stays filterable and disputed results take precedence over a winner label", () => {
  const items = ["title", "thumbnail", "unknown"].map((testType) => ({
    testType, testRunId: testType, queueStatus: "confirmed_finished", channel: "Example"
  }));
  for (const filter of [buildReviewQueue, filterHistoryItems]) {
    assert.deepEqual(filter(items, { testType: "unknown" }), [items[2]]);
  }
  assert.equal(reviewResultLabel({ evidenceDisputed: true, result: "winner", explicitWinnerVariant: "A" }), "Conflicting results");
});

function repository(sql) {
  const body = source.slice(source.indexOf("export async function listHistory("),
    source.indexOf("export async function listConnectorActiveRuns(")).replaceAll("export ", "");
  const bindings = {
    crypto, sameReviewDecision, deriveQueueStatus, parseStudioNotification, filterHistoryItems, liveCheck,
    ensureSchema: async () => {}, getSql: () => sql, toJson: JSON.stringify,
    fromJson: (item, fallback) => item ?? fallback,
    runRow: (row) => ({ testRunId: row.test_run_id, videoTitle: row.video_title,
      evidenceDisputed: row.data_quality_flag === "conflicting_finish_evidence" })
  };
  return Function(...Object.keys(bindings), body + `
    return { completeTestRun, undoTestAction, resolveReviewItem, undoReviewResolution,
      matchFinishEventToTestRun, listHistory, planDecision, verifyUndo, resolutionVersions,
      resolutionSlots, decisionConflict };
  `)(...Object.values(bindings));
}

test("stale changes, duplicate undo and stale replays fail closed", () => {
  const repo = repository();
  const input = { actorName: "Ann", action: "A", operationId: "one" };
  const plan = repo.planDecision({ decisions: [] }, input);
  const row = { action_id: plan.id, action: "A", actor_name: "Ann", metadata: plan.metadata };
  const state = { decisions: [row], result: "winner", explicit_winner_variant: "B", result_evidence: "sheet_explicit" };
  assert.equal(repo.decisionConflict(state, "A"), true);
  assert.equal(repo.decisionConflict(state, "B"), false);
  for (const request of [input, { action: "A", actorName: "Bob" }]) {
    const duplicate = repo.planDecision(state, request);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.undoToken, undefined);
  }
  for (const request of [
    { action: "B" }, { action: "A", replacePrevious: true, expectedActionId: "old" },
    { action: "B", replacePrevious: true }, { ...input, action: "B" }
  ]) assert.throws(() => repo.planDecision(state, request), { status: 409 });
  assert.throws(() => repo.verifyUndo(state, plan.id, "Bob", plan.undoToken, "action_id"), { status: 409 });
  assert.throws(() => repo.verifyUndo(state, plan.id, "Ann", "wrong", "action_id"), { status: 409 });
  row.undone_at = "2026-01-01";
  assert.throws(() => repo.planDecision(state, input), { status: 409 });
  assert.throws(() => repo.planDecision({ decisions: [], possible_retest: true }, input), { status: 400 });
});

// The adapter deliberately has no database URL or fallback to an external server.
test("decision SQL: compare-and-swap, correction, undo, Studio history and matching", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const tag = (parts, ...params) => [parts.reduce((s, p, i) => s + (i ? "$" + i : "") + p, ""), params];
  const query = async (text, args) => (await db.query(text, args)).rows;
  const sql = (...args) => {
    const statement = tag(...args);
    statement.then = (resolve, reject) => query(...statement).then(resolve, reject);
    return statement;
  };
  sql.query = query;
  let beforeLock;
  sql.transaction = async (build) => {
    const statements = Array.isArray(build) ? build : build(Object.assign(tag, { query: (...args) => args }));
    const hook = beforeLock;
    beforeLock = null;
    if (hook) await hook();
    return db.transaction(async (tx) => {
      const results = [];
      for (const [text, args] of statements) results.push((await tx.query(text, args)).rows);
      return results;
    });
  };
  const schema = await readFile(new URL("../lib/db.js", import.meta.url), "utf8");
  const init = schema.slice(schema.indexOf("async function initializeSchema()"), schema.indexOf("export function toJson"));
  await Function("getSql", "let schemaReady; " + init.replaceAll('import("./','import("../lib/') + "return initializeSchema();")(() => sql);
  await db.exec(`
    INSERT INTO logical_tests(test_id, data_quality_flag) VALUES ('test','conflicting_finish_evidence'), ('target','');
    INSERT INTO test_runs(test_run_id,test_id,source_kind,spreadsheet_id,sheet_name,row_number,test_type,status,video_id)
    VALUES ('one','test','title','','',1,'title','running','vid'), ('two','test','title','','',2,'title','running','vid'),
           ('three','target','title','','',3,'unknown','running','other');
    INSERT INTO finish_events(event_id,event_hash,source,video_id,raw_text,result,result_evidence)
    VALUES ('bell','h','studio_bell','vid','A/B Test completed','winner','studio_explicit'),
           ('manual','m','studio_bell','other','A/B Test completed','performed_same','studio_explicit');
  `);
  const repo = repository(sql);
  const initial = { testRunId: "one", actorName: "Ann", action: "A", operationId: "first" };
  let first;
  // Force both reads to observe the same version, then commit the sibling first.
  beforeLock = async () => { first = await repo.completeTestRun(initial); };
  await assert.rejects(repo.completeTestRun({ testRunId: "two", action: "B" }), { status: 409 });
  assert.equal((await repo.completeTestRun(initial)).undoToken, undefined);
  const change = { testRunId: "two", actorName: "Bob", action: "B", operationId: "second",
    expectedActionId: first.actionId, replacePrevious: true };
  const second = await repo.completeTestRun(change);
  assert.equal(second.corrected, true);
  assert.equal((await repo.completeTestRun(change)).duplicate, true);
  await assert.rejects(repo.completeTestRun({ ...change, operationId: "stale", action: "C" }), { status: 409 });
  await assert.rejects(repo.undoTestAction({ ...first, actorName: "Ann" }), { status: 409 });
  await assert.rejects(repo.undoTestAction({ ...second, actorName: "Ann" }), { status: 409 });
  await repo.undoTestAction({ ...second, actorName: "Bob" });
  await assert.rejects(repo.undoTestAction({ ...second, actorName: "Bob" }), { status: 409 });
  assert.deepEqual(await sql`SELECT action FROM test_actions WHERE undone_at IS NULL`, [{ action: "A" }]);
  const projection = await sql`SELECT operational_decision FROM test_runs WHERE test_id = 'test'
    UNION ALL SELECT operational_decision FROM logical_tests WHERE test_id = 'test'`;
  assert.deepEqual(projection.map((row) => row.operational_decision), ["A", "A", "A"]);
  await db.exec("ALTER TABLE test_runs ADD CONSTRAINT simulate_failure CHECK (operational_decision <> 'C')");
  await assert.rejects(repo.completeTestRun({ ...change, action: "C", operationId: "rollback" }),
    { code: "23514" });
  assert.deepEqual(await sql`SELECT action FROM test_actions WHERE undone_at IS NULL`, [{ action: "A" }]);
  assert.deepEqual(await sql`SELECT operational_decision FROM logical_tests WHERE test_id = 'test'`,
    [{ operational_decision: "A" }]);
  await assert.rejects(repo.resolveReviewItem({ targetType: "test_run", targetId: "two", action: "ignore" }),
    { status: 409 });
  const signal = { targetType: "finish_event", targetId: "bell", action: "NO_CLEAR", actorName: "Ann",
    note: "Review reason: Not enough data", operationId: "bell1" };
  const a = await repo.resolveReviewItem(signal);
  assert.equal((await repo.resolveReviewItem(signal)).duplicate, true);
  const b = await repo.resolveReviewItem({ ...signal, actorName: "Bob", operationId: "bell2",
    replacePrevious: true, expectedActionId: a.resolutionId, note: "Review reason: Performed similarly" });
  await repo.undoReviewResolution({ ...b, actorName: "Bob" });
  const history = await repo.listHistory();
  assert.equal(history.length, 4);
  assert.equal(history.filter((item) => item.canCorrect).length, 2);
  assert.equal(history.find((item) => item.action.actionId === a.resolutionId).action.note, signal.note);
  assert.equal(history.find((item) => item.unregistered).testType, "unknown");
  assert.equal(history.find((item) => !item.unregistered).evidenceDisputed, true);
  await assert.rejects(repo.matchFinishEventToTestRun({ eventId: "manual", testRunId: "one" }), { status: 409 });
  const match = { eventId: "manual", testRunId: "three", actorName: "Ann" };
  await repo.matchFinishEventToTestRun(match);
  assert.equal((await repo.matchFinishEventToTestRun(match)).duplicate, true);
  assert.deepEqual(await sql`SELECT test_id, test_run_id FROM finish_events WHERE event_id = 'manual'`,
    [{ test_id: "target", test_run_id: "three" }]);
  assert.deepEqual(await sql`SELECT result FROM logical_tests WHERE test_id = 'target'`, [{ result: "performed_same" }]);
  await db.exec(`
    INSERT INTO finish_events(event_id,event_hash,source,video_id,raw_text,result,result_evidence)
    VALUES ('dispute','d','studio_bell','other','A/B Test completed','winner','studio_explicit'),
           ('type','t','studio_bell','vid','Thumbnail test completed','winner','studio_explicit');
  `);
  await assert.rejects(repo.matchFinishEventToTestRun({ eventId: "type", testRunId: "one" }), { status: 409 });
  await repo.matchFinishEventToTestRun({ ...match, eventId: "dispute" });
  assert.deepEqual(await sql`SELECT result, data_quality_flag FROM logical_tests WHERE test_id = 'target'`,
    [{ result: "unknown", data_quality_flag: "conflicting_finish_evidence" }]);
  const ignored = await repo.resolveReviewItem({ targetType: "test_run", targetId: "three", action: "ignore" });
  await assert.rejects(repo.completeTestRun({ testRunId: "three", action: "A" }), { status: 409 });
  await repo.undoReviewResolution(ignored);
  const saved = await repo.completeTestRun({ testRunId: "three", action: "A" });
  assert.equal(saved.conflict, true);
  beforeLock = () => repo.completeTestRun({ testRunId: "three", action: "B",
    expectedActionId: saved.actionId, replacePrevious: true });
  await assert.rejects(repo.undoTestAction(saved), { status: 409 });
  assert.deepEqual(await sql`SELECT operational_decision FROM logical_tests WHERE test_id = 'target'`,
    [{ operational_decision: "B" }]);
  await db.exec(`INSERT INTO finish_events(event_id,event_hash,source,raw_text)
    VALUES ('ambiguous','standalone','studio_bell','A/B Test completed')`);
  await exerciseStudioRoutes(repo);
});

async function exerciseStudioRoutes(repo) {
  const bindings = {
    ...repo, normalizeReviewDecision, requireSession: async () => ({ actorName: "Ann" }),
    json: (value) => Response.json(value),
    badRequest: (message) => Object.assign(new Error(message), { status: 400 }),
    errorJson: (error) => Response.json({ error: error.message }, { status: error.status || 500 })
  };
  async function route(name) {
    const code = await readFile(new URL(`../app/api/actions/${name}/route.js`, import.meta.url), "utf8");
    const post = Function(...Object.keys(bindings),
      code.replace(/^import .*$/gm, "").replaceAll("export ", "") + "\nreturn POST;")(...Object.values(bindings));
    return (body) => post(new Request("http://localhost", { method: "POST", body: JSON.stringify(body) }));
  }
  const complete = await route("complete");
  const undo = await route("undo");
  for (const action of ["B", "INSUFFICIENT_DATA", "C"]) {
    const body = { testRunId: "finish_event:ambiguous", action, expectedActionId: "",
      operationId: crypto.randomUUID(), retestConfirmed: false, replacePrevious: false };
    const result = await complete(body);
    assert.equal(result.status, 200);
    const receipt = await result.json();
    assert.equal(receipt.test.testRunId, body.testRunId);
    assert.equal(receipt.test.finishEventId, "ambiguous");
    assert.equal(receipt.actionId, "");
    assert.ok(receipt.resolutionId && receipt.undoToken);
    assert.equal(receipt.currentActionId, receipt.resolutionId);
    const duplicate = await (await complete(body)).json();
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.undoToken, undefined);
    assert.equal(duplicate.resolutionId, "");
    const request = { actionId: "", resolutionId: receipt.resolutionId, undoToken: receipt.undoToken };
    const restored = await (await undo(request)).json();
    assert.equal(restored.testRunId, body.testRunId);
    assert.equal(restored.resolutionId, receipt.resolutionId);
    assert.equal((await undo(request)).status, 409);
    assert.equal((await complete(body)).status, 409);
  }
}
