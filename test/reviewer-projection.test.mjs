import assert from "node:assert/strict";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { reconcileReviewerProjections } from "../lib/reviewer-projection.js";

const db = new PGlite();
test.after(() => db.close());
test.before(async () => {
  await db.exec(`
    CREATE TABLE logical_tests (test_id text PRIMARY KEY, operational_decision text NOT NULL);
    CREATE TABLE test_runs (
      test_run_id text PRIMARY KEY, test_id text, status text NOT NULL,
      source_tab_mode text NOT NULL DEFAULT 'active',
      operational_decision text NOT NULL DEFAULT 'unchanged'
    );
    CREATE TABLE test_actions (
      action_id text PRIMARY KEY, test_run_id text REFERENCES test_runs, test_id text,
      action text NOT NULL, created_at timestamptz NOT NULL, undone_at timestamptz
    );
  `);
});
test.beforeEach(() => db.exec("TRUNCATE logical_tests, test_runs, test_actions"));

const query = async (text, args) => (await db.query(text, args)).rows;
function client(beforeLocks) {
  return {
    query,
    async transaction(build) {
      const statements = build({ query: (...args) => args });
      await beforeLocks?.();
      return db.transaction(async (tx) => {
        const results = [];
        for (const [text, args] of statements) results.push((await tx.query(text, args)).rows);
        return results;
      });
    }
  };
}

test("synthetic 344 actions / 331 tests: repair only the live mismatch, preserve history", async () => {
  await db.exec(`
    INSERT INTO logical_tests
      SELECT 't'||i, CASE WHEN i = 3 THEN 'B' ELSE 'A' END FROM generate_series(1,331) i;
    INSERT INTO test_runs(test_run_id, test_id, status)
      SELECT 'r'||i, 't'||i, CASE WHEN i = 1 THEN 'source_removed' ELSE 'running' END
      FROM generate_series(1,331) i;
    INSERT INTO test_actions
      SELECT 'old'||i, 'r'||i, 't'||i, 'A', '2026-01-01'::timestamptz, NULL::timestamptz
      FROM generate_series(1,331) i;
    INSERT INTO test_actions
      SELECT 'new'||i, 'r'||i, 't'||i, CASE WHEN i <= 3 THEN 'B' ELSE 'A' END,
        '2026-02-01'::timestamptz, NULL::timestamptz FROM generate_series(1,12) i;
    INSERT INTO test_actions VALUES ('extra','r4','t4','A','2026-03-01',NULL);
  `);
  const actions = await query("SELECT * FROM test_actions ORDER BY action_id");
  const runs = await query("SELECT * FROM test_runs ORDER BY test_run_id");
  const expected = await query("SELECT * FROM logical_tests ORDER BY test_id");
  expected.find(row => row.test_id === "t2").operational_decision = "B";
  assert.deepEqual(await reconcileReviewerProjections(client()), { repaired: 1, multiple: 11, conflicting: 2 });
  assert.deepEqual(await reconcileReviewerProjections(client()), { repaired: 0, multiple: 11, conflicting: 2 });
  assert.deepEqual(await query("SELECT * FROM logical_tests ORDER BY test_id"), expected);
  assert.deepEqual(await query("SELECT * FROM test_actions ORDER BY action_id"), actions);
  assert.deepEqual(await query("SELECT * FROM test_runs ORDER BY test_run_id"), runs);
});

test("tie-break across siblings, legacy identities, undone-only and missing representations", async () => {
  await db.exec(`
    INSERT INTO logical_tests VALUES ('mixed',''), ('legacy','A'), ('undone','A'), ('orphan','C');
    INSERT INTO test_runs(test_run_id, test_id, status) VALUES
      ('one','mixed','running'), ('two','mixed','sheet_marked_done'), ('old','mixed','source_removed'),
      ('legacy',NULL,'running'), ('other','undone','running');
    INSERT INTO test_actions VALUES
      ('z','old',NULL,'B','2026-01-01',NULL),
      ('a','one','mixed','A','2026-01-01',NULL),
      ('later','two','mixed','C','2026-02-01',NOW()),
      ('single','legacy',NULL,'C','2026-01-01',NULL),
      ('gone','other','undone','B','2026-01-01',NOW()),
      ('detached','one','orphan','A','2026-01-01',NULL);
  `);
  assert.deepEqual(await reconcileReviewerProjections(client()), { repaired: 2, multiple: 1, conflicting: 1 });
  assert.deepEqual(await query("SELECT * FROM logical_tests ORDER BY test_id"), [
    { test_id: "legacy", operational_decision: "C" },
    { test_id: "mixed", operational_decision: "B" },
    { test_id: "orphan", operational_decision: "C" },
    { test_id: "undone", operational_decision: "A" }
  ]);
});

test("archive and ignore tabs cannot establish eligibility even with a running status", async () => {
  await db.exec(`
    INSERT INTO logical_tests VALUES ('archive','A'), ('ignore','A');
    INSERT INTO test_runs(test_run_id, test_id, status, source_tab_mode)
      SELECT test_id, test_id, 'running', test_id FROM logical_tests;
    INSERT INTO test_actions VALUES
      ('1','archive','archive','A','2026-01-01',NULL),
      ('2','archive','archive','B','2026-02-01',NULL),
      ('3','ignore','ignore','C','2026-01-01',NULL);
  `);
  assert.deepEqual(await reconcileReviewerProjections(client()), { repaired: 0, multiple: 0, conflicting: 0 });
  await db.exec("INSERT INTO test_runs(test_run_id, test_id, status) VALUES ('live','archive','running')");
  assert.deepEqual(await reconcileReviewerProjections(client()), { repaired: 1, multiple: 1, conflicting: 1 });
  assert.deepEqual(await query("SELECT * FROM logical_tests ORDER BY test_id"), [
    { test_id: "archive", operational_decision: "B" },
    { test_id: "ignore", operational_decision: "A" }
  ]);
});

test("recheck after locking skips append, same-choice replacement, undo, archive and projection edits", async () => {
  await db.exec(`
    INSERT INTO logical_tests VALUES ('append','A'), ('replace','A'), ('undo','A'), ('archive','A'), ('edit','A');
    INSERT INTO test_runs(test_run_id, test_id, status) SELECT test_id, test_id, 'running' FROM logical_tests;
    INSERT INTO test_actions SELECT test_id, test_id, test_id, 'B', '2026-01-01'::timestamptz,
      NULL::timestamptz FROM logical_tests;
    INSERT INTO test_actions VALUES ('previous','undo','undo','C','2025-12-01',NULL);
  `);
  const sql = client(() => db.exec(`
    UPDATE test_actions SET undone_at = NOW() WHERE action_id IN ('replace','undo');
    INSERT INTO test_actions VALUES ('replacement','replace','replace','B','2026-02-01',NULL),
      ('new','append','append','C','2026-02-01',NULL);
    UPDATE logical_tests SET operational_decision = 'C' WHERE test_id IN ('append','edit');
    UPDATE test_runs SET status = 'source_removed' WHERE test_id = 'archive';
  `));
  assert.deepEqual(await reconcileReviewerProjections(sql), { repaired: 0, multiple: 1, conflicting: 1 });
  assert.deepEqual(await query("SELECT test_id FROM logical_tests WHERE operational_decision = 'C' ORDER BY test_id"),
    [{ test_id: "append" }, { test_id: "edit" }]);
  assert.deepEqual(await query("SELECT test_id FROM logical_tests WHERE operational_decision = 'A' ORDER BY test_id"),
    [{ test_id: "archive" }, { test_id: "replace" }, { test_id: "undo" }]);
});
