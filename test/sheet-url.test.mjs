import test from "node:test";
import assert from "node:assert/strict";
import { sheetPastes, sheetRowUrl } from "../lib/sheet-url.mjs";

test("a sheet link needs the exact file, tab and row", () => {
  const run = { spreadsheetId: "1AbCdEfGhIjKlMnOpQrStUv", externalTabId: "0", rowNumber: 37 };
  assert.equal(sheetRowUrl(run), "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUv/edit#gid=0&range=37:37");
  for (const changes of [{ spreadsheetId: "app_registry" }, { spreadsheetId: "" }, { externalTabId: "" }, { externalTabId: "a" }, { rowNumber: 0 }]) {
    assert.equal(sheetRowUrl({ ...run, ...changes }), "");
  }
});

test("a result is pasted only into neighbouring empty cells, in the sheet's own order", () => {
  const run = { reportFinishDate: "2026-12-24", watchTimeShare: { A: 0.462, B: 0.538 } };
  assert.deepEqual(sheetPastes({ finish: 7, A: 8, B: 9, C: 10 }, run, 37), [{ cell: "H37", text: "2026-12-24\t46.2%\t53.8%" }]);
  assert.deepEqual(sheetPastes({ B: 27, A: 26, finish: 3 }, run, 5), [{ cell: "D5", text: "2026-12-24" }, { cell: "AA5", text: "46.2%\t53.8%" }]);
  assert.deepEqual(sheetPastes({ finish: 7 }, { watchTimeShare: {} }, 5), []);
  assert.deepEqual(sheetPastes({}, run, 5), []);
});
