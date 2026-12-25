// Opens the exact row, so a result can be entered without searching the tab.
export function sheetRowUrl({ spreadsheetId, externalTabId, rowNumber }) {
  if (!/^[\w-]{20,}$/.test(spreadsheetId || "") || !/^\d+$/.test(externalTabId || "") || !(rowNumber > 1)) return "";
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${externalTabId}&range=${rowNumber}:${rowNumber}`;
}
