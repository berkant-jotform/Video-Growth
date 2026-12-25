import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

// Exercise the real repository and schema. Never load the network client.
const db = new PGlite();
let beforeLock;
function query(text, args = []) {
  const execute = async client => (await client.query(text, args)).rows;
  execute.then = (resolve, reject) => execute(db).then(resolve, reject);
  return execute;
}
function sql(parts, ...args) {
  return query(parts.reduce((s, part, i) => s + "$" + i + part), args);
}
sql.query = query;
sql.transaction = async build => {
  const statements = typeof build === "function" ? build(sql) : build;
  const hook = beforeLock;
  beforeLock = null;
  await hook?.();
  return db.transaction(async tx => {
    const results = [];
    for (const statement of statements) results.push(await statement(tx));
    return results;
  });
};
process.env.DATABASE_URL = "memory-only";
globalThis.historySql = sql;
const hooks = registerHooks({ resolve(spec, context, next) {
  if (spec === "@neondatabase/serverless") {
    return { shortCircuit: true, url: "data:text/javascript,export const neon=()=>globalThis.historySql" };
  }
  if (spec.startsWith("@/")) spec = new URL("../" + spec.slice(2), import.meta.url).href;
  return next(spec, context);
} });
const { listHistory, completeTestRun, undoTestAction, resolveReviewItem, undoReviewResolution } =
  await import("../lib/repository.js");
test.after(async () => {
  hooks.deregister();
  delete globalThis.historySql;
  await db.close();
});
test.before(async () => {
  assert.deepEqual(await listHistory(), []);
  await db.exec(`
    INSERT INTO logical_tests(test_id) SELECT 't'||n FROM generate_series(1,14) n;
    INSERT INTO test_runs(test_run_id,test_id,source_kind,spreadsheet_id,sheet_name,row_number,
      test_type,status,video_id,studio_url)
    SELECT side||n,'t'||n,'title','sheet',side,n,'title','running',
      CASE WHEN n=10 THEN 'bad/id' ELSE 'abc_DEF-123' END,'https://studio.youtube.com/channel/old'
    FROM generate_series(1,14) n CROSS JOIN unnest(ARRAY['left','right']) side;
    INSERT INTO test_actions(action_id,test_run_id,test_id,action,actor_name,created_at)
    SELECT 'z'||n,'right'||n,'t'||n,CASE WHEN n<=3 THEN 'B' ELSE 'A' END,'New','2025-01-01'::timestamptz
    FROM generate_series(1,10) n;
    INSERT INTO test_actions(action_id,test_run_id,action,actor_name,created_at)
    SELECT 'a'||n,'left'||n,'A','Old','2025-01-01'::timestamptz FROM generate_series(1,10) n;
    INSERT INTO test_actions(action_id,test_run_id,action,actor_name,created_at,undone_at,undone_by)
    VALUES ('undone','left1','C','First','2025-02-01','2025-02-02','First');
  `);
});

const byId = async () => new Map((await listHistory()).map(item => [item.action.actionId, item]));
const active = async id => query(`
  SELECT a.action FROM test_actions a JOIN test_runs tr USING(test_run_id)
  WHERE tr.test_id = $1 AND a.undone_at IS NULL ORDER BY a.created_at DESC, a.action_id DESC
`, [id]);

test("ten duplicate groups: one current per test before filtering, no historical rewrites", async () => {
  const snapshot = () => query("SELECT * FROM test_actions ORDER BY action_id");
  const before = await snapshot();
  const items = await byId();
  assert.equal(items.size, 21);
  for (let n = 1; n <= 10; n++) {
    const old = items.get("a" + n);
    const latest = items.get("z" + n);
    assert.equal(old.action.status, "superseded");
    assert.equal(old.canCorrect, false);
    assert.equal(latest.action.status, "current");
    assert.equal(latest.canCorrect, true);
    assert.equal(old.currentActionId, latest.action.actionId);
    assert.equal(old.operationalDecision, n <= 3 ? "B" : "A");
    assert.equal(latest.studioUrl, n === 10 ? "" : "https://studio.youtube.com/video/abc_DEF-123/edit");
  }
  assert.equal(items.get("undone").action.status, "undone");
  assert.equal(items.get("undone").action.undoneBy, "First");
  const filtered = await listHistory({ search: "Old" });
  assert.equal(filtered.length, 10);
  assert.ok(filtered.every(item => !item.canCorrect && item.action.status === "superseded"));
  assert.deepEqual(await snapshot(), before);
  assert.equal((await sql`SELECT studio_url FROM test_runs WHERE test_run_id = 'right1'`)[0].studio_url,
    "https://studio.youtube.com/channel/old");
});

test("explicit correction and Undo preserve older live siblings and real Undo records", async () => {
  const untouched = () => query("SELECT * FROM test_actions WHERE action_id IN ('a1','undone') ORDER BY action_id");
  const before = await untouched();
  const input = { testRunId: "left1", action: "C", replacePrevious: true, actorName: "Ann" };
  await assert.rejects(completeTestRun({ ...input, expectedActionId: "a1" }), { status: 409 });
  const edit = await completeTestRun({ ...input, expectedActionId: "z1" });
  let items = await byId();
  assert.equal(items.get("z1").action.status, "superseded");
  assert.equal(items.get(edit.actionId).action.status, "current");
  assert.equal(items.get("undone").action.status, "undone");
  assert.deepEqual(await active("t1"), [{ action: "C" }, { action: "A" }]);
  await undoTestAction({ ...edit, actorName: "Ann" });
  items = await byId();
  assert.equal(items.get(edit.actionId).action.status, "undone");
  assert.equal(items.get("z1").action.status, "current");
  assert.equal(items.get("a1").action.status, "superseded");
  assert.deepEqual(await active("t1"), [{ action: "B" }, { action: "A" }]);
  assert.deepEqual(await untouched(), before);
  await assert.rejects(undoTestAction({ ...edit, actorName: "Ann" }), { status: 409 });
});

test("new sibling writes, retries, corrections and undo never stack", async () => {
  const first = await completeTestRun({ testRunId: "left11", action: "A" });
  assert.ok((await completeTestRun({ testRunId: "right11", action: "A" })).duplicate);
  await assert.rejects(completeTestRun({ testRunId: "right11", action: "B" }), { status: 409 });
  const second = await completeTestRun({ testRunId: "right11", action: "B",
    replacePrevious: true, expectedActionId: first.actionId });
  const third = await completeTestRun({ testRunId: "left11", action: "A",
    replacePrevious: true, expectedActionId: second.actionId });
  assert.deepEqual(await active("t11"), [{ action: "A" }]);
  await undoTestAction(third);
  assert.deepEqual(await active("t11"), [{ action: "B" }]);
  const items = await byId();
  assert.deepEqual([first, second, third].map(receipt => items.get(receipt.actionId).action.status),
    ["superseded", "current", "undone"]);
});

test("archive races and merged-in decisions invalidate stale operations", async () => {
  beforeLock = () => db.exec("UPDATE test_runs SET source_tab_mode='archive' WHERE test_run_id='right2'");
  await assert.rejects(completeTestRun({ testRunId: "right2", action: "C",
    replacePrevious: true, expectedActionId: "z2" }), { status: 409 });
  assert.equal((await byId()).get("z2").canCorrect, false);
  const saved = await completeTestRun({ testRunId: "left12", action: "B" });
  await db.exec(`INSERT INTO test_actions(action_id,test_run_id,action,actor_name,created_at)
    VALUES ('merged','right12','A','Ann','2025-01-01')`);
  await assert.rejects(undoTestAction(saved), { status: 409 });
  assert.deepEqual(await active("t12"), [{ action: "B" }, { action: "A" }]);
});

test("a pending ownership repair cannot stack a new decision on either side", async () => {
  await db.exec(`INSERT INTO test_actions(action_id,test_run_id,test_id,action,actor_name)
    VALUES ('moving','left13','t14','C','Ann')`);
  const item = (await byId()).get("moving");
  assert.equal(item.testId, "t14");
  assert.equal(item.canCorrect, false);
  await assert.rejects(completeTestRun({ testRunId: "right13", action: "B" }), { status: 409 });
  await assert.rejects(completeTestRun({ testRunId: "right14", action: "B", replacePrevious: true,
    expectedActionId: "moving" }), { status: 409 });
  assert.deepEqual(await active("t13"), [{ action: "C" }]);
});

test("Studio same-slot corrections retain all versions including the explicit Undo", async () => {
  await db.exec(`INSERT INTO finish_events(event_id,event_hash,source,video_id,raw_text,payload)
    VALUES ('bell','bell','studio_bell','abc_DEF-123','A/B Test completed','{"evidenceVideoId":""}');
    INSERT INTO review_resolutions(resolution_id,target_type,target_id,action,undone_at,metadata)
    VALUES ('unrelated','finish_event','bell','B',NOW(),'{"legacy":true}')`);
  const untouched = () => query("SELECT * FROM review_resolutions WHERE resolution_id='unrelated'");
  const before = await untouched();
  const input = { targetType: "finish_event", targetId: "bell", action: "NO_CLEAR" };
  const first = await resolveReviewItem({ ...input, note: "Review reason: Not enough data" });
  const second = await resolveReviewItem({ ...input, note: "Review reason: Performed similarly",
    replacePrevious: true, expectedActionId: first.resolutionId });
  assert.equal((await byId()).get(first.resolutionId).action.status, "superseded");
  await undoReviewResolution(second);
  const items = await byId();
  assert.equal(items.get(first.resolutionId).action.status, "current");
  assert.equal(items.get(first.resolutionId).studioUrl, "");
  assert.equal(items.get(second.resolutionId).action.status, "undone");
  assert.equal(items.get(second.resolutionId).canCorrect, false);
  assert.deepEqual(await untouched(), before);
});

test("history compares each choice with the title of the latest scan and stops after a retest", async () => {
  await db.exec(`
    INSERT INTO scan_runs(scan_id,started_at,status) VALUES ('live-scan','2026-12-10','ok');
    INSERT INTO logical_tests(test_id) VALUES ('live-old'),('live-new'),('live-same');
    INSERT INTO test_runs(test_run_id,test_id,source_kind,spreadsheet_id,sheet_name,row_number,test_type,status,
      video_id,start_date,options,current_youtube_title,last_seen_scan_id)
    SELECT id,id,'title','sheet','Live',row_number() OVER (),'title','running',video,started::date,
      '{"A":"One","B":"Two"}','One','live-scan'
    FROM (VALUES ('live-old','liveVideo01','2026-10-01'),('live-new','liveVideo01','2026-11-01'),
      ('live-same','liveVideo02','2026-11-01')) v(id,video,started);
    INSERT INTO test_actions(action_id,test_run_id,test_id,action,actor_name,created_at) VALUES
      ('act-old','live-old','live-old','B','Ann','2026-10-20'),('act-new','live-new','live-new','B','Ann','2026-12-01'),
      ('act-same','live-same','live-same','A','Ann','2026-12-01');
  `);
  const live = async id => (await byId()).get(id).live;
  assert.equal(await live("act-old"), null);
  assert.deepEqual(await live("act-new"), { state: "not_live", shows: "A" });
  assert.deepEqual(await live("act-same"), { state: "live" });
  const { listNotLive } = await import("../lib/not-live.js");
  assert.deepEqual(await listNotLive(), ["act-new"]);
  await db.exec("UPDATE test_runs SET current_youtube_title='two' WHERE test_run_id='live-new'");
  assert.deepEqual(await listNotLive(), []);
  await db.exec("UPDATE test_runs SET current_youtube_title='One' WHERE test_run_id='live-new'; UPDATE test_actions SET undone_at=now() WHERE action_id='act-new'");
  assert.deepEqual(await listNotLive(), []);
});
