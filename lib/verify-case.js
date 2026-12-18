import { randomUUID } from "node:crypto";
import { ensureSchema, getSql } from "./db.js";
import { eventOccurrenceWindow, verifiedStatusRange } from "./finish-events.mjs";
import { listInbox } from "./inbox.js";

const invalid = message => { throw Object.assign(new Error(message), {status:400}); };
const isPossible = r => r.queueStatus === "possible_finish" && /^[\w-]{11}$/.test(r.verificationVideoId);

export function evaluateVerification(run, event, now = new Date()) {
  const videoId = run.verificationVideoId;
  const url = "https://studio.youtube.com/video/" + videoId + "/edit";
  if (!event || event.verifiedStatusElement !== true || event.structuredStatus !== true || event.url !== url ||
      event.videoId !== videoId || event.channelId !== run.youtubeChannelId ||
      (event.pageIdentity && (event.pageIdentity.videoId !== videoId || event.pageIdentity.url !== url ||
       event.pageIdentity.channelId !== run.youtubeChannelId))) return null;
  const type = event.explicitTestType || "";
  if (type && (!["title","thumbnail"].includes(type) || (run.testType !== "unknown" && type !== run.testType))) return null;
  const range = verifiedStatusRange({...event,observedAt:now.toISOString()});
  const original = eventOccurrenceWindow({ notificationAge:run.finishEventNotificationAge, observedAt:run.firstObservedAt,
    occurredAt:run.finishEventOccurredAt, occurrencePrecision:run.occurrencePrecision });
  if (!range || !original.earliest || original.latest < range.window.earliest || original.earliest > range.window.latest) return null;
  // A different test on the same page cannot settle a coarse bell interval.
  // Require a distinguishing range and explicit type for competing attempts.
  if (run.candidateTestRunIds.length && (!type || !run.candidateRanges)) return null;
  if (run.candidateRanges?.some(c => c.problems?.length)) return null;
  const matching = (run.candidateRanges || []).filter(c => c.testType === type &&
    (!c.startDate || c.startDate === range.startDate) && (!c.finishDate || c.finishDate === range.finishDate));
  if (matching.length > 1 || matching.some(c => (!c.startDate && !c.finishDate) || c.closed)) return null;
  if (!matching.length && run.candidateTestRunIds.length && !run.possibleRetest) return null;
  if (!matching.length && run.possibleRetest && run.candidateRanges.some(c =>
      !c.startDate || range.startDate <= (c.finishDate || c.startDate))) return null;
  return { ...range, testType:type, rawText:event.rawText, source:event.source, videoId, channelId:event.channelId };
}

export async function verifyCase(body, connectorId, allowed) {
  if (!connectorId || typeof connectorId !== "string" || connectorId.length > 160 || connectorId !== body.connectorId) invalid("Wrong device.");
  if (process.env.DISABLE_TARGETED_CHECKS === "1") return {job:null,ignored:true};
  await ensureSchema();
  const sql = getSql();
  if (body.action === "claim") {
    const channels = Array.isArray(body.channelIds) ? body.channelIds.filter(id => allowed.includes(id)) : [];
    if (!channels.length) return {job:null};
    const pending = await sql`SELECT event_id FROM finish_events f
      WHERE processing_status='unmatched' AND channel_id=ANY(${channels}::text[])
      AND NOT EXISTS(SELECT 1 FROM review_resolutions r WHERE r.target_type='finish_event' AND r.target_id=f.event_id AND r.undone_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM finish_case_actions a WHERE a.event_id=f.event_id AND a.undone_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM finish_verifications v WHERE v.event_id=f.event_id AND v.started_at >
        GREATEST(f.updated_at,(SELECT max(undone_at) FROM finish_case_actions WHERE event_id=f.event_id),
          (SELECT max(completed_at) FROM scan_runs WHERE status='ok'))
        AND (v.status='verified' OR (v.status='pending' AND v.expires_at>now()) OR v.completed_at>now()-interval '1 minute'
          OR (SELECT count(*) FROM finish_verifications t WHERE t.event_id=f.event_id AND t.revision=v.revision)>=2))`;
    if (!pending.length) return {job:null};
    const candidates = (await listInbox(undefined, { casesOnly: true })).filter(r => isPossible(r) && channels.includes(r.youtubeChannelId) &&
      pending.some(p => p.event_id === r.finishEventId));
    for (const r of candidates) {
      const [,rows] = await sql.transaction([
        sql`SELECT pg_advisory_xact_lock(719242085)`,
        sql`INSERT INTO finish_verifications(job_id,event_id,case_id,revision,connector_id,lease_token,channel_id,video_id,expires_at)
          SELECT ${randomUUID()},${r.finishEventId},${r.caseId},${r.caseRevision},${connectorId},${randomUUID()},${r.youtubeChannelId},
            ${r.verificationVideoId},now()+interval '75 seconds'
          WHERE (SELECT count(*) FROM finish_verifications WHERE event_id=${r.finishEventId} AND revision=${r.caseRevision}) < 2
            AND (SELECT count(*) FROM finish_verifications WHERE channel_id=${r.youtubeChannelId} AND started_at>now()-interval '1 hour') < 4
            AND NOT EXISTS(SELECT 1 FROM finish_verifications WHERE
              ((connector_id=${connectorId} OR event_id=${r.finishEventId}) AND status='pending' AND expires_at>now())
              OR (event_id=${r.finishEventId} AND revision=${r.caseRevision} AND
                  (status='verified' OR COALESCE(completed_at,expires_at)>now()-interval '1 minute')))
            AND NOT EXISTS(SELECT 1 FROM finish_case_actions WHERE event_id=${r.finishEventId} AND undone_at IS NULL)
          RETURNING *`
      ]);
      const j = rows[0];
      if (j) return {job:{jobId:j.job_id,caseId:r.caseId,revision:r.caseRevision,videoId:j.video_id,
        channelId:j.channel_id,testType:r.testType === "unknown" ? "all" : r.testType,leaseToken:j.lease_token,expiresAt:j.expires_at}};
    }
    return {job:null};
  }
  if (body.action !== "complete" || !["verified","cancelled","unresolved"].includes(body.status)) invalid("Invalid verification.");
  const [job] = await sql`SELECT * FROM finish_verifications WHERE job_id=${body.jobId || ""} AND connector_id=${connectorId}`;
  if (!job || body.leaseToken !== job.lease_token || body.revision !== Number(job.revision) ||
      body.caseId !== job.case_id || body.videoId !== job.video_id || body.channelId !== job.channel_id) invalid("Verification target mismatch.");
  if (job.status !== "pending") return {duplicate:true,status:job.status};
  const run = (await listInbox(undefined, { casesOnly: true })).find(r => r.caseId === body.caseId && r.caseRevision === body.revision &&
    isPossible(r) && r.verificationVideoId === job.video_id && r.youtubeChannelId === job.channel_id);
  const valid = run && allowed.includes(job.channel_id);
  const verified = valid && body.status === "verified" && evaluateVerification(run,body.event);
  const status = !valid ? "stale" : verified ? "verified" : body.status === "cancelled" ? "cancelled" : "unresolved";
  const [,rows] = await sql.transaction([
    sql`SELECT event_id FROM finish_events WHERE event_id=${job.event_id} FOR UPDATE`,
    sql`UPDATE finish_verifications v SET completed_at=now(),evidence=${JSON.stringify(verified || {reason:status})}::jsonb,
        status=CASE WHEN expires_at<=now() OR EXISTS(SELECT 1 FROM finish_case_actions a WHERE a.event_id=v.event_id AND a.undone_at IS NULL)
          OR EXISTS(SELECT 1 FROM finish_events e WHERE e.event_id=v.event_id AND e.updated_at>v.started_at)
          OR EXISTS(SELECT 1 FROM review_resolutions r WHERE r.target_type='finish_event' AND r.target_id=v.event_id AND r.undone_at IS NULL)
        THEN 'stale' ELSE ${status} END WHERE job_id=${job.job_id} AND status='pending' RETURNING status`
  ]);
  return rows[0] || {duplicate:true};
}
