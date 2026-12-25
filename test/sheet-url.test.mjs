import test from "node:test";
import assert from "node:assert/strict";
import { sheetRowUrl } from "../lib/sheet-url.mjs";

test("a sheet link needs the exact file, tab and row", () => {
  const run = { spreadsheetId: "1AbCdEfGhIjKlMnOpQrStUv", externalTabId: "0", rowNumber: 37 };
  assert.equal(sheetRowUrl(run), "https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUv/edit#gid=0&range=37:37");
  for (const changes of [{ spreadsheetId: "app_registry" }, { spreadsheetId: "" }, { externalTabId: "" }, { externalTabId: "a" }, { rowNumber: 0 }]) {
    assert.equal(sheetRowUrl({ ...run, ...changes }), "");
  }
});
