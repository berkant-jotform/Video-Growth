import { eventOccurrenceWindow } from "./finish-events.mjs";
import { formatDateOnly } from "./date-only.mjs";

export const dayMs = 86_400_000;
const minDate = "2005-02-14";

export function dateQuality(day, asOf) {
  if (!day) return "missing";
  if (day < minDate) return "invalid_pre_youtube";
  if (iso(day + "T00:00:00Z").slice(0, 10) !== day) return "invalid_calendar";
  if (asOf && day > iso(asOf).slice(0, 10)) return "future_date";
  return "source_date";
}

export function iso(value) {
  if (!value) return "";
  const date = new Date(value);
  return Number.isFinite(date.valueOf()) ? date.toISOString() : "";
}

export function dayBounds(value, asOf) {
  const day = formatDateOnly(value);
  if (dateQuality(day, asOf) !== "source_date") return null;
  const earliest = Date.parse(day + "T00:00:00Z");
  return { earliest, latest: Math.min(earliest + dayMs, Date.parse(asOf)) };
}

export function timestampBounds(value, asOf) {
  const time = iso(value);
  if (!time || time < minDate || time > iso(asOf)) return null;
  return { earliest: Date.parse(time), latest: Date.parse(time) };
}

const ageLabel = (age) => String(age?.label ?? age ?? "").trim();

function occurrence(event, asOf) {
  const observed = timestampBounds(event.observedAt, asOf)?.earliest;
  if (event.reportRange) {
    const { earliest, latest, precision } = event.reportRange.window;
    return { earliest: Date.parse(earliest), latest: Date.parse(latest),
      quality: precision === "exact" ? "exact" : "studio_report_window" };
  }
  const stored = timestampBounds(event.occurredAt, asOf)?.earliest;
  const age = ageLabel(event.notificationAge) || ageLabel(event.capturedAge);
  if (age && event.occurrencePrecision !== "exact") {
    // Older upserts replaced the label/payload but kept the original observation.
    const captured = ageLabel(event.capturedAge);
    const reference = captured && event.capturedAt
      ? timestampBounds(event.capturedAt, asOf)?.earliest : observed;
    if (!reference || (captured && captured !== age)) return { quality: "unpaired_age" };
    const window = eventOccurrenceWindow({
      observedAt: iso(reference), notificationAge: event.capturedAge || event.notificationAge
    });
    const earliest = Date.parse(window.earliest);
    const latest = Date.parse(window.latest);
    if (window.precision !== "estimated") return { quality: "unpaired_age" };
    if (earliest < Date.parse(minDate) || (stored && (stored < earliest || stored > latest)) ||
        (observed && earliest > observed)) {
      return { quality: "age_occurrence_mismatch" };
    }
    return { earliest, latest: Math.min(latest, observed ?? latest), quality: "relative_age" };
  }
  if (!stored || (stored === observed && event.occurrencePrecision !== "exact") ||
      ["estimated", "unknown"].includes(event.occurrencePrecision)) return { quality: "observation_only" };
  if (observed && stored > observed) return { quality: "occurrence_after_observation" };
  return { earliest: stored, latest: stored, quality: "exact" };
}

export function resolveTiming(test, events, asOf) {
  const start = dayBounds(test.startDate, asOf);
  const end = dayBounds(test.finishDate, asOf);
  const issues = test.issues;
  if (start && end && end.earliest < start.earliest) issues.push("finish_before_start");
  for (const event of events) {
    event.timing = occurrence(event, asOf);
    if (!event.active) continue;
    const { quality, earliest, latest } = event.timing;
    if (quality !== "exact") issues.push(quality);
    if (latest && ((start && latest < start.earliest) ||
        (end && (latest < end.earliest || earliest >= end.earliest + dayMs)))) {
      issues.push("signal_outside_run");
      event.active = false;
    }
  }
  const active = events.filter((e) => e.active && e.timing.latest)
    .sort((a, b) => Number(b.timing.quality === "exact") - Number(a.timing.quality === "exact") ||
      Date.parse(a.observedAt) - Date.parse(b.observedAt) || String(a.eventId).localeCompare(String(b.eventId)));
  const overlap = Math.max(...active.map((e) => e.timing.earliest)) <=
    Math.min(...active.map((e) => e.timing.latest));
  if (!overlap) issues.push("conflicting_signal_times");
  const invalid = ["finish_before_start", "conflicting_finishes", "conflicting_starts",
    "conflicting_results", "conflicting_signal_times", "orphan_history"].some((issue) => issues.includes(issue));
  const signal = invalid ? null : active[0];
  const timing = signal?.timing;
  const finish = invalid ? null : timing || end;
  return {
    start, finish, signal, invalid,
    fields: {
      finish_signal_at_utc: timing?.quality === "exact" ? iso(timing.latest) : "",
      finish_signal_event_id: signal?.eventId || "",
      finish_observed_at_utc: iso(signal?.observedAt),
      finish_time_quality: timing?.quality || (finish ? "sheet_date" : ""),
      finish_earliest_utc: iso(finish?.earliest),
      finish_latest_utc: iso(finish?.latest),
      finish_source: signal?.source || (finish ? "sheet" : "")
    }
  };
}
