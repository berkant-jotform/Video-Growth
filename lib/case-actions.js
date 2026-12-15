import { createHmac, randomUUID } from "node:crypto";
import { ensureSchema, getSql } from "./db.js";
import { listInbox } from "./inbox.js";
import { queueStamp } from "./queue-stamp.js";
import { caseCorrection, caseOwner } from "./case-review.mjs";
import { eventOccurrenceWindow } from "./finish-events.mjs";

function fail(message = "The case changed. Refresh before editing.", status = 409) {
  throw Object.assign(new Error(message),{status});
}
function token(row) {
  if (!process.env.SESSION_SECRET) fail("Set the session secret before making changes.",503);
  return createHmac("sha256",process.env.SESSION_SECRET).update(JSON.stringify([row.resolution_id,row.actor_name,row.operation_id])).digest("hex");
}

export async function resolveCase(body, actorName) {
  const { operationId, targetId, action, expectedRevision } = body;
  if (typeof operationId !== "string" || !/^[\w:-]{8,128}$/.test(operationId) ||
      !Number.isSafeInteger(expectedRevision) || typeof targetId !== "string" ||
      !["already_handled","still_running","correct","new_test"].includes(action)) fail("Invalid case edit.",400);
  await ensureSchema();
  const sql = getSql();
  function receipt(row) {
    if (!row || row.case_id !== targetId || row.actor_name !== actorName || row.action !== action ||
        Number(row.revision) !== expectedRevision || row.undone_at ||
        (action === "correct" && ["channel","videoId","testType","testRunId","note"].some(field =>
          (row.correction[field] || "") !== (body[field] || "")))) fail();
    return { resolutionId:row.resolution_id, targetType:"case", targetId, action, undoToken:token(row) };
  }
  const prior = async () => (await sql`SELECT * FROM finish_case_actions WHERE operation_id=${operationId}`)[0];
  const existing = await prior();
  if (existing) return receipt(existing);
  if (!process.env.SESSION_SECRET) fail("Missing session secret.",503);
  const start = await queueStamp();
  const runs = await listInbox();
  const current = runs.find(run => run.caseId === targetId);
  if (!current?.finishEventId || current.caseRevision !== expectedRevision ||
      !(current.queueStatus === "possible_finish" || (action === "correct" && current.queueStatus === "confirmed_finished"))) {
    return receipt(await prior());
  }
  let correction = {};
  if (action === "correct") {
    try {
      correction = caseCorrection(current,body,runs);
    } catch (error) { fail(error.message,400); }
    if (correction.note?.length > 1000) fail("Note too long.",400);
    const target = runs.find(r => r.testRunId === correction.testRunId);
    const window = eventOccurrenceWindow({observedAt:current.firstObservedAt,
      notificationAge:current.finishEventNotificationAge,occurredAt:current.finishEventOccurredAt});
    if (target && ((target.startDate && window.latest && window.latest.slice(0,10)<target.startDate) ||
        (target.finishDate && window.earliest && window.earliest.slice(0,10)>target.finishDate))) {
      fail("The Studio finish falls outside this attempt's dates.",400);
    }
    const channels = await sql`SELECT youtube_channel_id FROM channel_registry WHERE enabled AND display_name=${correction.channel}`;
    const channelId = target?.youtubeChannelId || channels[0]?.youtube_channel_id ||
      (correction.channel === current.channel && current.youtubeChannelId);
    if (!channelId || (current.youtubeChannelId && current.youtubeChannelId !== channelId) ||
        (current.videoId && !current.uncertainVideo && current.videoId !== correction.videoId && !target) ||
        (target && (target.latestActionId || target.finishEventId || target.queueStatus === "confirmed_finished"))) {
      fail("Select a compatible, undecided attempt in the observed channel.",400);
    }
    correction = { ...correction, channelId, testId: target?.testId || null };
  }
  if (start !== await queueStamp()) return receipt(await prior());
  const event = current.finishEventId;
  const previous = { ...caseOwner(current),videoTitle:current.videoTitle,reason:current.caseReason,
    observedAt:current.firstObservedAt, status:current.queueStatus };
  const id = "case:" + randomUUID();
  const [,rows] = await sql.transaction([
    sql`SELECT event_id FROM finish_events WHERE event_id=${event} FOR UPDATE`,
    sql`INSERT INTO finish_case_actions(resolution_id,operation_id,event_id,case_id,revision,actor_name,action,previous,correction)
      SELECT ${id},${operationId},event_id,${targetId},${expectedRevision},${actorName},${action},
        ${JSON.stringify(previous)}::jsonb,${JSON.stringify(correction)}::jsonb
      FROM finish_events f WHERE f.event_id=${event} AND f.processing_status IN ('matched','unmatched')
        AND NOT EXISTS(SELECT 1 FROM review_resolutions WHERE target_type='finish_event' AND target_id=f.event_id AND undone_at IS NULL)
        AND NOT EXISTS(SELECT 1 FROM test_actions WHERE undone_at IS NULL AND
          (test_id=f.test_id OR test_run_id=f.test_run_id OR test_run_id=${correction.testRunId || ""} OR test_id=${correction.testId || ""}))
        AND NOT EXISTS(SELECT 1 FROM finish_verifications v WHERE v.event_id=f.event_id AND v.status='verified'
          AND v.revision=${expectedRevision})
      ON CONFLICT DO NOTHING RETURNING *`
  ]);
  return receipt(rows[0] || await prior());
}

export async function undoCase({resolutionId,actorName,undoToken}) {
  await ensureSchema();
  const sql = getSql();
  const [row] = await sql`SELECT * FROM finish_case_actions WHERE resolution_id=${resolutionId}`;
  if (!row || row.actor_name !== actorName || token(row) !== undoToken) fail("Invalid undo receipt.",403);
  const [,result] = await sql.transaction([
    sql`SELECT event_id FROM finish_events WHERE event_id=${row.event_id} FOR UPDATE`,
    sql`UPDATE finish_case_actions a SET undone_at=NOW(),undone_by=${actorName}
      WHERE resolution_id=${resolutionId} AND undone_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM review_resolutions rr WHERE rr.target_type='finish_event' AND rr.target_id=a.event_id AND rr.created_at>=a.created_at)
        AND NOT EXISTS(SELECT 1 FROM test_actions t WHERE t.created_at>=a.created_at AND
          (t.test_id=a.correction->>'testId' OR t.test_run_id=a.correction->>'testRunId' OR t.test_run_id=a.previous->>'testRunId'))
        AND NOT EXISTS(SELECT 1 FROM finish_cases c WHERE c.event_id=a.event_id AND c.changed_at>a.created_at)
      RETURNING resolution_id`
  ]);
  if (!result.length && !row.undone_at) fail();
  return { targetType:"case", targetId:row.case_id, resolutionId, undone:true };
}
