import crypto from "node:crypto";
import { finishEventHash } from "./finish-events.mjs";
import { explicitFinishEventTestType } from "./result-semantics.mjs";

export { explicitFinishEventTestType };

export function appManagedRunIdentity(event = {}) {
  const testType = inferFinishEventTestType(event);
  const eventHash = finishEventHash(event);
  const identity = ["studio", eventHash, testType].join("|");
  const hash = crypto.createHash("sha1").update(identity).digest("hex");
  return {
    testRunId: `app_${hash.slice(0, 20)}`,
    identity,
    identityHash: hash,
    eventHash,
    testType,
    unregistered: true
  };
}

export function inferFinishEventTestType(event = {}) {
  return explicitFinishEventTestType(event) || "unknown";
}

// Registry rows have no authoritative dates. Require shared evidence; video,
// title, and type alone cannot distinguish a repeat observation from a retest.
export function appManagedDecisionKey(record = {}) {
  const evidence = record.eventHash || record.eventId || "";
  const channel = record.youtubeChannelId || record.channelId || record.channel || "";
  const video = record.videoId || record.videoTitle || "";
  if (!evidence || !video) return "";
  return JSON.stringify([evidence, channel, video, inferFinishEventTestType(record)]);
}

export function sameAppManagedDecisionIdentity(left = {}, right = {}) {
  const key = appManagedDecisionKey(left);
  return Boolean(key && key === appManagedDecisionKey(right));
}
