import assert from "node:assert/strict";
import test from "node:test";
import {
  matchesPostEnrichmentScanFilters,
  matchesPreEnrichmentScanFilters,
  watcherChannelIds,
  pruneChannelFilters
} from "../lib/scan-scope.mjs";

const jotformScope = { channels: ["Jotform"], testType: "" };

test("keeps generic thumbnail tabs until YouTube resolves the real channel", () => {
  const record = {
    sourceKind: "thumbnail",
    testType: "thumbnail",
    channel: "With Podo",
    sheetName: "With Podo",
    youtubeChannelTitle: "",
    youtubeChannelId: ""
  };

  assert.equal(matchesPreEnrichmentScanFilters(record, jotformScope), true);
  assert.equal(
    matchesPostEnrichmentScanFilters(
      { ...record, youtubeChannelTitle: "Jotform", youtubeChannelId: "UCh04CepWeaJT7wJUIgnmzJQ" },
      jotformScope
    ),
    true
  );
});

test("another channel cannot leak into a scoped write from a generic tab", () => {
  const record = {
    sourceKind: "thumbnail",
    testType: "thumbnail",
    channel: "With Podo",
    sheetName: "With Podo",
    youtubeChannelTitle: "AI Agents",
    youtubeChannelId: "UC-another-channel"
  };

  assert.equal(matchesPostEnrichmentScanFilters(record, jotformScope), false);
  assert.equal(matchesPostEnrichmentScanFilters({...record,sheetName:"Jotform",channel:"Jotform"}, jotformScope), false);
});

test("without owner evidence generic rows are only written by all-channel scans", () => {
  const record = {
    sourceKind: "thumbnail",
    testType: "thumbnail",
    channel: "With Podo",
    sheetName: "With Podo",
    youtubeChannelTitle: "",
    youtubeChannelId: ""
  };

  assert.equal(matchesPostEnrichmentScanFilters(record, jotformScope), false);
  assert.equal(matchesPostEnrichmentScanFilters(record, {channels:[]}), true);
});

test("stable channel ID wins over renamed tabs, similar names and ambiguous watcher labels", () => {
  const primary = "UC" + "A".repeat(22);
  const secondary = "UC" + "B".repeat(22);
  const watcher = id => ({label:"Jotform", url:"https://studio.youtube.com/channel/"+id});
  const scope = {...jotformScope,channelIds:watcherChannelIds([watcher(primary)])};
  const row = {testType:"title",videoId:"abcdefghijk",channel:"New campaigns",youtubeChannelId:primary};
  assert.equal(matchesPreEnrichmentScanFilters(row,scope),true);
  assert.equal(matchesPostEnrichmentScanFilters(row,scope),true);
  assert.equal(matchesPostEnrichmentScanFilters({...row,channel:"Jotform",youtubeChannelId:secondary},scope),false);
  scope.channelIds = watcherChannelIds([watcher(primary),watcher(secondary)]);
  assert.equal(matchesPostEnrichmentScanFilters(row,scope),false);
});

test("removes deleted channels from browser-local scan scope", () => {
  assert.deepEqual(
    pruneChannelFilters(["Jotform", "Apps", "Removed channel"], ["Jotform", "Apps", "AI Agents"]),
    ["Jotform", "Apps"]
  );
});
