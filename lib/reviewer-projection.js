// Match the reviewer's logical identity even for actions predating test_id.
// An archived source can still carry the decision for a live sibling.
const projections = `
  SELECT lt.test_id, lt.operational_decision,
    array_agg(a.action_id ORDER BY a.created_at DESC, a.action_id DESC) AS action_ids,
    (array_agg(a.action ORDER BY a.created_at DESC, a.action_id DESC))[1] AS latest,
    COUNT(DISTINCT a.action) > 1 AS conflicting
  FROM test_actions a
  JOIN test_runs source ON source.test_run_id = a.test_run_id
  JOIN logical_tests lt ON lt.test_id = COALESCE(a.test_id, source.test_id, a.test_run_id)
  WHERE a.undone_at IS NULL AND EXISTS (
    SELECT 1 FROM test_runs live
    WHERE COALESCE(live.test_id, live.test_run_id) = lt.test_id
      AND live.status <> 'source_removed' AND live.source_tab_mode = 'active'
  )
  GROUP BY lt.test_id, lt.operational_decision
`;

const counts = `
  COUNT(*) FILTER (WHERE cardinality(action_ids) > 1)::int AS multiple,
  COUNT(*) FILTER (WHERE conflicting)::int AS conflicting
`;

export async function reconcileReviewerProjections(sql) {
  const [{ multiple, conflicting, candidates }] = await sql.query(`
    SELECT ${counts}, jsonb_object_agg(p.test_id, to_jsonb(p))
      FILTER (WHERE operational_decision IS DISTINCT FROM latest) AS candidates
    FROM (${projections}) p
  `);
  if (!candidates) return { repaired: 0, multiple, conflicting };

  // Neon batches are planned up front. Lock in writeAction order, then use a
  // fresh statement snapshot and skip any changed decision or active action set.
  const args = [JSON.stringify(candidates)];
  const ids = "SELECT jsonb_object_keys($1::jsonb)";
  const [, , , [summary]] = await sql.transaction((txn) => [
    txn.query(`
      SELECT test_id FROM logical_tests WHERE test_id IN (${ids})
      ORDER BY test_id FOR UPDATE
    `, args),
    txn.query(`
      SELECT test_run_id FROM test_runs WHERE COALESCE(test_id, test_run_id) IN (${ids})
      ORDER BY test_run_id FOR UPDATE
    `, args),
    txn.query(`
      SELECT a.action_id FROM test_actions a
      JOIN test_runs source ON source.test_run_id = a.test_run_id
      WHERE COALESCE(a.test_id, source.test_id, a.test_run_id) IN (${ids})
      ORDER BY a.action_id FOR UPDATE OF a
    `, args),
    txn.query(`
      WITH current_choices AS (${projections}), repaired AS (
        UPDATE logical_tests lt SET operational_decision = p.latest
        FROM current_choices p
        WHERE lt.test_id = p.test_id
          AND lt.operational_decision IS DISTINCT FROM p.latest
          AND ($1::jsonb -> p.test_id) = to_jsonb(p)
        RETURNING lt.test_id
      )
      SELECT (SELECT COUNT(*)::int FROM repaired) AS repaired, ${counts}
      FROM current_choices
    `, args)
  ]);
  return summary;
}
