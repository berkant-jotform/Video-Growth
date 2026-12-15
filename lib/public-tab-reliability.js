import { findHeaderRow, normalizeHeader, parseSheetRecords } from "./domain.mjs";
import { filterMixedInventory } from "./mixed-inventory.mjs";
import { isScanCancelledError } from "./scan-cancellation.mjs";

const gid = tab => String(tab.externalTabId ?? "");
const name = title => normalizeHeader(String(title ?? "").normalize("NFKC"));

function previousTab(known, tab) {
  const stable = gid(tab) && known.find(old => String(old.external_tab_id ?? "") === gid(tab));
  return stable || known.find(old => !String(old.external_tab_id ?? "") && name(old.current_title) === name(tab.title));
}

export function replacementError(known, tab) {
  if (!gid(tab)) return "";
  const previous = known.find(old => String(old.external_tab_id ?? "") &&
    name(old.current_title) === name(tab.title) && String(old.external_tab_id) !== gid(tab));
  return previous ? "Tab name now belongs to a different Google tab ID" : "";
}

function coverage(tab, old, sourceKind) {
  const layout = findHeaderRow(tab.values, sourceKind, tab.title);
  if (!layout?.testType) return { issue: "Lost test headers", count: 0 };
  const rows = parseSheetRecords({ sourceKind, sheetName: tab.title, values: tab.values,
    spreadsheetId: tab.spreadsheetId, externalTabId: gid(tab) });
  const count = filterMixedInventory(rows, tab).length;
  // cached_rows counts the entire workbook, not this tab.
  const baseline = Number(old.test_rows || 0);
  const headers = layout.headers.map(normalizeHeader);
  const changed = (old.test_type && old.test_type !== layout.testType) ||
    (Array.isArray(old.headers) && JSON.stringify(old.headers.map(normalizeHeader)) !== JSON.stringify(headers));
  const issue = changed ? "Test headers changed" : count < baseline * 0.8 || !count
    ? "Test row coverage dropped from " + (baseline || "previously active") + " to " + count : "";
  return { issue, count };
}

function readable(tab, spreadsheetId) {
  return tab && (!tab.spreadsheetId || tab.spreadsheetId === spreadsheetId) &&
    !tab.skippedByPolicy && !tab.readError && tab.identityVerified !== false &&
    (!tab.readStatus || tab.readStatus === "fresh") && Array.isArray(tab.values) && tab.values.every(Array.isArray);
}

// Older repository snapshots only have a repeated workbook total. Allow
// every visible row on every sibling to be a potential test before raising
// the alarm. An intentionally skipped/failed sibling makes that bound unsafe.
function visibleRowDeficit(tabs, known, spreadsheetId) {
  if (!tabs.every(tab => readable(tab, spreadsheetId))) return 0;
  const cached = Math.max(0, ...known.map(tab => Number(tab.cached_rows) || 0));
  if (!cached) return 0;
  const visible = tabs.reduce((sum, tab) =>
    sum + tab.values.filter(row => row.some(value => String(value ?? "").trim())).length, 0);
  return visible < cached * 0.8 ? cached - visible : 0;
}

// One extra read per affected workbook, not one full workbook per suspect tab.
// A corrected retry may recover coverage. A genuinely smaller/changed source
// must agree on all cells, not just on the number of rows.
export async function confirmTabCoverage(tabs, { spreadsheetId, sourceKind, known, retry }) {
  if (!sourceKind || !known.length) return tabs;
  const suspect = new Map();
  const deficit = visibleRowDeficit(tabs, known, spreadsheetId);
  for (const tab of tabs) {
    if (!readable(tab, spreadsheetId) || replacementError(known, tab)) continue;
    const old = previousTab(known, tab);
    if (!old || (!old.previously_active && !(old.test_rows > 0))) continue;
    if (old.test_rows === 0 && old.previously_active && !findHeaderRow(tab.values,sourceKind,tab.title)?.testType) continue;
    const first = coverage(tab, old, sourceKind);
    const short = deficit && !Number(old.test_rows);
    if (first.issue || short) suspect.set(tab, { old, issue: first.issue || "Workbook coverage dropped",
      minimum: short ? first.count + deficit : 0, snapshot: JSON.stringify(tab.values) });
  }
  if (!suspect.size) return tabs;

  let second;
  try {
    second = await retry([...suspect.keys()]);
  } catch (error) {
    if (isScanCancelledError(error)) throw error;
  }
  return tabs.map(tab => {
    const check = suspect.get(tab);
    if (!check) return tab;
    const matches = Array.isArray(second) ? second.filter(other =>
      (gid(tab) && gid(other) === gid(tab)) || name(other.title) === name(tab.title)) : [];
    const other = matches[0];
    if (matches.length === 1 && readable(other, spreadsheetId) && other.title === tab.title &&
        gid(other) === gid(tab) && other.identityVerified) {
      const result = coverage(other, check.old, sourceKind);
      const recovered = !result.issue && result.count >= check.minimum;
      if (result.count && (recovered || JSON.stringify(other.values) === check.snapshot)) return other;
    }
    return { ...tab, values: [], identityVerified: false, readStatus: "failed",
      readError: check.issue + "; a second read could not verify the tab" };
  });
}

// Enforce the limit while streaming, including chunked responses. Content-Length
// may describe compressed data and cannot be the only size check.
export async function boundedBody(response, limit) {
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw Object.assign(new Error("Export exceeds the download limit"), { status: 413 });
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error("Export exceeds the download limit"), { status: 413 });
    chunks.push(chunk);
  }
  if (!response.headers.get("content-encoding") && response.headers.has("content-length") &&
      size !== Number(response.headers.get("content-length"))) throw new Error("Incomplete export body");
  return Buffer.concat(chunks, size);
}
