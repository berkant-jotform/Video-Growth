import { ChevronDown } from "lucide-react";
import { evidenceTiming, finishEvidence } from "@/lib/finish-evidence.mjs";

export default function FinishEvidence({ run, compact = false }) {
  const { facts, reason, quote, warning } = finishEvidence(run);
  const rows = compact ? facts : [...facts, ...evidenceTiming(run)];
  return (
    <details className={`finish-evidence${warning ? " is-disputed" : ""}`} open={!compact || undefined}>
      <summary>
        <strong>{run.queueStatus === "possible_finish" ? "Why this signal?" : "Why this result?"}</strong>
        <ChevronDown size={16} aria-hidden="true" />
        <span>{reason}</span>
      </summary>
      <div className="evidence-body">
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
