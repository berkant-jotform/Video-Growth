// Specific reviewer reasons retain the existing NO_CLEAR decision for reports.
// The reason is stored in the existing note field; no schema migration is needed.
export const REVIEW_OUTCOMES = [
  ["A", "A"], ["B", "B"], ["C", "C"],
  ["INSUFFICIENT_VIEWS", "Not enough views"],
  ["INSUFFICIENT_IMPRESSIONS", "Not enough impressions"],
  ["INSUFFICIENT_DATA", "Not enough data"],
  ["INSUFFICIENT_TRAFFIC", "Not enough traffic"],
  ["PERFORMED_SIMILARLY", "Performed similarly"],
  ["NO_WINNER", "No clear winner"],
  ["KEPT_CURRENT", "Kept current"],
  ["RETEST_LATER", "Retest later"]
];
const REASONS = new Map(REVIEW_OUTCOMES.filter(([value]) => value.startsWith("INSUFFICIENT_") ||
  ["PERFORMED_SIMILARLY", "NO_WINNER"].includes(value)));
const PREFIX = "Review reason: ";

export function reviewOutcomeValue(action, note = "") {
  if (action === "NO_CLEAR") {
    const firstLine = String(note || "").split("\n")[0];
    if (firstLine === PREFIX + "Not enough viewers / views") return "INSUFFICIENT_VIEWS";
    for (const [value, label] of REASONS) {
      if (firstLine === PREFIX + label) return value;
    }
  }
  return action;
}

export function reviewActionLabel(action, note = "") {
  const value = reviewOutcomeValue(action, note);
  if (["A", "B", "C"].includes(value)) return `Selected ${value}`;
  if (value === "NO_CLEAR") return "No clear winner (unspecified)";
  return REVIEW_OUTCOMES.find(([key]) => key === value)?.[1]
    || String(value || "Done").replace(/_/g, " ").replace(/\b\w/g, char => char.toUpperCase());
}

export function normalizeReviewDecision(value, note = "") {
  const action = String(value || "").trim().toUpperCase();
  const label = REASONS.get(action);
  return {
    action: label ? "NO_CLEAR" : action,
    note: label ? `${PREFIX}${label}${note ? `\n${String(note)}` : ""}` : String(note || "")
  };
}

export function sameReviewDecision(previousAction, previousNote, action, note) {
  return previousAction === action &&
    reviewOutcomeValue(previousAction, previousNote) === reviewOutcomeValue(action, note);
}
