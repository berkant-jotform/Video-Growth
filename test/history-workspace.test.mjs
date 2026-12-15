import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import postcss from "postcss";

const require = createRequire(import.meta.url);
const { parse } = require("next/dist/compiled/babel/parser");

// Parse the complete client module, then exercise its pure helpers without
// mounting Next, invoking effects or connecting to a browser or backend.
async function clientHelpers(file, names) {
  const source = await readFile(new URL("../components/" + file, import.meta.url), "utf8");
  const { program } = parse(source, { sourceType: "module", plugins: ["jsx"] });
  const functions = program.body.filter((node) =>
    node.type === "FunctionDeclaration" && names.includes(node.id.name));
  assert.equal(functions.length, names.length);
  const outcomes = new URL("../lib/review-outcomes.mjs", import.meta.url).href;
  const code = [
    `import { REVIEW_OUTCOMES, reviewOutcomeValue } from "${outcomes}";`,
    ...functions.map((node) => "export " + source.slice(node.start, node.end))
  ].join("\n");
  return import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
}

const history = await clientHelpers("HistoryPage.jsx", ["canEdit", "changedOutcome", "studioVideoLink"]);
const drawer = await clientHelpers("HistoryExportDrawer.jsx", ["validFile", "validPreview", "previewForRequest"]);

test("correction requires a current editable action on a specific run or independent event", () => {
  const item = { canCorrect: true, currentActionId: "a", testRunId: "finish_event:e", action: { actionId: "a" } };
  assert.equal(history.canEdit(item), true);
  for (const change of [{ canCorrect: false }, { currentActionId: "b" }, { testRunId: "" },
    { action: { ...item.action, undoneAt: "2026-10-01" } }]) {
    assert.equal(history.canEdit({ ...item, ...change }), false);
  }
});

test("a new reason is a real correction even under the same NO_CLEAR reporting value", () => {
  const item = { action: { action: "NO_CLEAR", note: "Review reason: Not enough data" } };
  assert.equal(history.changedOutcome(item, "INSUFFICIENT_DATA"), false);
  assert.equal(history.changedOutcome(item, "PERFORMED_SIMILARLY"), true);
  assert.equal(history.changedOutcome(item, "INVALID"), false);
  assert.equal(history.changedOutcome({ action: { action: "SKIP" } }, "SKIP"), false);
});

test("History rebuilds direct Studio links from valid video IDs only", () => {
  assert.equal(history.studioVideoLink("abc_DEF-123"), "https://studio.youtube.com/video/abc_DEF-123/edit");
  assert.equal(history.studioVideoLink("https://example.invalid"), "https://studio.youtube.com");
});

test("old previews cannot authorize a changed scope, consent, package or retry", () => {
  const options = { rows: "current_view", contents: "workbook", filters: {}, includeReviewerNotes: false };
  const request = JSON.stringify(options);
  const preview = { ...options, logicalTests: 4, blocking: false };
  const state = { key: "0:" + request, preview };
  assert.equal(drawer.previewForRequest(state, state.key), state);
  assert.equal(drawer.previewForRequest(state, "1:" + request), null);
  for (const patch of [{ rows: "everything" }, { contents: "workbook_audit" },
    { filters: { search: "another test" } }, { includeReviewerNotes: true }]) {
    assert.equal(drawer.previewForRequest(state, "0:" + JSON.stringify({ ...options, ...patch })), null);
  }
  assert.equal(drawer.validPreview(preview, request), true);
  for (const patch of [{ rows: "everything" }, { contents: "workbook_audit" }, { logicalTests: -1 },
    { logicalTests: "3" }, { blocking: undefined }]) {
    assert.equal(drawer.validPreview({ ...preview, ...patch }, request), false);
  }
});

test("download guard rejects empty, HTML and incorrect package responses", async () => {
  const header = new Uint8Array([80, 75, 3, 4]);
  assert.equal(await drawer.validFile(new Blob([]), false), false);
  assert.equal(await drawer.validFile(new Blob(["<html>login</html>"]), true), false);
  assert.equal(await drawer.validFile(new Blob([header], { type: "application/zip" }), false), false);
  assert.equal(await drawer.validFile(new Blob([header], { type: "application/octet-stream" }), false), true);
});

test("History stylesheet parses with scoped compact and reduced-motion rules", async () => {
  const css = postcss.parse(await readFile(new URL("../app/history-workspace.css", import.meta.url), "utf8"));
  const rules = css.nodes.filter((node) => node.type === "atrule");
  assert.ok(rules.some((node) => node.name === "container" && node.params.startsWith("history ")));
  assert.ok(rules.some((node) => node.params === "(prefers-reduced-motion: reduce)"));
});
