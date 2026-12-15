export const HISTORICAL_MANUAL_DAYS = 90;

const calendar = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Istanbul", year: "numeric", month: "2-digit", day: "2-digit"
});

export function istanbulDay(value) {
  if (value == null || value === "") return "";
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return "";
  // Sheet dates have no time zone and must not roll over to another day.
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return date.toISOString().startsWith(value) ? value : "";
  }
  return calendar.format(date);
}

// A reporting bucket only: age is never a finish signal or a queue status.
// Keep uncertain start dates in the everyday queue.
export function manualCheckView(run, today) {
  if (run.queueStatus !== "past_due_check") return "";
  const start = run.startDate;
  if (typeof start !== "string" || !/^\d{4}-\d{2}-\d{2}(?:$|T)/.test(start)) return "past_due_check";
  const day = istanbulDay(start.slice(0, 10));
  if (!day) return "past_due_check";
  // A timestamp without an offset must not depend on the host's local zone.
  const zoned = start.length > 10 && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(start);
  if (start.length > 10 && !zoned && !Number.isFinite(Date.parse(start + "Z"))) return "past_due_check";
  const age = (Date.parse(today) - Date.parse(zoned ? istanbulDay(start) : day)) / 86400000;
  return age >= HISTORICAL_MANUAL_DAYS ? "historical_manual" : "past_due_check";
}
