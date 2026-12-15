import { eventOccurrenceWindow } from "./finish-events.mjs";
import { sanitizeReceipts } from "./channel-receipts.mjs";

export const AUDIT_DAYS = 21;
const HOUR = 3600000;
export const GRACE_MS = 2 * HOUR;
const AGE = /^(?:\d{1,4} (?:second|minute|hour|day|week|month|year)s? ago|just now|today|yesterday)$/i;
const OUTCOME = [
  ["won", /^A\/B test won (.{1,200}):\s*We updated your video to use the winner$/i],
  ["same", /^A\/B test performed well for all (.{1,200}):\s*Results? with very similar performance$/i],
  ["tie", /^A\/B test inconclusive (.{1,200}):\s*The test completed with no winner$/i],
  ["low", /^A\/B test inconclusive (.{1,200}):\s*Not enough (?:views|impressions|data|traffic) to (?:declare|determine) a winner$/i]
];

// Independent of the production title matcher. Keep only the title and
// outcome of a complete, whitelisted sentence, never arbitrary panel text.
function parseSentence(value) {
  if (typeof value !== "string" || value.length > 700) return null;
  const text = value.normalize("NFKC").replace(/\s+/g," ").trim()
    .replace(/^(?:new notification[.:]?\s*)?(?:(?:title|thumbnail) )?/i, "")
    .replace(/[.!,\s]*(?:\d+ \w+ ago|just now|today|yesterday)?$/i, "");
  for (const [outcome,pattern] of OUTCOME) {
    const title = text.match(pattern)?.[1]?.trim();
    if (title && !/A\/B test|new notification|https?:\/\/|\S+@\S+\.\S+|[\u0000-\u001f]/i.test(title)) return {title,outcome};
  }
  return null;
}

export function auditSamples(scan, now = Date.now()) {
  if (!scan?.scanId || typeof scan.scanId !== "string" || scan.scanId.length > 160 ||
      scan.scope?.testType !== "all" || !Array.isArray(scan.witnesses)) return [];
  const receipts = sanitizeReceipts(scan,now);
  let remaining = 200;
  const samples = [];
  for (const r of receipts) {
    const id = r.expectedChannelId;
    if (!/^UC[\w-]{10,}$/.test(id) || r.scope.testType !== "all" || r.scanId !== scan.scanId ||
        (scan.jobId && r.jobId !== scan.jobId) ||
        receipts.filter(x=>x.expectedChannelId === id).length !== 1) continue;
    const rows = scan.witnesses.slice(0,100).filter(w=>w?.channelId === id);
    const conflict = scan.receipts.some(x=>x?.expectedChannelId === id && (x.identityConflict || x.cancelled));
    const witness = !conflict && rows.length === 1 && r.observedChannelId === id ? rows[0] : null;
    const readable = witness?.readable === true && Array.isArray(witness.items);
    const items = [];
    if (readable) {
      for (const item of witness.items.slice(0,Math.min(60,remaining))) {
        const parsed = parseSentence(item?.text);
        if (!parsed) continue;
        items.push({...parsed,age: typeof item.age === "string" && AGE.test(item.age) ? item.age : ""});
        remaining--;
      }
    }
    // Identity and the secondary sample can be valid even when the primary
    // parser marked the bell unread. Retain that mismatch, never certify it.
    const verified = readable && !scan.truncated && !witness.truncated &&
      items.length === witness.items.length && r.committed;
    samples.push({id,channel:r.channel,at:r.checkedAt,readable,verified,items});
  }
  return samples;
}

const counts = () => ({seen:0,linked:0,unlinked:0,excluded:0,uncertain:0,pending:0,missing:0,
  newlyLinked:0,previouslyLinked:0,lateArrivals:0});
const key = item => item.outcome + ":" + item.title.toLowerCase();
function timing(row) {
  const range = eventOccurrenceWindow(row);
  return range.earliest ? {lo:Date.parse(range.earliest),hi:Date.parse(range.latest)} : null;
}
const overlaps = (a,b) => a && b && a.lo <= b.hi + 60000 && b.lo <= a.hi + 60000;

function groupObservations(samples) {
  const groups = new Map();
  for (const sample of samples) {
    for (const item of sample.items) {
      const time = timing({observedAt:sample.at,notificationAge:item.age});
      const list = groups.get(key(item)) || [];
      const compatible = list.filter(g=>overlaps(g.time,time) || (!time && !g.time));
      if (compatible.length === 1) {
        const group = compatible[0];
        if (time) group.time = {lo:Math.max(group.time.lo,time.lo),hi:Math.min(group.time.hi,time.hi)};
      } else {
        list.push({...item,time,firstSeenAt:sample.at,ambiguous:compatible.length > 1});
      }
      groups.set(key(item),list);
    }
  }
  return [...groups.values()].flat();
}

function compare(group,events,now) {
  const candidates = events.filter(e=>e.key === key(group));
  const matches = candidates.filter(e=>overlaps(group.time,e.time));
  if (group.ambiguous || matches.some(e=>e.reused) ||
      new Set(matches.map(e=>e.test_id).filter(Boolean)).size > 1) return "uncertain";
  if (matches.some(e=>e.processing_status === "matched" && (e.test_id || e.test_run_id))) return "linked";
  if (matches.some(e=>["matched","unmatched"].includes(e.processing_status))) return "unlinked";
  if (matches.length) return "excluded";
  if (now - Date.parse(group.firstSeenAt) < GRACE_MS) return "pending";
  if (candidates.some(e=>!e.time || !group.time)) return "uncertain";
  return "missing";
}

export function compareAudit(window,samples=[],events=[],now=Date.now()) {
  const report = {state:"waiting",day:0,totalDays:AUDIT_DAYS,startedAt:null,endsAt:null,channels:[],totals:counts(),examples:[]};
  if (!window) return report;
  const start = +new Date(window.started_at);
  const end = +new Date(window.ends_at);
  const elapsed = Math.max(0,Math.min(now,end)-start);
  Object.assign(report,{startedAt:new Date(start).toISOString(),endsAt:new Date(end).toISOString(),
    day:Math.min(AUDIT_DAYS,1+Math.floor(elapsed/(24*HOUR))),
    state:now < end ? "running" : now < end + GRACE_MS ? "settling" : "complete"});
  const channels = new Map();
  for (const sample of samples) {
    const at = Date.parse(sample.at);
    if (at >= end || at < start-3*HOUR) continue;
    if (!channels.has(sample.id)) channels.set(sample.id,[]);
    channels.get(sample.id).push(sample);
  }
  const parsed = events.flatMap(event=>{
    const sentence = parseSentence(event.raw_text);
    return sentence ? [{...event,key:key(sentence),time:timing(event)}] : [];
  });
  for (const [id,reads] of channels) {
    reads.sort((a,b)=>Date.parse(a.at)-Date.parse(b.at));
    const channel = reads.at(-1).channel;
    const verified = reads.filter(r=>r.verified);
    const lastVerifiedAt = verified.at(-1)?.at || null;
    // Align slots with the actual hourly scheduler. Count a partial first
    // or current hour once; overlapping devices do not inflate coverage.
    const slot = at => Math.floor(Math.max(start,at) / HOUR);
    const expectedHours = slot(Math.min(now,end-1)) - slot(Math.min(now,Date.parse(reads[0].at))) + 1;
    const verifiedHours = new Set(verified.map(r=>slot(Math.min(now,Date.parse(r.at))))).size;
    const row = {channel,verifiedHours,expectedHours,lastVerifiedAt,
      stale:now < end && (!lastVerifiedAt || now-Date.parse(lastVerifiedAt) >= 3*HOUR),
      partial:reads.length-verified.length,...counts()};
    const groups = groupObservations(reads);
    const stored = parsed.filter(e=>e.channel_id === id);
    for (const e of stored) {
      e.reused = groups.filter(g=>key(g) === e.key && overlaps(g.time,e.time)).length > 1;
    }
    for (const group of groups) {
      const issue = compare(group,stored,now);
      row.seen++;
      row[issue]++;
      if (issue === "linked") {
        const created = Math.min(...stored.filter(e=>e.processing_status === "matched" &&
          key(group) === e.key && overlaps(group.time,e.time)).map(e=>+new Date(e.created_at)));
        if (created < start) row.previouslyLinked++;
        else if (Number.isFinite(created)) row.newlyLinked++;
        if (Number.isFinite(created) && created > Date.parse(group.firstSeenAt)+GRACE_MS) row.lateArrivals++;
      }
      if (["missing","uncertain","unlinked"].includes(issue)) {
        report.examples.push({channel,title:group.title,firstSeenAt:group.firstSeenAt,issue});
      }
    }
    for (const field of Object.keys(report.totals)) report.totals[field] += row[field];
    report.channels.push(row);
  }
  report.examples.sort((a,b)=>Number(b.issue==="missing")-Number(a.issue==="missing") ||
    Date.parse(b.firstSeenAt)-Date.parse(a.firstSeenAt));
  report.examples = report.examples.slice(0,12);
  return report;
}
