import { createHash } from "node:crypto";
import { ensureSchema, getSql } from "./db.js";
import { listQueue, listUnmatchedFinishEvents, listFinishSignalMatchCandidates } from "./repository.js";
import { matchFinishEventToRun, parseStudioNotification } from "./finish-events.mjs";
import { buildUnregisteredRuns, studioVideoLink } from "./unmatched-studio-runs.mjs";
import { queueStamp } from "./queue-stamp.js";
import { caseEvidence } from "./case-evidence.mjs";
import { verificationRefreshAt } from "./review-session.mjs";

const iso = value => value ? new Date(value).toISOString() : "";
const unique = values => [...new Set(values.filter(Boolean))];
const hash = value => createHash("sha256").update(JSON.stringify(value)).digest().readUIntBE(0, 6);

export function classifyUnlinked(run, event, candidates, channels) {
  const channel = channels.get(event.channelId) || run.channel;
  const parsed = parseStudioNotification({ ...event, channel, videoId: run.videoId });
  const match = matchFinishEventToRun(parsed, candidates);
  const plausible = new Set(match.candidateTestRunIds);
  const choices = candidates.filter(c => plausible.has(c.testRunId));
  const alternatives = unique(choices.map(c => c.testId || c.testRunId));
  const kind = match.ambiguous ? match.matchedConfidence : event.matchedConfidence || match.matchedConfidence;
  const retest = kind === "possible_retest";
  const possible = retest || alternatives.length > 1 || /ambiguous|conflict|missing_occurrence|invalid_run_dates|repair_detach/.test(kind)
    || !!match.run || (!run.videoId && !event.channelId && channel === "Unknown source");
  const ids = unique(choices.filter(c => c.youtubeChannelId === event.channelId).map(c => c.videoId));
  const target = run.videoId || (ids.length === 1 && choices.every(c => c.videoId === ids[0]) ? ids[0] : "");
  // A cached current image is a visual reference, not an A/B variant or proof of a result.
  const preview = possible && target && choices.find(c => c.videoId === target &&
    c.youtubeChannelId === event.channelId && c.currentYoutubeThumbnailUrl);
  const reason = retest ? "This could be a new test after a previous decision." :
    alternatives.length > 1 ? alternatives.length + " different tests could match this notification." :
    possible ? "Studio reported a finish, but the test identity is uncertain." : "Studio finish without a linked sheet row.";
  const revision = hash([event.eventId, event.channelId, event.rawText, event.occurredAt, kind, target,
    choices.map(c => [c.testRunId,c.testId,c.startDate,c.finishDate,c.reviewedAt,c.optionFingerprint]).sort()]);
  const evidence = caseEvidence(choices, parsed, target, retest);
  return { ...run, channel, caseId: "event:" + event.eventId, caseRevision: revision,
    caseReason: reason, possibleRetest: retest, candidateTestRunIds: [...plausible].sort(),
    occurrencePrecision:event.occurrencePrecision, repair:Boolean(event.repairHistory),
    candidateRanges: evidence.tests,
    recommendation: possible ? evidence.advice : null,
    queueStatus: possible ? "possible_finish" : "confirmed_finished",
    verificationVideoId: target, verificationStatus: possible ? "pending" : "",
    inspectionThumbnailUrl: preview?.currentYoutubeThumbnailUrl || "",
    firstObservedAt: iso(event.observedAt), firstConfirmedAt: possible ? "" : iso(event.createdAt || event.observedAt) };
}

function applyDecision(run, edit) {
  if (["already_handled","still_running"].includes(edit.action)) return null;
  const { videoId, channel, testType, channelId } = edit.correction;
  return { ...run, recommendation: null, channel: channel || run.channel, videoId: videoId || run.videoId,
    youtubeChannelId: channelId || run.youtubeChannelId, studioUrl: studioVideoLink(videoId || run.videoId),
    testType: testType || run.testType, possibleRetest: false, verificationStatus: "",
    queueStatus: "confirmed_finished", caseReason: edit.action === "new_test" ? "Reviewer identified a separate test." : "Reviewer corrected the match.",
    caseRevision: hash([edit.resolution_id]), firstConfirmedAt: iso(edit.created_at), caseResolutionId: edit.resolution_id };
}

async function snapshot(status, options) {
  const sql = getSql();
  const [base, events, labels, changes, checks, facts] = await Promise.all([
    options.casesOnly ? [] : listQueue(status,options), listUnmatchedFinishEvents(),
    sql`SELECT youtube_channel_id,display_name FROM channel_registry WHERE youtube_channel_id <> ''
        UNION ALL
        SELECT youtube_channel_id,max(channel) FROM test_runs t WHERE youtube_channel_id <> '' AND channel <> ''
          AND NOT EXISTS (SELECT 1 FROM channel_registry c WHERE c.youtube_channel_id = t.youtube_channel_id)
        GROUP BY youtube_channel_id`,
    sql`SELECT DISTINCT ON (event_id) event_id, resolution_id, action, correction, undone_at, created_at
        FROM finish_case_actions ORDER BY event_id,created_at DESC`,
    sql`SELECT DISTINCT ON (v.event_id,v.revision) v.event_id,v.revision,v.status,v.video_id,v.evidence,
        v.completed_at,v.job_id,count(*) OVER (PARTITION BY v.event_id,v.revision) AS attempts
        FROM finish_verifications v JOIN finish_events f ON f.event_id = v.event_id
        WHERE f.processing_status IN ('unmatched','possible') ORDER BY v.event_id,v.revision,v.started_at DESC`,
    options.casesOnly ? [] : sql`SELECT f.event_id,f.repair_history,c.observed_at,c.confirmed_at,c.changed_at,
        first_value(c.case_id) OVER w AS canonical_id, min(c.observed_at) OVER w AS first_seen,
        min(c.confirmed_at) OVER w AS first_confirmed
      FROM inbox_events f JOIN finish_cases c USING(event_id)
      WHERE f.processing_status='matched'
      WINDOW w AS (PARTITION BY COALESCE(f.test_id,NULLIF(f.test_run_id,''),f.event_id)
        ORDER BY f.created_at,c.case_id ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`
  ]);
  const evidence = new Map(facts.map(f => [f.event_id,f]));
  const actions = new Map(changes.map(a => [a.event_id,a]));
  const jobs = new Map(checks.map(j => [j.event_id + ":" + j.revision,j]));
  const channels = new Map(labels.map(c => [c.youtube_channel_id,c.display_name]));
  const candidates = events.length ? await listFinishSignalMatchCandidates({ ...options, events }) : [];
  const result = base.map(run => {
    const fact = evidence.get(run.finishEventId);
    const caseId = fact?.canonical_id || "test:" + (run.testId || run.testRunId);
    const time = iso(fact?.first_seen || run.finishEventAt || run.firstSeenAt || run.finishDate);
    const edit = actions.get(run.finishEventId);
    const corrected = edit?.action === "correct" && !edit.undone_at;
    return { ...run, caseId, repair:Boolean(fact?.repair_history),firstObservedAt: time, caseRevision: hash([caseId,run.finishEventId,run.rowFingerprint,
      run.queueStatus,run.latestActionId,fact?.changed_at]),
      caseReason: corrected ? "Reviewer corrected the match." : fact?.repair_history ? "Historical evidence rechecked." : "",
      caseResolutionId: corrected ? edit.resolution_id : "",
      firstConfirmedAt: run.queueStatus === "confirmed_finished" ? iso(fact?.first_confirmed || run.finishDate || time) : "" };
  });
  const byId = new Map(events.map(e => [e.eventId,e]));
  for (const origin of buildUnregisteredRuns(events,candidates)) {
    let run = classifyUnlinked(origin,byId.get(origin.finishEventId),candidates,channels);
    const action = actions.get(run.finishEventId);
    if (action?.undone_at) run.caseRevision = hash([run.caseRevision,action.undone_at]);
    if (action && !action.undone_at) {
      run = applyDecision(run,action);
      if (!run) continue;
    } else {
      const job = jobs.get(run.finishEventId + ":" + run.caseRevision);
      if (job?.status === "verified") {
        run = { ...run, recommendation: null, queueStatus: "confirmed_finished", verificationStatus: "verified",
          caseReason: "Verified on the Studio test page.", firstConfirmedAt: iso(job.completed_at),
          videoId: job.video_id, studioUrl: studioVideoLink(job.video_id),
          startDate: job.evidence.startDate, finishDate: job.evidence.finishDate,
          testType: job.evidence.testType || run.testType, caseRevision: hash([run.caseRevision,job.job_id]) };
      } else if (run.verificationStatus === "pending" && (Date.now() >= verificationRefreshAt(run) ||
          (Number(job?.attempts) >= 2 && job?.status !== "pending"))) run.verificationStatus = "unresolved";
    }
    result.push(run);
  }
  Object.defineProperties(result,{ reviewedReplays:{value:base.reviewedReplays}, revision:{value:base.revision || Date.now()} });
  return result;
}

// A Neon HTTP batch cannot hold a snapshot across the conditional reads.
// Retry a concurrent change rather than returning a half-linked event twice.
export async function listInbox(status, options = {}) {
  await ensureSchema();
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await queueStamp();
    const runs = await snapshot(status,options);
    if (before === await queueStamp()) return runs;
  }
  throw Object.assign(new Error("The inbox changed during refresh. Retry in a moment."), {status:503});
}
