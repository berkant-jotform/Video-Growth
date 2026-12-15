import { canonicalChannelName } from "./channels.mjs";

const MAX_AGE = 3 * 3600000;
const str = v => typeof v === "string" ? v.slice(0, 160) : "";
const count = v => Number.isSafeInteger(v) && v > 0 ? v : 0;
const key = name => /^UC[\w-]{10,}$/.test(name) ? name : canonicalChannelName(name || "").trim().toLowerCase();

export function sanitizeReceipts(scan, now) {
  if (!Array.isArray(scan?.receipts) || scan.cancelled || ["cancelled", "failed"].includes(scan.status)) return [];
  return scan.receipts.slice(0,100).filter(r => {
    const time = Date.parse(str(r?.checkedAt));
    return str(r?.channel).trim() && Number.isFinite(time) &&
      (now === undefined || (time <= now + 60000 && time > now - MAX_AGE));
  }).map(r => {
    const expected = str(r.expectedChannelId);
    const observed = str(r.observedChannelId);
    const verified = Boolean(expected && expected === r.expectedChannelId && expected === r.observedChannelId &&
      r.readVerified === true && !r.identityConflict && !r.cancelled && str(r.scanId) &&
      (!scan.jobId || r.jobId === scan.jobId) && (!r.scope?.testType || ["title","thumbnail","all"].includes(r.scope.testType)) &&
      (!scan.scanId || r.scanId === scan.scanId) && ["empty","rows","accessibility"].includes(r.readMethod));
    const accounted = count(r.accepted) + count(r.duplicate) + count(r.ignored);
    const countsValid = [r.candidates, r.accepted, r.duplicate, r.ignored].every(n =>
      n === undefined || (Number.isSafeInteger(n) && n >= 0));
    const committed = verified && r.committed === true && r.status === "checked" && !r.deferred && !r.queued &&
      !r.error && !r.truncated && countsValid && count(r.candidates) === accounted;
    return {
      channel: str(r.channel), expectedChannelId: expected, observedChannelId: observed,
      checkedAt: new Date(r.checkedAt).toISOString(), scanId: str(r.scanId), jobId: str(r.jobId),
      readMethod: str(r.readMethod), readVerified: verified, committed,
      status: committed ? "checked" : r.status === "missing" ? "missing" : "partial",
      error: str(r.error), accepted: count(r.accepted), deferred: count(r.deferred),
      duplicate: count(r.duplicate), ignored: count(r.ignored), candidates: count(r.candidates),
      scope: {testType: ["title","thumbnail"].includes(r.scope?.testType) ? r.scope.testType : "all"}
    };
  });
}

// Use the same receipt contract when committing a job and when reading older jobs.
export function jobCoverage(job, now = Date.now()) {
  const result = job.result || job;
  const raw = result.coverage || result.receipts;
  const scanId = result.scanId || (!job.result && raw?.[0]?.scanId);
  const requested = new Set((Array.isArray(job.channels) ? job.channels : []).map(key));
  const ids = new Set();
  const names = new Set();
  const earliest = Date.parse(job.requestedAt);
  const latest = Date.parse(job.completedAt);
  const coverage = sanitizeReceipts({ scanId, jobId: job.jobId, receipts: raw }, now).map(r => {
    const time = Date.parse(r.checkedAt);
    const name = key(r.channel);
    if (!r.committed || !scanId || time < earliest - 5000 || time > latest + 60000 ||
        (requested.size && !requested.has(name)) || ids.has(r.expectedChannelId) || names.has(name) ||
        (job.testType && r.scope.testType !== "all" && r.scope.testType !== job.testType)) {
      return { ...r, committed: false, status: r.status === "missing" ? "missing" : "partial" };
    }
    ids.add(r.expectedChannelId);
    names.add(name);
    return r;
  });
  const total = Math.max(requested.size, Array.isArray(raw) ? raw.length : 0);
  const pending = Boolean(result.totals?.queued || result.totals?.deferred);
  const complete = total > 0 && names.size === total && !pending && !result.truncated && !job.error;
  return { coverage, total, checked: names.size, pending, complete };
}

// A scoped scan must not erase another channel's proof or renew its timestamp.
export function coverageReceipts(devices = [], now = Date.now()) {
  const latest = new Map();
  for (const device of devices) {
    if (!device.active) continue;
    const scan = device.payload?.lastStudioScan;
    const rows = Object.values(device.payload?.channelReceipts || {}).filter(r =>
      !scan?.scanId || r?.scanId !== scan.scanId || !["failed", "cancelled"].includes(scan.status) && !scan.cancelled);
    for (const r of sanitizeReceipts({ receipts: rows }, now).concat(sanitizeReceipts(scan, now))) {
      const time = Date.parse(r.checkedAt);
      const id = r.expectedChannelId || key(r.channel);
      const previous = latest.get(id);
      if (!id || time < previous?.time || (time === previous?.time && r.committed)) continue;
      latest.set(id, {...r, time, actorName: device.actorName, lastSeenAt: r.checkedAt});
    }
  }
  return [...latest.values()];
}

export function channelProof(receipts, name, channelId = "", type = "all") {
  const matching = receipts.filter(r => channelId ? r.expectedChannelId === channelId : key(name) && key(r.channel) === key(name));
  if (matching.length !== 1) return null;
  const r = matching[0];
  if (r.scope?.testType && r.scope.testType !== "all" && r.scope.testType !== type) {
    return {...r, committed: false, error: "Only " + r.scope.testType + " tests checked"};
  }
  return r;
}
