// Opens the exact row, so a result can be entered without searching the tab.
export function sheetRowUrl({ spreadsheetId, externalTabId, rowNumber }, range = `${rowNumber}:${rowNumber}`) {
  if (!/^[\w-]{20,}$/.test(spreadsheetId || "") || !/^\d+$/.test(externalTabId || "") || !(rowNumber > 1)) return "";
  return `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit#gid=${externalTabId}&range=${range}`;
}

function columnName(index) {
  return (index > 25 ? columnName(Math.floor(index / 26) - 1) : "") + String.fromCharCode(65 + index % 26);
}

// Neighbouring empty cells become one paste. A gap starts a new one, so a paste never wipes a cell between them.
export function sheetPastes(columns, { reportFinishDate, watchTimeShare }, rowNumber) {
  const cells = Object.entries(columns).map(([key, index]) => ({ index, value: key === "finish" ? reportFinishDate :
    Number.isFinite(watchTimeShare?.[key]) ? `${Number((watchTimeShare[key] * 100).toFixed(2))}%` : "" }))
    .filter(cell => cell.value).sort((a, b) => a.index - b.index);
  const pastes = [];
  for (const cell of cells) {
    const last = pastes.at(-1);
    if (last && last.end === cell.index - 1) Object.assign(last, { end: cell.index, text: last.text + "\t" + cell.value });
    else pastes.push({ start: cell.index, end: cell.index, text: cell.value });
  }
  return pastes.map(({ start, text }) => ({ cell: columnName(start) + rowNumber, text }));
}
