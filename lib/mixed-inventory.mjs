import { headerIndex, parseDate } from "./domain.mjs";

function isInventory(name) {
  // The XLSX provider may truncate "Published Videos With Ads (Existing videos)"
  // to 31 characters. Never depend on the parenthetical suffix.
  const title = String(name ?? "").normalize("NFKC").trim().replace(/\s+/g, " ");
  return /^published videos with ads\b/i.test(title) || /\binventory\b/i.test(title);
}

function hasTestStart(record) {
  const { startDate, sourcePayload } = record;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || parseDate(startDate).date !== startDate) return false;
  const precision = sourcePayload?.datePrecision?.start;
  if (precision && precision !== "explicit") return false;

  // The general parser also accepts a publish-only column. In an inventory
  // that is not evidence of a test, even when the row has two proposed titles.
  const headers = sourcePayload?.headers;
  if (!headers) return true;
  const start = headerIndex(headers, [
    "Test Start Date", "Start Date", "Published Date/ Test Start Date", "Test Start / Published Date"
  ]);
  if (start === null) return false;
  const raw = sourcePayload.row?.[start];
  if (!(raw instanceof Date) && !/\d{4}/.test(String(raw ?? ""))) return false;
  return parseDate(raw).date === startDate;
}

function option(value) {
  if (typeof value !== "string") return "";
  const text = value.trim().replace(/\s+/g, " ");
  if (text.startsWith("=") || /^#(?:N\/A|REF!|VALUE!|DIV\/0!|NAME\?|NUM!|NULL!|ERROR!)$/i.test(text)) return "";
  if (/^(?:[-\u2013\u2014]+|n\/?a|tbd|pending|none|null|true|false)$/i.test(text)) return "";
  return text;
}

export function filterMixedInventory(records, sheet) {
  const mixed = [sheet?.title, sheet?.name, sheet?.providerTitle, sheet?.sheetName,
    typeof sheet === "string" ? sheet : ""].some(isInventory);
  const unavailable = sheet?.recognized === false || sheet?.headerIssue || sheet?.skippedByPolicy ||
    sheet?.identityVerified === false || sheet?.readError || (sheet?.readStatus && sheet.readStatus !== "fresh");
  return records.filter(record => {
    if (!mixed && !isInventory(record.sheetName)) return true;
    if (unavailable || !/^[A-Za-z0-9_-]{11}$/.test(record.videoId) || !hasTestStart(record)) return false;
    const a = option(record.options?.A);
    const b = option(record.options?.B);
    return Boolean(a && b && a !== b);
  });
}
