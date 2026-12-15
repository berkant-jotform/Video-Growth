import { reviewType } from "./review-session.mjs";

export const CASE_ACTIONS = {
  already_handled: "Already handled",
  new_test: "New test",
  still_running: "Still running",
  correct: "Correct match"
};

export function caseSaveNotice(run, action, changes, updated) {
  if (!Array.isArray(updated)) return "Change saved. Reload the queue to see the current case.";
  const current = updated.find(item => item.caseId === run.caseId);
  if (action === "new_test") {
    return current?.queueStatus === "confirmed_finished" && current.testRunId
      ? "Separate test confirmed. Its outcome still needs a decision."
      : "Change saved, but the separate test is not visible as confirmed. Check History.";
  }
  if (action === "correct" && changes?.testRunId && current?.testRunId !== changes.testRunId) {
    return "Correction saved, but the selected attempt is not reflected in the queue. Check History before recording an outcome.";
  }
  return "";
}

export function caseOwner(run) {
  return {
    videoId: run.uncertainVideo ? "" : run.videoId || "",
    channel: run.channel || run.youtubeChannelTitle || "",
    testType: reviewType(run),
    testRunId: run.testRunId || ""
  };
}

export function eligibleAttempts(rows, videoId) {
  if (!Array.isArray(rows) || !/^[\w-]{11}$/.test(videoId)) return [];
  const ids = new Set();
  const choices = [];
  for (const row of rows) {
    if (row?.videoId !== videoId || row.uncertainVideo || !row.testRunId || row.status === "source_removed" ||
        row.unregistered || row.latestActionId || row.finishEventId || row.queueStatus === "confirmed_finished" ||
        (row.sourceTabMode && row.sourceTabMode !== "active")) continue;
    if (ids.has(row.testRunId)) throw new Error("Duplicate attempt IDs. Refresh the queue.");
    choices.push(row);
    ids.add(row.testRunId);
  }
  return choices;
}

export function caseCorrection(run, draft, attempts) {
  const videoId = typeof draft.videoId === "string" ? draft.videoId.trim() : "";
  const channel = typeof draft.channel === "string" ? draft.channel.trim() : "";
  const { testType, testRunId } = draft;
  if (!/^[\w-]{11}$/.test(videoId)) throw new Error("Enter an 11-character YouTube video ID.");
  if (!channel || channel.length > 120 || /^(all|unknown|unknown channel|unknown source)$/i.test(channel)) {
    throw new Error("Enter the channel name.");
  }
  if (!["title", "thumbnail", "unknown"].includes(testType)) throw new Error("Select a valid test type.");
  if (caseOwner(run).videoId && videoId !== run.videoId && !testRunId) {
    throw new Error("Select an undecided attempt for the new video.");
  }
  if (testRunId) {
    const target = eligibleAttempts(attempts, videoId).find(item => item.testRunId === testRunId);
    if (!target || caseOwner(target).channel !== channel || reviewType(target) !== testType ||
        (run.youtubeChannelId && target.youtubeChannelId && run.youtubeChannelId !== target.youtubeChannelId)) {
      throw new Error("The selected attempt does not match the proposed video, channel and type.");
    }
  }
  const old = caseOwner(run);
  if (videoId === old.videoId && channel === old.channel && testType === old.testType &&
      (!testRunId || testRunId === old.testRunId)) throw new Error("Choose a different match.");
  const note = draft.note?.trim();
  return { videoId, channel, testType, ...(testRunId && { testRunId }), ...(note && { note }) };
}

export async function resolveFinishCase(run, action, changes, retry, request = fetch) {
  if (!run.caseId || !Number.isSafeInteger(run.caseRevision) || run.caseRevision < 0 ||
      !Object.hasOwn(CASE_ACTIONS, action) || (action !== "correct" && run.queueStatus !== "possible_finish")) {
    throw new Error("Refresh the queue before resolving this case.");
  }
  const body = { ...(action === "correct" ? changes : {}), targetType: "case", targetId: run.caseId,
    action, expectedRevision: run.caseRevision };
  const signature = JSON.stringify(body);
  if (retry.current?.signature !== signature) retry.current = { signature, operationId: crypto.randomUUID() };
  const response = await request("/api/resolutions", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, operationId: retry.current.operationId }),
    signal: AbortSignal.timeout(30000)
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 409 || response.status === 404) {
    throw Object.assign(new Error("This case changed. Review the latest evidence before saving."), { stale: true });
  }
  if (response.status === 400) throw new Error("Check the video, channel and undecided attempt before retrying.");
  const receipt = data.resolution;
  if (!response.ok || !data.ok || !receipt || typeof receipt !== "object" || !data.resolutionId || !data.undoToken ||
      (receipt.targetType && receipt.targetType !== "case") ||
      (receipt.resolutionId && receipt.resolutionId !== data.resolutionId) ||
      (receipt.targetId && receipt.targetId !== run.caseId) || (receipt.caseId && receipt.caseId !== run.caseId) ||
      (receipt.action && receipt.action.toLowerCase() !== action)) {
    throw new Error("Could not verify this change. Check History before retrying.");
  }
  retry.current = null;
  return { resolutionId: data.resolutionId, undoToken: data.undoToken, action, label: CASE_ACTIONS[action] };
}
