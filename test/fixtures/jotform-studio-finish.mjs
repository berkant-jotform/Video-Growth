import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { reviewSession } from "../../lib/review-session.mjs";

// Only replace route boundaries. Keep connector parsing, persistence, queue
// projection, Review and both decision paths on the postgres.test.mjs client.
async function localRoutes() {
  const stubs = new Map([
    ["@/lib/connector-auth.js", "export const requireConnector = async () => ({youtubeApiKey:''})"],
    ["@/lib/auth.js", "export const requireSession = async () => ({actorName:'Fixture reviewer'})"],
    ["@/lib/config.js", "export const getAppConfig = async () => ({youtubeApiKey:''})"],
    ["@/lib/youtube.js", "export const fetchYouTubeVideoMetadata = async () => ({})"]
  ]);
  const hooks = registerHooks({ resolve(spec, context, next) {
    if (context.parentURL?.endsWith("?jotform-fixture") && stubs.has(spec)) {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(stubs.get(spec)) };
    }
    return next(spec === "next/server" ? "next/server.js" : spec, context);
  } });
  try {
    const { POST: ingest } = await import("../../app/api/connector/events/route.js?jotform-fixture");
    const { GET: queue } = await import("../../app/api/queue/route.js?jotform-fixture");
    const { POST: complete } = await import("../../app/api/actions/complete/route.js?jotform-fixture");
    return { ingest, queue, complete };
  } finally {
    hooks.deregister();
  }
}

async function call(handler, body) {
  const response = await handler(new Request("http://fixture.invalid/", body && {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  }));
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  assert.equal(result.ok, true);
  return result;
}

export async function checkJotformStudioFinish(repo, sql) {
  assert.equal(process.env.DATABASE_URL, "memory-only");
  assert.equal(typeof sql, "function");
  assert.equal(sql, globalThis.pgTestClient);
  const { ingest, queue, complete } = await localRoutes();
  const channel = "Jotform";
  const channelId = "UC0123456789012345678901";
  for (const [title, videoId, explicitTestType] of [
    ["JotformSign", "", ""],
    ["How to route custom approval forms", "JfReview123", ""],
    ["How to build a travel form", "JfReview456", "title"],
    ["How to collect event feedback", "JfReview789", "thumbnail"]
  ]) {
    const event = {
      channel, channelId, videoId, explicitTestType, notificationId: "native:fixture-" + title,
      source: "notification_row", observedAt: "2026-12-14T10:00:00Z", notificationAge: "1 day ago",
      rawText: `A/B test performed well for all ${title}: Results with very similar performance.`
    };
    const deliver = async input => (await call(ingest, { events: [input] })).results[0];
    const first = await deliver(event);
    assert.ok(first.eventId);
    assert.equal(first.processingStatus, videoId ? "matched" : "unmatched");
    const id = videoId ? first.testRunId : "finish_event:" + first.eventId;
    // Check the signal as well as its key: a replay can create a new ID.
    const target = run => run.testRunId === id || (run.channel === channel && run.videoTitle === title);
    const scope = { channel, testType: explicitTestType || "unknown" };
    const { runs } = await call(queue);
    const matches = runs.filter(target);
    assert.equal(matches.length, 1);
    const [run] = matches;
    assert.equal(run.testRunId, id);
    assert.equal(run.sourceKind, videoId ? "app_registry" : "studio_signal");
    assert.equal(run.videoId, videoId);
    assert.equal(run.videoTitle, title);
    assert.equal(run.queueStatus, "confirmed_finished");
    assert.equal(run.result, "performed_same");
    assert.equal(Boolean(run.unregistered), !videoId);
    assert.deepEqual(reviewSession(runs, {channel, testType:"all"}, [], []).queue.filter(target), [run]);
    assert.deepEqual(reviewSession(runs, scope, [], []).queue.filter(target), [run]);
    assert.ok(!reviewSession(runs, { channel: "Sign" }, [], []).queue.some(target));

    const choice = { testRunId: id, action: "PERFORMED_SIMILARLY", operationId: event.notificationId };
    const receipt = await call(complete, choice);
    const decisionId = videoId ? receipt.actionId : receipt.resolutionId;
    assert.ok(decisionId && receipt.undoToken);
    assert.equal(receipt.conflict, false);
    assert.equal((await call(complete, choice)).duplicate, true);
    const assertClosed = async () => {
      const { runs } = await call(queue);
      assert.ok(!runs.some(target));
      const review = reviewSession(runs, scope, [], [run]);
      assert.ok(!review.queue.some(target));
      assert.equal(review.handled, 1);
    };
    await assertClosed();
    const repeat = await deliver({ ...event, observedAt: "2026-12-15T10:00:00Z", notificationAge: "2 days ago" });
    assert.equal(repeat.processingStatus, "duplicate");
    assert.equal(repeat.eventId, first.eventId);
    await assertClosed();
    const history = (await repo.listHistory()).filter(target);
    assert.equal(history.length, 1);
    assert.equal(history[0].currentActionId, decisionId);
    assert.equal(history[0].action.action, "NO_CLEAR");
    assert.equal(history[0].action.note, "Review reason: Performed similarly");
    assert.equal(history[0].action.actorName, "Fixture reviewer");
    const links = await sql`SELECT tr.source_kind FROM finish_events fe
      LEFT JOIN test_runs tr ON tr.test_run_id = fe.test_run_id
      WHERE fe.payload->>'notificationId' = ${event.notificationId}`;
    assert.deepEqual(links, [{ source_kind: videoId ? "app_registry" : null }]);
  }
}
