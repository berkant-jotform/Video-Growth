import { CheckCheck, ExternalLink } from "lucide-react";

function dateLabel(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return "";
  return new Date(value).toLocaleDateString("en-US", {
    timeZone: "Europe/Istanbul", month: "short", day: "numeric", year: "numeric"
  });
}

function Attempt({ test, currentTitle }) {
  const { decision, variants, sheetDone, sheetLabel, startDate, finishDate } = test;
  const type = test.testType === "title" ? "Title" : test.testType === "thumbnail" ? "Thumbnail" : "Test";
  const hasShares = variants.some(v => v.percent);
  const titleMatch = currentTitle && variants.find(v => v.title && v.title.trim() === currentTitle.trim());
  return <section className="fc-record">
    <header><strong>{type}</strong>{test.bestFit && <b>Likely match</b>}
      <span>{test.sheetName}{test.rowNumber ? " · Row " + test.rowNumber : ""}</span>
    </header>
    <p>{startDate ? dateLabel(startDate) : "Start unknown"} to {finishDate ? dateLabel(finishDate) : "end unknown"}</p>
    <dl>
      <div><dt>Sheet</dt><dd>{sheetDone && "Done · "}{sheetLabel}</dd></div>
      <div><dt>App decision</dt><dd>{decision ?
        [decision.label, decision.actor, dateLabel(decision.at)].filter(Boolean).join(" · ") : "None recorded"}</dd></div>
      {hasShares && <div><dt>Watch time</dt><dd>{variants.filter(v => v.percent).map(v => v.key + " " + v.percent).join(" · ")}</dd></div>}
    </dl>
    {test.testType === "title" && variants.some(v => v.title) &&
      <details><summary>Title options{titleMatch ? " · Current title matches " + titleMatch.key : ""}</summary>
        {variants.filter(v => v.title).map(v => <p key={v.key}><b>{v.key}</b> {v.title}</p>)}
      </details>}
    {test.problems.map(text => <p className="fc-disagreement" key={text}>{text}</p>)}
  </section>;
}

export default function CaseHistory({ run }) {
  const advice = run.recommendation;
  if (!advice || run.queueStatus !== "possible_finish") return null;
  const { from, until, estimated, studioResult, currentTitle, action, reason } = advice;
  const handled = action === "Already handled";
  const Icon = handled ? CheckCheck : ExternalLink;
  return <section className="fc-comparison" aria-label="Previous tests and recommendation">
    <div className="fc-reason" data-handled={handled}>
      <strong><Icon size={16}/>Suggested: {action}</strong>
      <p>{reason}</p>
    </div>
    <dl>
      <div><dt>Studio result</dt><dd>{studioResult || "Not specified"}</dd></div>
      {from && <div><dt>{estimated ? "Estimated finish" : "Studio date"}</dt>
        <dd>{dateLabel(from)}{from !== until && " to " + dateLabel(until)}</dd></div>}
      {currentTitle && <div><dt>Current title</dt><dd>{currentTitle}</dd></div>}
    </dl>
    {run.candidateRanges.map((test, index) => <Attempt key={index} test={test} currentTitle={currentTitle}/>)}
    {run.candidateRanges.length > 0 && <small>Watch-time shares and the current title do not establish a winner.</small>}
  </section>;
}
