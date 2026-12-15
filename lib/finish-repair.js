import { createHash } from "node:crypto";
import { extractVideoId } from "./domain.mjs";
import { eventOccurrenceWindow, isPromotableStudioFinishEvent } from "./finish-events.mjs";
import { explicitFinishEventTestType } from "./result-semantics.mjs";

export const REPAIR_RULE = "direct-studio-attempt-v1";

export async function repairSchema(sql) {
  await sql`CREATE TABLE IF NOT EXISTS finish_repair_batches (
    repair_id TEXT PRIMARY KEY, plan_hash TEXT NOT NULL, backup_hash TEXT NOT NULL,
    rule_version TEXT NOT NULL, approved JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS finish_link_repairs (
    event_id TEXT PRIMARY KEY, repair_id TEXT NOT NULL REFERENCES finish_repair_batches,
    repair_kind TEXT NOT NULL CHECK (repair_kind IN ('detach','redirect')),
    original_test_id TEXT NOT NULL, original_test_run_id TEXT NOT NULL, event_version TEXT NOT NULL,
    target_test_id TEXT NOT NULL, target_test_run_id TEXT NOT NULL,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((repair_kind='detach' AND target_test_id='' AND target_test_run_id='') OR
           (repair_kind='redirect' AND target_test_id<>'' AND target_test_run_id<>'' AND target_test_id<>original_test_id))
  )`;
  await sql`CREATE TABLE IF NOT EXISTS finish_repair_audit (
    repair_id TEXT NOT NULL REFERENCES finish_repair_batches, event_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK(operation IN ('apply','rollback')),
    overlay JSONB NOT NULL, details JSONB NOT NULL,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY(repair_id,event_id,operation)
  )`;
  await sql`CREATE INDEX IF NOT EXISTS finish_repair_audit_event ON finish_repair_audit(event_id)`;
  await sql`CREATE OR REPLACE FUNCTION finish_repair_event_version(e finish_events)
    RETURNS text LANGUAGE sql STABLE SET timezone='UTC' AS $$
      SELECT encode(sha256(convert_to(to_jsonb(e)::text,'UTF8')), 'hex')
    $$`;
  // Quarantine rather than silently substituting the stored search suggestion.
  // A subsequent raw edit or reviewer resolution takes priority over an overlay.
  await sql`CREATE OR REPLACE VIEW effective_finish_events AS
    WITH active AS (
      SELECT r.* FROM finish_link_repairs r
      JOIN finish_events e ON e.event_id=r.event_id
      JOIN finish_repair_audit a ON a.repair_id=r.repair_id AND a.event_id=r.event_id AND a.operation='apply'
      WHERE r.event_version=finish_repair_event_version(e)
        AND jsonb_populate_record(NULL::finish_link_repairs,a.overlay) IS NOT DISTINCT FROM r
        AND (r.repair_kind='detach' OR EXISTS (
          SELECT 1 FROM test_runs d JOIN logical_tests l ON l.test_id=d.test_id
          WHERE d.test_run_id=r.target_test_run_id AND d.test_id=r.target_test_id
            AND l.primary_test_run_id=d.test_run_id AND d.status<>'source_removed'
            AND d.video_id=e.payload->>'evidenceVideoId' AND d.youtube_channel_id=e.channel_id
            AND d.test_type=e.payload->>'explicitTestType'
            AND (COALESCE(e.payload->>'optionFingerprint','')='' OR d.option_fingerprint=e.payload->>'optionFingerprint')
        ))
        AND NOT EXISTS (SELECT 1 FROM review_resolutions rr
          WHERE rr.target_type='finish_event' AND rr.target_id=r.event_id)
    )
    SELECT e.*, NULL::text AS repair_id, NULL::text AS repair_kind,
      EXISTS(SELECT 1 FROM finish_repair_audit a WHERE a.event_id=e.event_id) AS repair_history
    FROM finish_events e WHERE NOT EXISTS (SELECT 1 FROM active r WHERE r.event_id=e.event_id)
    UNION ALL
    SELECT projected.*, r.repair_id, r.repair_kind, TRUE
    FROM active r JOIN finish_events e ON e.event_id=r.event_id
    CROSS JOIN LATERAL jsonb_populate_record(e, jsonb_build_object(
      'test_id',r.target_test_id, 'test_run_id',r.target_test_run_id,
      'processing_status',CASE WHEN r.repair_kind='detach' THEN 'possible' ELSE 'matched' END,
      'matched_confidence','repair_' || r.repair_kind,
      'video_id',e.payload->>'evidenceVideoId'
    )) projected`;
}

// No connection settings or alert secrets. Include the delivery ledger for
// comparison only; restore it exclusively inside the disposable copy.
export const repairTables = Object.freeze({
  logical_tests:"test_id", test_runs:"test_run_id", test_source_links:"test_run_id",
  test_identity_aliases:"alias_id", test_id_history:"history_id", test_actions:"action_id",
  finish_events:"event_id", review_resolutions:"resolution_id",
  finish_cases:"event_id", finish_case_actions:"resolution_id",
  alert_cases:"case_id", alert_outbox:"kind,item_key,method,destination",
  finish_repair_batches:"repair_id", finish_link_repairs:"event_id", finish_repair_audit:"repair_id,event_id,operation"
});

function hash(value) {
  return createHash("sha256").update(JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k,v[k]])) : v)).digest("hex");
}

function seal(body) {
  return { ...body, checksum: hash(body) };
}

function verify(document) {
  const {checksum, ...body} = document;
  if (hash(body) !== checksum) throw new Error("Repair artifact checksum mismatch");
}

// One MVCC snapshot; JSON in Postgres preserves microsecond timestamps instead
// of round-tripping them through the driver's JS Date conversion.
export async function snapshotFinishRepairs(sql) {
  const fields = Object.entries(repairTables).map(([name, key]) =>
    `(SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY ${key}), '[]') FROM ${name} t) AS ${name}`);
  const [, [tables]] = await sql.transaction([
    sql`SET LOCAL TIME ZONE 'UTC'`, sql.query("SELECT " + fields.join(","))
  ]);
  return seal({format:1, tables});
}

const keyOf = run => run.test_id ?? run.test_run_id;

function inventory(tables, event, source, video) {
  const keys = new Set([event.test_id, keyOf(source)]);
  for (const run of tables.test_runs) {
    if (run.video_id === video || run.video_id === source.video_id) keys.add(keyOf(run));
  }
  const runs = tables.test_runs.filter(r => keys.has(keyOf(r)));
  const ids = new Set(runs.map(r => r.test_run_id));
  const logical = tables.logical_tests.filter(t => keys.has(t.test_id));
  const aliases = tables.test_identity_aliases.filter(a => keys.has(a.test_id));
  const links = tables.test_source_links.filter(l => ids.has(l.test_run_id) || keys.has(l.test_id));
  const history = tables.test_id_history.filter(h => ids.has(h.test_run_id) || keys.has(h.test_id));
  const events = tables.finish_events.filter(e => e.event_id === event.event_id ||
    ids.has(e.test_run_id) || keys.has(e.test_id) || [source.video_id, video].includes(e.video_id));
  const eventIds = new Set(events.map(e => e.event_id));
  const resolutions = tables.review_resolutions.filter(r => r.target_type === "finish_event"
    ? eventIds.has(r.target_id) || ids.has(r.metadata?.testRunId) : ids.has(r.target_id));
  const actions = tables.test_actions.filter(a => ids.has(a.test_run_id) || keys.has(a.test_id));
  const scope = {logical_tests:logical, test_runs:runs, test_source_links:links,
    test_identity_aliases:aliases, test_id_history:history, test_actions:actions, finish_events:events,
    review_resolutions:resolutions, finish_link_repairs:tables.finish_link_repairs.filter(r => eventIds.has(r.event_id)),
    finish_cases:tables.finish_cases.filter(r => eventIds.has(r.event_id)),
    finish_case_actions:tables.finish_case_actions.filter(r => eventIds.has(r.event_id)),
    finish_repair_audit:tables.finish_repair_audit.filter(r => eventIds.has(r.event_id))};
  return {scope, videos:[source.video_id, video], keys:[...keys], ids:[...ids], events:[...eventIds]};
}

// Same decision key and tie-break as listHistory/latest_action. An action's
// original run, not the current primary, defines its variant and undo target.
function decisions(scope) {
  const runs = new Map(scope.test_runs.map(r => [r.test_run_id, r]));
  const choices = new Map();
  const actions = scope.test_actions.map(a => {
    const run = runs.get(a.test_run_id);
    const owner = run && keyOf(run);
    const key = a.test_id ?? owner;
    const item = {id:a.action_id, decisionKey:key, owner, action:a.action, runId:a.test_run_id,
      variant:run?.options?.[a.action] ?? null, note:a.note, undoneAt:a.undone_at,
      previousId:a.metadata?.previousId, undoTarget:a.test_run_id};
    if (!a.undone_at) {
      const current = choices.get(key);
      if (!current || current.at < a.created_at || (current.at === a.created_at && current.id < a.action_id)) {
        choices.set(key, {...item, at:a.created_at});
      }
    }
    return item;
  });
  const effective = scope.test_runs.map(r => {
    const choice = choices.get(keyOf(r));
    return {runId:r.test_run_id, key:keyOf(r), choice:choice || null,
      shownVariant:r.options?.[choice?.action] ?? null};
  });
  return {actions, effective, resolutions:scope.review_resolutions.map(r => ({
    id:r.resolution_id, type:r.target_type, target:r.target_id, action:r.action, note:r.note,
    matchedRun:r.metadata?.testRunId, undoneAt:r.undone_at
  }))};
}

function protectedConflict(scope, protectedDecisions, event, runs) {
  const keys = new Set(runs.map(keyOf));
  if (scope.finish_case_actions.some(a => a.event_id === event.event_id)) return "manual_case_action";
  const original = scope.finish_cases.find(c => c.event_id === event.event_id)?.original;
  if (!original || original.channel_id !== event.channel_id || original.raw_text !== event.raw_text ||
      original.source !== event.source || original.video_id !== event.video_id ||
      original.payload?.evidenceVideoId !== event.payload.evidenceVideoId ||
      /manual/i.test(original.matched_confidence)) return "conflicting_capture";
  if (scope.review_resolutions.some(r => r.target_id === event.event_id ||
      runs.some(run => [r.target_id,r.metadata?.testRunId].includes(run.test_run_id)))) return "manual_resolution";
  if (scope.test_actions.some(a => a.metadata?.eventId === event.event_id ||
      a.metadata?.finishEventId === event.event_id)) return "event_bound_action";
  for (const action of protectedDecisions.actions) {
    if (!action.undoneAt && action.owner !== action.decisionKey &&
        (keys.has(action.owner) || keys.has(action.decisionKey))) return "moving_decision";
  }
  for (const run of runs) {
    const logical = scope.logical_tests.find(l => l.test_id === run.test_id);
    const link = scope.test_source_links.find(l => l.test_run_id === run.test_run_id);
    if (!logical || logical.primary_test_run_id !== run.test_run_id || link?.test_id !== run.test_id ||
        logical.video_id !== run.video_id || logical.test_type !== run.test_type ||
        scope.test_runs.some(other => other.test_id === run.test_id && other !== run && other.status !== "source_removed")) {
      return "unstable_attempt";
    }
    const current = protectedDecisions.effective.find(d => d.runId === run.test_run_id);
    if (current.choice && (current.choice.runId !== run.test_run_id ||
        hash(current.choice.variant) !== hash(current.shownVariant) ||
        (run.test_type === "title" && /^[ABC]$/.test(current.choice.action) && !current.shownVariant))) {
      return "variant_conflict";
    }
  }
  return "";
}

// A machine label, fuzzy search hit or renamed video is never disproof.
// Require a captured direct ID, not the ID assigned by a search resolver.
function disproof(event, source) {
  const p = event.payload || {};
  const video = p.evidenceVideoId;
  const linked = extractVideoId(event.notification_url);
  if (event.processing_status !== "matched" ||
      !["video_id","title_channel","title_channel_alias","title_channel_id","youtube_search_video_id",
        "youtube_search_title_channel_id"].includes(event.matched_confidence)) return "protected_link";
  if (!["studio_bell","notification_row","studio_accessibility_label"].includes(event.source) ||
      !isPromotableStudioFinishEvent({source:event.source,rawText:event.raw_text}) ||
      p.youtubeResolution?.rejectedVideoContext || p.youtubeResolution?.source === "youtube_search" ||
      !/^[\w-]{11}$/.test(video || "") || event.video_id !== video || (linked && linked !== video) ||
      (p.videoId && p.videoId !== video) || !/^UC[\w-]{22}$/.test(event.channel_id) ||
      p.channelId !== event.channel_id || !["title","thumbnail"].includes(source.source_kind) ||
      source.youtube_channel_id !== event.channel_id || !/^[\w-]{11}$/.test(source.video_id) ||
      source.status === "source_removed" || source.drifted_at || source.source_tab_mode !== "active" ||
      source.video_id === video) return "no_verified_contradiction";
  return "";
}

function destination(scope, event) {
  const p = event.payload;
  const type = p.explicitTestType;
  const stated = explicitFinishEventTestType({rawText:event.raw_text});
  const range = eventOccurrenceWindow({...event, occurrencePrecision:p.occurrencePrecision});
  if (!["title","thumbnail"].includes(type) || (stated && stated !== type) ||
      !range.earliest || !range.latest || Date.parse(range.latest) > Date.parse(event.observed_at)) return null;
  const matches = scope.test_runs.filter(run => run.video_id === p.evidenceVideoId &&
    (!run.test_type || run.test_type === "unknown" || run.test_type === type) &&
    (!run.start_date || run.start_date <= range.latest.slice(0,10)) &&
    (!run.finish_date || run.finish_date >= range.earliest.slice(0,10)));
  if (matches.length !== 1) return null;
  const [run] = matches;
  if (run.source_kind !== type || run.test_type !== type || run.youtube_channel_id !== event.channel_id ||
      run.source_tab_mode !== "active" || run.status === "source_removed" || run.drifted_at ||
      run.possible_retest || !run.start_date || run.start_date > range.earliest.slice(0,10) ||
      (run.finish_date && run.finish_date < range.latest.slice(0,10)) ||
      (!run.finish_date && !p.optionFingerprint) ||
      (p.optionFingerprint && p.optionFingerprint !== run.option_fingerprint)) return null;
  return run;
}

function project(event, kind, target) {
  return {test_id:target?.test_id || "", test_run_id:target?.test_run_id || "",
    video_id:event.payload.evidenceVideoId, processing_status:target ? "matched" : "possible",
    matched_confidence:"repair_" + kind};
}

function planCase(tables, event) {
  const source = tables.test_runs.find(r => r.test_run_id === event.test_run_id);
  const {event_id:eventId, test_id, test_run_id, video_id, processing_status, matched_confidence} = event;
  const before = {test_id, test_run_id, video_id, processing_status, matched_confidence};
  const item = {eventId, rule:REPAIR_RULE, before, after:before, kind:"blocked",
    evidence:{eventId, videoId:event.payload?.evidenceVideoId, channelId:event.channel_id}};
  if (!source || !test_id || source.test_id !== test_id) return {...item, reason:"unstable_source"};
  const {scope} = inventory(tables, event, source, event.payload?.evidenceVideoId || video_id);
  const protectedDecisions = decisions(scope);
  item.protectedDecisions = protectedDecisions;
  item.expectedVersions = Object.fromEntries(Object.entries(scope).map(([table,rows]) =>
    [table, rows.map(row => [repairTables[table].split(",").map(key => row[key]), hash(row)])]));
  item.attempts = scope.test_runs.map(r => ({id:r.test_run_id, key:r.test_id, videoId:r.video_id,
    primary:scope.logical_tests.find(t => t.test_id === r.test_id)?.primary_test_run_id,
    source:[r.spreadsheet_id,r.external_tab_id,r.row_number], options:r.options}));
  if (scope.finish_repair_audit.some(r => r.event_id === eventId) ||
      scope.finish_link_repairs.some(r => r.event_id === eventId)) return {...item, reason:"previous_repair"};
  const problem = disproof(event, source);
  if (problem) return {...item, reason:problem, kind:problem === "protected_link" ? "blocked" : "possible"};
  const target = destination(scope, event);
  const conflict = protectedConflict(scope, protectedDecisions, event, target ? [source,target] : [source]);
  if (conflict) return {...item, reason:conflict};
  const kind = target ? "redirect" : "detach";
  const after = project(event, kind, target);
  return {...item, kind, after, reason:target ? "verified_id_unique_attempt" : "verified_id_destination_unresolved"};
}

export function previewFinishRepairs(backup, repairId, eventIds) {
  verify(backup);
  if (backup.format !== 1 || !/^[\w-]{8,100}$/.test(repairId || "")) throw new Error("Invalid repair ID or backup");
  const ids = new Set(eventIds ?? backup.tables.finish_events.filter(e =>
    e.processing_status === "matched" && e.source !== "metadata").map(e => e.event_id));
  const cases = backup.tables.finish_events.filter(e => ids.has(e.event_id)).map(e => planCase(backup.tables, e));
  if (cases.length !== ids.size) throw new Error("Unknown event in preview");
  return seal({repairId, rule:REPAIR_RULE, backupHash:backup.checksum, cases});
}

function validate({backup,plan,approved}) {
  verify(plan);
  const replay = previewFinishRepairs(backup, plan.repairId, plan.cases.map(c => c.eventId));
  if (replay.checksum !== plan.checksum) throw new Error("Preview does not match backup or current rules");
  if (!Array.isArray(approved) || !approved.length || approved.length > 50 ||
      new Set(approved).size !== approved.length) throw new Error("Approve 1-50 distinct event IDs");
  const items = approved.map(id => plan.cases.find(c => c.eventId === id));
  if (!items.every(c => ["detach","redirect"].includes(c?.kind))) throw new Error("Unapproved or protected case");
  return items;
}

// Scope predicates mirror inventory(). Compare whole JSON rows (including
// newly inserted competitors), not timestamps truncated to milliseconds.
const predicates = {
  logical_tests:"test_id=ANY($1)",
  test_runs:"COALESCE(test_id,test_run_id)=ANY($1) OR video_id=ANY($2)",
  test_source_links:"test_id=ANY($1) OR test_run_id=ANY($3)",
  test_identity_aliases:"test_id=ANY($1)",
  test_id_history:"test_id=ANY($1) OR test_run_id=ANY($3)",
  test_actions:"test_id=ANY($1) OR test_run_id=ANY($3)",
  finish_events:"event_id=ANY($4) OR video_id=ANY($2) OR test_run_id=ANY($3) OR test_id=ANY($1)",
  finish_cases:"event_id=ANY($4)",
  finish_case_actions:"event_id=ANY($4)",
  review_resolutions:"(target_type='finish_event' AND (target_id=ANY($4) OR metadata->>'testRunId'=ANY($3))) OR (target_type<>'finish_event' AND target_id=ANY($3))",
  finish_link_repairs:"event_id=ANY($4)",
  finish_repair_audit:"event_id=ANY($4)"
};
const unchanged = Object.entries(predicates).map(([table,where]) =>
  `(SELECT COALESCE(jsonb_agg(to_jsonb(t) ORDER BY ${repairTables[table]}), '[]')
    FROM ${table} t WHERE ${where}) = ($5::jsonb->'${table}')`).join(" AND ");

function guard(sql) {
  return [
    sql`SET LOCAL TIME ZONE 'UTC'`, sql`SET LOCAL lock_timeout='1s'`, sql`SET LOCAL statement_timeout='5s'`,
    sql`LOCK TABLE finish_link_repairs IN SHARE ROW EXCLUSIVE MODE`,
    sql`LOCK TABLE finish_events, test_runs, logical_tests, test_actions, review_resolutions,
      test_source_links, test_identity_aliases, test_id_history, finish_cases, finish_case_actions IN SHARE MODE`
  ];
}

async function applyOne(sql, input, item) {
  const {backup,plan,approved} = input;
  const event = backup.tables.finish_events.find(e => e.event_id === item.eventId);
  const source = backup.tables.test_runs.find(r => r.test_run_id === event.test_run_id);
  const {keys,videos,ids,events,scope} = inventory(backup.tables,event,source,event.payload.evidenceVideoId);
  const result = await sql.transaction([
    ...guard(sql),
    sql`INSERT INTO finish_repair_batches(repair_id,plan_hash,backup_hash,rule_version,approved)
      VALUES(${plan.repairId},${plan.checksum},${backup.checksum},${REPAIR_RULE},${JSON.stringify(approved)}::jsonb)
      ON CONFLICT DO NOTHING`,
    sql.query(`WITH applied AS (
      INSERT INTO finish_link_repairs(event_id,repair_id,repair_kind,original_test_id,original_test_run_id,
        event_version,target_test_id,target_test_run_id)
      SELECT e.event_id,b.repair_id,$6,e.test_id,e.test_run_id,finish_repair_event_version(e),$7,$8
      FROM finish_events e CROSS JOIN finish_repair_batches b
      WHERE e.event_id=$9 AND b.repair_id=$10 AND b.plan_hash=$11 AND b.approved=$12::jsonb
        AND ${unchanged}
      ON CONFLICT DO NOTHING RETURNING *
    )
    INSERT INTO finish_repair_audit(repair_id,event_id,operation,overlay,details)
      SELECT repair_id,event_id,'apply',to_jsonb(applied),$13::jsonb FROM applied RETURNING event_id`,
      [keys,videos,ids,events,JSON.stringify(scope),item.kind,item.after.test_id,item.after.test_run_id,
        item.eventId,plan.repairId,plan.checksum,JSON.stringify(approved),
        JSON.stringify({reason:item.reason, evidence:item.evidence, rule:item.rule})]),
    sql`SELECT b.plan_hash, b.approved, a.operation FROM finish_repair_batches b
      LEFT JOIN finish_repair_audit a ON a.repair_id=b.repair_id AND a.event_id=${item.eventId}
      WHERE b.repair_id=${plan.repairId} ORDER BY a.operation DESC LIMIT 1`
  ]);
  const [batch] = result.at(-1);
  if (batch.plan_hash !== plan.checksum || hash(batch.approved) !== hash(approved)) throw new Error("Repair ID already bound");
  return {eventId:item.eventId, status:result.at(-2).length ? "applied" :
    batch.operation === "apply" ? "already_applied" : batch.operation === "rollback" ? "already_reversed" : "stale"};
}

// Only the exact overlay captured by the apply audit may be removed. Later
// edits to raw evidence or a resolution of this event require manual review.
// Other activity belongs to the user: never replay snapshots onto live rows.
async function reverseOne(sql, plan, item) {
  const id = plan.repairId;
  const event = item.eventId;
  const result = await sql.transaction([
    ...guard(sql),
    sql`WITH reversed AS (
      DELETE FROM finish_link_repairs r USING finish_repair_audit a, finish_repair_batches b, finish_events e
      WHERE r.repair_id=${id} AND r.event_id=${event}
        AND b.repair_id=r.repair_id AND b.plan_hash=${plan.checksum}
        AND a.repair_id=r.repair_id AND a.event_id=r.event_id AND a.operation='apply'
        AND a.overlay=to_jsonb(r) AND e.event_id=r.event_id AND finish_repair_event_version(e)=r.event_version
        AND NOT EXISTS (SELECT 1 FROM review_resolutions rr WHERE rr.target_type='finish_event' AND rr.target_id=r.event_id)
        AND NOT EXISTS (SELECT 1 FROM finish_case_actions ca WHERE ca.event_id=r.event_id)
        AND NOT EXISTS (SELECT 1 FROM finish_repair_audit old WHERE old.repair_id=r.repair_id
          AND old.event_id=r.event_id AND old.operation='rollback')
      RETURNING r.*
    ) INSERT INTO finish_repair_audit(repair_id,event_id,operation,overlay,details)
      SELECT repair_id,event_id,'rollback',to_jsonb(reversed),jsonb_build_object('plan',${plan.checksum}::text)
      FROM reversed RETURNING event_id`,
    sql`SELECT operation FROM finish_repair_audit a JOIN finish_repair_batches USING(repair_id)
      WHERE repair_id=${id} AND event_id=${event} AND plan_hash=${plan.checksum} ORDER BY operation DESC LIMIT 1`
  ]);
  const status = result.at(-1)[0]?.operation;
  return {eventId:event, status:result.at(-2).length ? "reversed" : status === "rollback" ?
    "already_reversed" : status === "apply" ? "conflict" : "not_applied"};
}

async function runCases(sql, input, reverse) {
  const results = [];
  for (const item of validate(input)) {
    try {
      results.push(reverse ? await reverseOne(sql,input.plan,item) : await applyOne(sql,input,item));
    } catch (error) {
      if (!["55P03","57014","40001","40P01"].includes(error.code)) throw error;
      results.push({eventId:item.eventId,status:"busy"});
    }
  }
  return results;
}

export async function rollbackFinishRepairs(sql, input) {
  if (input.confirm !== "rollback:" + input.plan.checksum) throw new Error("Confirm rollback checksum");
  return runCases(sql,input,true);
}

const rehearsals = new WeakMap();
export async function applyFinishRepairs(sql, input) {
  if (input.confirm !== "apply:" + input.plan.checksum ||
      rehearsals.get(input.rehearsal) !== hash([input.plan.checksum,input.approved])) {
    throw new Error("Confirm checksum and rehearse the approved cases first");
  }
  return runCases(sql,input,false);
}

// Only called by the isolated-copy script. No source data is ever restored
// by this module: the checked copy has to exist before rehearsal starts.
export async function rehearseFinishRepairs(copy, input) {
  if (copy?.isolatedRepairCopy !== true) throw new Error("Rehearsal requires an isolated copy");
  const items = validate(input);
  const before = await snapshotFinishRepairs(copy);
  if (before.checksum !== input.backup.checksum) throw new Error("Restored copy differs from backup");
  const original = decisions(before.tables);
  const applied = await runCases(copy,input,false);
  if (applied.some(r => r.status !== "applied")) throw new Error("Rehearsal failed: stale or overlapping cases");
  const projected = await copy`SELECT event_id, test_run_id, test_id, video_id, processing_status, matched_confidence
    FROM effective_finish_events WHERE repair_id=${input.plan.repairId} AND repair_history`;
  for (const item of items) {
    const actual = projected.find(r => r.event_id === item.eventId);
    if (hash(actual) !== hash({event_id:item.eventId,...item.after})) throw new Error("Effective link mismatch");
  }
  const middle = await snapshotFinishRepairs(copy);
  if (hash(decisions(middle.tables)) !== hash(original)) throw new Error("Decision or undo drift");
  for (const [table, rows] of Object.entries(before.tables)) {
    if (!table.startsWith("finish_repair_") && table !== "finish_link_repairs" &&
        hash(rows) !== hash(middle.tables[table])) throw new Error("Unintended repair change: " + table);
  }
  const reversed = await runCases(copy,input,true);
  if (reversed.some(r => r.status !== "reversed")) throw new Error("Reversal rehearsal failed");
  const after = await snapshotFinishRepairs(copy);
  for (const [table, rows] of Object.entries(before.tables)) {
    if (["finish_repair_batches","finish_repair_audit"].includes(table)) continue;
    if (hash(rows) !== hash(after.tables[table])) throw new Error("Restore mismatch: " + table);
  }
  if (after.tables.finish_repair_audit.length !== before.tables.finish_repair_audit.length + 2 * items.length) {
    throw new Error("Missing rehearsal audit");
  }
  const receipt = {repairId:input.plan.repairId, restored:before.checksum, count:items.length};
  rehearsals.set(receipt,hash([input.plan.checksum,input.approved]));
  return receipt;
}
