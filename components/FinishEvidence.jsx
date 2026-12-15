import { ChevronDown } from "lucide-react";
import { evidenceTiming, finishEvidence } from "@/lib/finish-evidence.mjs";

export default function FinishEvidence({ run, compact = false, expandedFacts = false, children }) {
  const { facts, reason, quote, warning } = finishEvidence(run);
  const possible = run.queueStatus === "possible_finish";
  const rows = compact && !possible && !expandedFacts ? facts : [...facts, ...evidenceTiming(run)];
  if (possible) {
    rows.push(["Video ID", run.uncertainVideo ? "Unverified" : run.videoId || run.verificationVideoId || "Unknown"],
      ["Test type", run.testType === "title" ? "Title" : run.testType === "thumbnail" ? "Thumbnail" : "Not specified"],
      ["Verification", run.verificationStatus || "Not verified"]);
    if (run.firstObservedAt && !rows.some(([label]) => label === "Observed by detector")) {
      rows.push(["First seen", new Date(run.firstObservedAt).toLocaleDateString("en-US", {timeZone:"Europe/Istanbul"})]);
    }
    if (run.duplicateCount) rows.push(["Merged copies", run.duplicateCount + 1]);
    if (!run.notificationOnly) rows.push(["Extension", run.connectorCovered ? "Watching" : "Not watching"]);
  }
  return (
    <details className={`finish-evidence${warning ? " is-disputed" : ""}`} open={!compact || undefined}>
      <summary>
        <strong>{possible ? "Source and verification" : "Why this result?"}</strong>
        <ChevronDown size={16} aria-hidden="true" />
        {!possible && !expandedFacts && <span>{reason}</span>}
      </summary>
      <div className="evidence-body">
        {expandedFacts && <p>{reason}</p>}
        {children}
        {possible && <p>{run.caseReason || reason}</p>}
        <dl>
          {rows.map(([label, value]) => (
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
        {!run.recommendation && run.candidateRanges?.length > 0 && <div className="fc-alternatives">
          <strong>Possible matches</strong>
          {run.candidateRanges.map((row, index) => <div key={index} className="fc-attempt">
            <b>{row.testType === "title" ? "Title" : row.testType === "thumbnail" ? "Thumbnail" : "Test"} {index + 1}</b>
            <span>{row.startDate ? "Started " + row.startDate : "Start not recorded"}</span>
            <span>{row.finishDate ? "Ended " + row.finishDate : "End not recorded"}</span>
            {row.closed && <em>Previously closed</em>}
          </div>)}
        </div>}
        {quote ? (
          <figure>
            <figcaption>{run.evidenceDisputed ? "One of the conflicting reports" : "Source text"}</figcaption>
            <blockquote>{quote}</blockquote>
          </figure>
        ) : null}
      </div>
    </details>
  );
}
