import { ChevronDown } from "lucide-react";
import { evidenceTiming, finishEvidence } from "@/lib/finish-evidence.mjs";

export default function FinishEvidence({ run, compact = false }) {
  const { facts, reason, quote, warning } = finishEvidence(run);
  const rows = compact ? facts : [...facts, ...evidenceTiming(run)];
  return (
    <details className={`finish-evidence${warning ? " is-disputed" : ""}`} open={!compact || undefined}>
      <summary>
        <strong>Why this result?</strong>
        <ChevronDown size={16} aria-hidden="true" />
        <span>{reason}</span>
      </summary>
      <div className="evidence-body">
        <dl>
          {rows.map(([label, value]) => (
            <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
          ))}
        </dl>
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
