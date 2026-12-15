import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Real scanner and parser, no production storage or network modules.
const inline = (source) => "data:text/javascript," + encodeURIComponent(source);
const fixture = inline("export const state = {};");
const { state } = await import(fixture);
const modules = {
  "inbox.js": inline("export const listInbox = async () => [];"),
  "repository.js": inline(`
    import { state } from "${fixture}";
    const noop = async () => {};
    export const createScanRun = () => "scan", assertScanActive = noop,
      updateScanProgress = noop, cleanupInlineThumbnailData = noop, listQueue = () => [],
      recordDiagnosticLog = noop, summarizeQueue = () => ({}), syncChannelRegistry = rows => { state.registered = rows; },
      storedVideoChannels = () => state.owners || new Map(),
      loadKnownSourceTabs = () => state.prior, auditDataIntegrity = () => ({}),
      recordAppliedChangeEvents = () => [], applySourceTabModes = () => 0,
      upsertScannedRuns = ({records}) => { state.saved = records; records.forEach(r => {r.testId="logical";}); },
      syncSourceInventory = ({tabs}) => { state.tabs = tabs; return []; },
      completeScanRun = (result) => { state.result = result; },
      completeCancelledScanRun = () => { state.stopped = true; };
    const fail = () => { throw new Error("Unexpected global maintenance or thumbnail request"); };
    const freshOnly = ({freshRunIds}) => {
      if (!(freshRunIds instanceof Set) || [...freshRunIds].some(id => !state.saved.some(r => r.testRunId === id))) fail();
      state.matchScopes = [...(state.matchScopes || []), [...freshRunIds]];
      return [];
    };
    export const reconcileMissingRuns = fail, loadThumbnailPreviewMap = opts => state.cached?.(opts) || new Map(),
      syncReviewerProjections = () => ({repaired:0}), thumbnailDecisions = () => state.decisions || [],
      previewKey = (record,key) => record.contentHash+key,
      saveThumbnailPreviews = assets => {state.assets=assets;},
      consolidateDuplicateAppManagedRuns = (filters) => { state.replayScope = filters; return []; },
      quarantineWeakAppManagedRuns = fail,
      reconcileAppManagedRunsWithSheets = freshOnly, reconcileLegacyYearlessDateRuns = fail,
      reconcileExactMaterialIdentitySplits = fail, repairDateIdentityAliases = fail,
      repairLinkedRecordIdentities = fail, revalidateMatchedFinishEvents = fail,
      rematchUnmatchedFinishEvents = freshOnly;
  `),
  "config.js": inline(`import {state} from "${fixture}";
    export const getAppConfig = () => ({ titleSpreadsheetId: "W", sourceTabPolicies: [], excludedSheetTabs: [], ...state.config });`),
  "sheets.js": inline(`import { state } from "${fixture}";
    export const readSpreadsheetValues = () => state.read(), downloadPublicSpreadsheetBuffer = null;`),
  "uploads.js": inline(`import {state} from "${fixture}";
    export const importThumbnailWorkbookBuffer = null, importPublicThumbnailPreviews = input => state.images(input);`),
  "youtube.js": inline(`import {state} from "${fixture}";
    export const enrichWithYouTubeMetadata = records => ({ records: records.map(r => state.resolve?.(r) || r), warnings: [] });`),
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

test("reviewed thumbnails must match the material and a unique identity, not just a row", async () => {
  const { isHandledThumbnail } = await import("../lib/scan-projection.js");
  const record = {videoId:"test-id",contentHash:"hash",sheetName:"S",spreadsheetId:"W",rowNumber:5};
  const row = {handled:true,content_hash:"hash",test_id:"id",sheet_name:"S",spreadsheet_id:"W",row_number:5};
  assert.equal(isHandledThumbnail(record,[row]),true);
  assert.equal(isHandledThumbnail({...record,rowNumber:6},[row]),false);
  assert.equal(isHandledThumbnail({...record,contentHash:"retest"},[row]),false);
  assert.equal(isHandledThumbnail(record,[row,{...row,test_id:"second"}]),false);
});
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
  assert.deepEqual(state.matchScopes, [[state.saved[0].testRunId], [state.saved[0].testRunId]]);
  assert.equal(state.tabs[1].readStatus, "partial");
  assert.equal(state.result.counts.sourceReadIncomplete, true);
  assert.equal(state.result.counts.retirementPreview, undefined);
  assert.deepEqual(state.replayScope.channels, []);
});

test("filtered scan never replaces the complete source inventory", async () => {
  setup();
  const result = await runScan({ channel: "Jotform" });
  assert.equal(result.partialScan, true);
  assert.equal(state.tabs, undefined);
  assert.equal(state.result.counts.channelFiltered, true);
  assert.deepEqual(state.replayScope.channels, ["Jotform"]);
});

test("typed checks reconcile untyped repeats but only write, register and download chosen owners", async () => {
  const [sheet] = setup();
  state.config = {thumbnailSpreadsheetId:"W",blobReadWriteToken:"test"};
  sheet.title = "Mixed campaigns";
  sheet.values = [["Video URL","Thumbnail A","Thumbnail B","Start Date"],
    ...["A","B","C","D"].map(letter => ["https://youtu.be/"+letter.repeat(11),"A","B","2026-12-01"])];
  state.resolve = row => {
    if (row.videoId[0] === "A") return {...row, channel:"Jotform",youtubeChannelId:"primary",youtubeChannelTitle:"Jotform"};
    if (row.videoId[0] === "B") return {...row, channel:"Jotform",youtubeChannelId:"elsewhere",youtubeChannelTitle:"Apps"};
    return row;
  };
  state.owners = new Map([["C".repeat(11),{owners:1,id:"primary",title:"Jotform"}],
    ["D".repeat(11),{owners:1,id:"elsewhere",title:"Apps"}]]);
  state.images = ({records}) => {state.imagesRequested=records;return {assets:[],warnings:[]};};
  await runScan({channel:"Jotform",testType:"thumbnail",refreshThumbnails:true});
  for (const rows of [state.registered,state.imagesRequested,state.saved]) {
    assert.deepEqual(rows.map(r=>r.videoId[0]),["A","C"]);
  }
  assert.equal(state.replayScope.testType,"thumbnail");
  assert.deepEqual(state.replayScope.channels,["Jotform"]);
  assert.equal(state.result.counts.thumbnailRefreshWorkbook,"");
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

test("a private linked workbook cannot block automatic variants on a healthy new tab", async () => {
  const sheets = setup();
  state.config = { thumbnailSpreadsheetId:"W", blobReadWriteToken:"fixture" };
  sheets.readIncomplete = true;
  sheets[0].values[0] = ["Video URL","Thumbnail A","Thumbnail B","Start Date"];
  state.images = ({records,uploadId}) => ({
    assets: ["A","B","C"].map(option => ({record: records[0], uploadId, option, url:"https://fixture/" + option})),
    warnings: []
  });
  for (const refreshThumbnails of [false,true]) {
    const result = await runScan({testType:"thumbnail",refreshThumbnails});
    assert.equal(result.partialScan,true);
    assert.equal(state.result.counts.thumbnailSets,1);
    assert.equal(state.saved[0].thumbnailPreviews.C,"https://fixture/C");
    assert.deepEqual(state.assets.map(a=>[a.testId,a.option]),[["logical","A"],["logical","B"],["logical","C"]]);
  }
  state.images = () => { throw new Error("storage unavailable"); };
  const hash = state.saved[0].contentHash;
  state.cached = ({automaticSnapshots}) => {
    automaticSnapshots.set(hash,1);
    return new Map(["A","B","C"].map(option => [hash + option, "https://stale/" + option]));
  };
  const degraded = await runScan({testType:"thumbnail"});
  assert.equal(degraded.ok,true);
  assert.equal(state.result.counts.thumbnailMissingSets,1);
  assert.equal(state.result.counts.thumbnailCompared,0);
  assert.deepEqual(state.saved[0].thumbnailPreviews,{});
  assert.match(degraded.warnings.join(" "),/Blob storage/);
});
