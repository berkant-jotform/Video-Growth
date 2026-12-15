import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Real scanner and parser, no production storage or network modules.
const inline = (source) => "data:text/javascript," + encodeURIComponent(source);
const fixture = inline("export const state = {};");
const { state } = await import(fixture);
const modules = {
  "repository.js": inline(`
    import { state } from "${fixture}";
    const noop = async () => {};
    export const createScanRun = () => "scan", assertScanActive = noop,
      updateScanProgress = noop, cleanupInlineThumbnailData = noop, listQueue = () => [],
      recordDiagnosticLog = noop, summarizeQueue = () => ({}), syncChannelRegistry = noop,
      loadKnownSourceTabs = () => state.prior, auditDataIntegrity = () => ({}),
      recordAppliedChangeEvents = () => [], applySourceTabModes = () => 0,
      upsertScannedRuns = ({records}) => { state.saved = records; },
      syncSourceInventory = ({tabs}) => { state.tabs = tabs; return []; },
      completeScanRun = (result) => { state.result = result; },
      completeCancelledScanRun = () => { state.stopped = true; };
    const fail = () => { throw new Error("Unexpected global maintenance or thumbnail request"); };
    export const reconcileMissingRuns = fail, loadThumbnailPreviewMap = fail, previewKey = fail,
      consolidateDuplicateAppManagedRuns = fail, quarantineWeakAppManagedRuns = fail,
      reconcileAppManagedRunsWithSheets = fail, reconcileLegacyYearlessDateRuns = fail,
      reconcileExactMaterialIdentitySplits = fail, repairDateIdentityAliases = fail,
      repairLinkedRecordIdentities = fail, revalidateMatchedFinishEvents = fail,
      rematchUnmatchedFinishEvents = fail;
  `),
  "config.js": inline('export const getAppConfig = () => ({ titleSpreadsheetId: "W", sourceTabPolicies: [], excludedSheetTabs: [] });'),
  "sheets.js": inline(`import { state } from "${fixture}";
    export const readSpreadsheetValues = () => state.read(), downloadPublicSpreadsheetBuffer = null;`),
  "uploads.js": inline("export const importThumbnailWorkbookBuffer = null;"),
  "youtube.js": inline("export const enrichWithYouTubeMetadata = records => ({ records, warnings: [] });"),
  "thumbnail-match.js": inline("export const enrichThumbnailMatches = null;")
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (!specifier.startsWith("@/lib/")) return next(specifier, context);
    const name = specifier.slice(6);
    return { shortCircuit: true, url: modules[name] || new URL("../lib/" + name, import.meta.url).href };
  }
});
const { runScan } = await import("../lib/scanner.js");
hooks.deregister();

function setup() {
  for (const key of Object.keys(state)) delete state[key];
  const sheet = { title: "Jotform", spreadsheetId: "W", readStatus: "fresh", identityVerified: true,
    values: [["Video URL", "Title A", "Title B", "Start Date"], ["https://youtu.be/AAAAAAAAAAA", "A", "B", "2026-12-01"]] };
  const sheets = Object.assign([sheet], { workbookReports: [{ spreadsheetId: "W", status: "fresh" }] });
  state.read = () => sheets;
  state.prior = [];
  return sheets;
}

test("lost header preserves healthy siblings but defers global work", async () => {
  const sheets = setup();
  state.prior = [{ spreadsheet_id: "W", previously_active: true, external_tab_id: "0", current_title: "Lost" }];
  sheets.push({ ...sheets[0], title: "Lost", externalTabId: "0", values: [["Unrecognized"]] });
  const result = await runScan();
  assert.equal(result.partialScan, true);
  assert.equal(state.saved.length, 1);
  assert.equal(state.tabs[1].readStatus, "partial");
  assert.equal(state.result.counts.sourceReadIncomplete, true);
  assert.equal(state.result.counts.retirementPreview, undefined);
});

test("filtered scan never replaces the complete source inventory", async () => {
  setup();
  const result = await runScan({ channel: "Jotform" });
  assert.equal(result.partialScan, true);
  assert.equal(state.tabs, undefined);
  assert.equal(state.result.counts.channelFiltered, true);
});

test("interrupted source read does not publish a failed inventory or save rows", async () => {
  setup();
  state.read = () => { throw Object.assign(new Error("cancelled"), { code: "SCAN_CANCELLED" }); };
  const result = await runScan();
  assert.equal(result.cancelled, true);
  assert.ok(state.stopped);
  assert.equal(state.tabs, undefined);
  assert.equal(state.saved, undefined);
});
