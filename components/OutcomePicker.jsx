import { BarChart3, Check, CircleMinus, Equal, Eye, MonitorPlay, Pin, RotateCcw, SkipForward } from "lucide-react";
import { displayInconclusiveReason } from "@/lib/result-semantics.mjs";
import { explicitOutcomeAction } from "@/lib/queue-status.mjs";
import { reviewActionLabel } from "@/lib/review-outcomes.mjs";
import { reviewOutcomeGuidance } from "@/lib/review-session.mjs";

const reasons = [
  ["INSUFFICIENT_VIEWS", "Views", Eye],
  ["INSUFFICIENT_IMPRESSIONS", "Impressions", MonitorPlay],
  ["INSUFFICIENT_DATA", "Data", BarChart3],
  ["INSUFFICIENT_TRAFFIC", "Traffic", BarChart3]
];
const results = [
  ["PERFORMED_SIMILARLY", "Performed similarly", Equal],
  ["NO_WINNER", "No clear winner", CircleMinus]
];
const decisions = [
  ["KEPT_CURRENT", "Kept current", Pin],
  ["RETEST_LATER", "Retest later", RotateCcw]
];
const additional = [
  ["NO_CLEAR", "No clear (unspecified)", CircleMinus],
  ["SKIP", "Skip", SkipForward]
];

// A report is a hint, not a selection. Never derive it from the larger share.
export function reportedOutcome(run) {
  if (!run || run.evidenceDisputed || run.queueStatus !== "confirmed_finished" ||
      !["studio_explicit", "sheet_explicit"].includes(run.resultEvidence)) return "";
  if (run.result === "performed_same") return "PERFORMED_SIMILARLY";
  if (run.result === "inconclusive") {
    const reason = displayInconclusiveReason(run).toUpperCase();
    return reasons.some(([value]) => value === reason) ? reason : "";
  }
  return explicitOutcomeAction(run);
}

export default function OutcomePicker({ value, onChange, disabled, run, variants, autoFocus = false }) {
  const reported = reportedOutcome(run);
  const guidance = reviewOutcomeGuidance(run, variants);
  const source = run?.resultEvidence === "studio_explicit" ? "Studio" : "Sheet";
  const extraSelected = additional.some(([id]) => id === value);
  const resultAlreadyKnown = run?.queueStatus === "confirmed_finished" && !run.evidenceDisputed &&
    run.resultEvidence === "studio_explicit" && ["inconclusive", "performed_same"].includes(run.result);
  const closureChoices = [
    group("Not enough", "short", reasons),
    group("No winner", "result", results),
    group("Follow-up", "decision", decisions)
  ];
  function group(name, tone, options) {
    return <div key={tone} className={"op-group op-" + tone} role="group" aria-label={name}>
      {tone !== "extra" && <span className="op-label">{name}</span>}
      <div className="op-row">
        {options.map(([id, label, Icon]) => {
          const selected = id === value;
          const text = tone === "short" ? "Not enough " + label.toLowerCase() : label;
          return <button type="button" className={"op-choice option-" + id.toLowerCase()} key={id}
            disabled={disabled} aria-pressed={selected} aria-label={text}
            autoFocus={autoFocus && selected} data-reported={id === reported}
            onClick={() => onChange(selected ? "" : id)}>
            {selected ? <Check size={16}/> : Icon ? <Icon size={16}/> : null}
            <span>{label}</span>
            {id === reported && <small title={source + " reported this result"}>{source}</small>}
          </button>;
        })}
      </div>
    </div>;
  }
  return <div className="outcome-picker">
    {variants && group(resultAlreadyKnown ? "Use variant" : "Variant", "variants", variants.map(id => [id,id]))}
    {guidance && <p className="op-guidance">{guidance}</p>}
    {resultAlreadyKnown ? <details className="op-alternatives"
      open={[...reasons, ...results, ...decisions].some(([id]) => id === value) || undefined}>
      <summary>Close without choosing a variant</summary>
      <div>{closureChoices}</div>
    </details> : closureChoices}
    {variants && <details className="op-extra" open={extraSelected || undefined}>
      <summary>{extraSelected ? "Additional options: " + (value === "NO_CLEAR" ? "No clear (unspecified)" : reviewActionLabel(value)) : "Additional options"}</summary>
      {group("Additional options", "extra", additional)}
    </details>}
  </div>;
}
