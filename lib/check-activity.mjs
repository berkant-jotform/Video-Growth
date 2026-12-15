import { jobCoverage, sanitizeReceipts } from "./channel-receipts.mjs";

const minute = 60000;
const num = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const list = v => Array.isArray(v) ? v : [];
const clean = v => String(v || "").replace(/[\x00-\x1F]/g," ").trim().slice(0,120);
const channels = v => list(v).map(clean).filter(Boolean).slice(0,30);
const type = t => ["title","thumbnail"].includes(t) ? t : "all";

export function staleScan(scan, now = Date.now()) {
  const start = Date.parse(scan?.startedAt);
  const update = Date.parse(scan?.progress?.updatedAt);
  const since = now - (Number.isFinite(update) ? update : start);
  return scan?.status === "running" && (scan.progress?.stage === "cancel_requested"
    ? since >= 30000 : now - start >= 12 * minute && since >= 5 * minute);
}

// Only expose predefined instructions. Provider errors can contain URLs,
// tokens, SQL and unrelated account details that should never reach a log export.
export function scanAdvice(messages) {
  const rules = [
    [/thumbnail tab .*missing (start date|video ID)/i, "Thumbnail row missing its identity", "Add the video ID and start date before comparing images. See scan details for the tab and row.", "/settings"],
    [/old and new thumbnail periods/i, "Separate thumbnail periods", "This tab compares different time periods. Use one start and end per A/B test, or mark a comparison-only tab as ignored.", "/settings"],
    [/variant counts and watch-time shares/i, "Test type missing", "Add Title A and Title B or Thumbnail A and Thumbnail B headers. Counts and percentages alone cannot identify the test.", "/settings"],
    [/embedded images|public thumbnail|thumbnail rows skipped/i, "Variant images incomplete", "Check the video ID, start date and embedded images in the same row. For private tabs, upload an XLSX snapshot.", "/uploads"],
    [/linked workbook|not publicly readable|sheet.*(permission|access denied|\b40[13]\b)/i, "Source access denied", "Check the linked workbook and the configured reader's access. Restore access, then refresh the affected source.", "/settings"],
    [/blob|preview|thumbnail image|xlsx|workbook is larger/i, "Preview or workbook issue", "Check thumbnail storage or upload a smaller active-tab snapshot. Rebuild previews after fixing the source.", "/uploads"],
    [/quota|youtube api|metadata|\b429\b/i, "YouTube data incomplete", "Check the API key and quota. Retry after any rate limit clears.", "/settings"],
    [/missing source rows|header|yearless|tab |sheet|spreadsheet|cached rows/i, "Sheet needs attention", "Check active tabs, A/B headers and dates. Run a full refresh after correcting the source.", "/settings"],
    [/ambiguous|identity|duplicate|conflict/i, "Uncertain test identity", "Compare the video ID, test type and dates before correcting duplicate rows.", "/history"],
    [/abandoned|interrupted|replaced|timed? ?out|network|fetch failed/i, "Check interrupted", "Check the connection, then retry the original scope. Saved results may be incomplete.", ""]
  ];
  const matched = new Map();
  for (const message of list(messages)) {
    const yearless = String(message).match(/^(\d{1,6}) active legacy yearless-date rows?\b/i);
    const missing = String(message).match(/^(\d{1,6}) missing source rows?\b/i);
    if (yearless || missing) {
      const count = Number((yearless || missing)[1]);
      const title = yearless ? `${count} older ${count === 1 ? "date has" : "dates have"} no reliable year` :
        `${count} saved ${count === 1 ? "row was" : "rows were"} not found again`;
      matched.set(title, { title, kind: yearless ? "yearless" : "missingRows", href: yearless ? "/history" : "/settings", fix: yearless ?
        "No matching dated copy was found. The original record was kept. Check Studio or History for the date; no sheet edit is required." :
        "These earlier rows may have moved or been removed. Nothing was deleted. Check the affected tabs in Settings if the change was unexpected. These are not missed Studio finishes." });
      continue;
    }
    const rule = rules.find(([pattern]) => pattern.test(String(message)));
    const [,title,fix,href] = rule || [null,"Scan needs attention","Review scan tools. If this recurs, share the check reference with the team.",""];
    matched.set(title, {title,fix,href});
  }
  return [...matched.values()];
}

export function refreshWarning(messages) {
  const issues = scanAdvice(messages);
  if (!issues.length) return "";
  const extra = issues.length - 2;
  return "Queue updated: " + issues.slice(0,2).map(issue => issue.title).join(" · ") +
    (extra > 0 ? " · " + extra + " more" : "") + ". See Activity for details.";
}

export function scanEntry(scan, now = Date.now()) {
  const counts = scan.progress?.counts || {};
  const scope = counts.scope;
  const warnings = list(scan.warnings);
  const state = staleScan(scan,now) ? "interrupted" : scan.status === "ok"
    ? warnings.length ? "partial" : "complete" : scan.status;
  const issues = scanAdvice([...warnings, ...(state === "failed" ? [scan.summary?.error] :
    state === "interrupted" ? ["interrupted"] : [])]);
  // Only structured tab labels/counts from this scan, never provider error text.
  for (const issue of issues) {
    const dates = issue.kind === "yearless";
    if (!dates && issue.kind !== "missingRows") continue;
    issue.sources = list(dates ? counts.dateExamples : counts.missingByTab)
      .filter(pair => Array.isArray(pair) && typeof pair[0] === "string" && num(pair[1]))
      .slice(0,10).map(([name,n]) => clean(name) + (dates ? " · row " + n : " · " + n));
  }
  const facts = [];
  if (Number.isInteger(counts.titleRows)) facts.push(num(counts.titleRows)+" title rows read");
  if (Number.isInteger(counts.thumbnailRows)) facts.push(num(counts.thumbnailRows)+" thumbnail rows read");
  if (Number.isInteger(counts.savedRows)) facts.push(num(counts.savedRows)+" rows saved in scope");
  if (Number.isInteger(scan.summary?.newlyFinished)) facts.push(num(scan.summary.newlyFinished)+" new confirmations during queue refresh (all channels)");
  if (counts.rematchedSignals) facts.push(num(counts.rematchedSignals)+" signals linked");
  if (counts.consolidatedManagedRuns) facts.push(num(counts.consolidatedManagedRuns)+" repeat notifications linked");
  if (counts.thumbnailSets || counts.thumbnailMissingSets) {
    facts.push(num(counts.thumbnailSets)+" of "+(num(counts.thumbnailSets)+num(counts.thumbnailMissingSets))+" open thumbnail sets available");
    if (Number.isInteger(counts.thumbnailCompared)) facts.push(num(counts.thumbnailCompared)+" compared");
  }
  const slow = Object.entries(counts.timings || {}).filter(([key,ms]) =>
    key !== "total" && /^[a-z_]{1,40}$/.test(key) && Number.isFinite(ms) && ms > 0).sort((a,b)=>b[1]-a[1])[0];
  if (slow) facts.push("Longest: "+slow[0].replaceAll("_"," ")+" ("+(slow[1]/1000).toFixed(1)+"s)");
  return {id:scan.scanId, kind:scan.actorName === "vercel-cron" ? "Daily refresh" : "Sheets & YouTube",
    at:scan.startedAt, end:scan.completedAt, state, actor:clean(scan.actorName),
    channels:channels(scope?.channels), type:type(scope?.testType), knownScope:Boolean(scope),
    facts, issues, percent:num(scan.progress?.percent)};
}

export function studioEntry(job) {
  const passive = Boolean(job.passive);
  const at = job.requestedAt;
  const time = Date.parse(job.completedAt || at);
  // Validate historical proof at completion; it is not proof of coverage now.
  const proof = passive ? null : jobCoverage(job,time);
  const rows = passive ? sanitizeReceipts({receipts:job.receipts},time) : proof.coverage;
  const verified = rows.filter(r => r.committed);
  const total = passive ? rows.length : proof.total;
  const names = passive ? channels(rows.map(r=>r.channel)) : channels(job.channels);
  const pending = rows.reduce((sum,r)=>sum+r.deferred,0);
  const facts = [];
  const issues = [];
  const terminal = ["completed","partial"].includes(job.status);
  const complete = passive ? total > 0 && verified.length === total : proof.complete;
  const state = terminal ? (job.status === "completed" && complete ? "complete" : "partial") : job.status;
  if (terminal) {
    facts.push(verified.length+" of "+total+" channels verified");
    if (rows.length) facts.push(rows.reduce((n,r)=>n+r.accepted,0)+" new signals saved", rows.reduce((n,r)=>n+r.duplicate,0)+" notifications already recorded");
    if (pending) facts.push(pending+" waiting to send");
  }
  if (["failed","partial"].includes(state)) {
    const missing = names.filter(name=>!verified.some(r=>r.channel===name));
    const delivery = pending || proof?.pending;
    issues.push({title:delivery ? "Delivery pending" : "Studio not verified",
      fix:delivery ? "Keep Chrome online for automatic retries. Check the extension connection if the count persists."
      : "Check the installed version, sign in to the correct Studio channel and retry. This is not a confirmed empty bell.",
      href:"/extension", channels:missing});
  }
  return {id:job.jobId,kind:passive?"Background Studio":"Studio check",at,end:job.completedAt,
    state,actor:clean(job.requestedBy),channels:names,type:type(passive?rows[0]?.scope?.testType:job.testType),
    knownScope:true,facts,issues,percent:num(job.progress?.percent)};
}
