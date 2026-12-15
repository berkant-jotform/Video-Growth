import assert from "node:assert/strict";
import { test } from "node:test";
import {
  finishSignalSourceName,
  hasFreshConnectorData,
  isStudioFinishSignalSource
} from "../lib/finish-signal-source.mjs";

test("all real extension and pasted notification sources are identified as Studio signals", () => {
  for (const source of ["studio_bell", "studio_accessibility_label", "studio_page_status", "visible_text_block", "detector_modal", "manual_bell_text"]) {
    assert.equal(isStudioFinishSignalSource(source), true);
  }
  assert.equal(isStudioFinishSignalSource("metadata"), false);
  assert.equal(isStudioFinishSignalSource(""), false);
  assert.equal(finishSignalSourceName("studio_accessibility_label"), "Studio notification");
  assert.equal(finishSignalSourceName("studio_page_status"), "Studio page status");
  assert.equal(finishSignalSourceName("metadata"), "Metadata observed");
});

const now = Date.parse("2026-07-13T08:00:00Z");
const receipt = {
  channel: "Jotform", scanId: "scan", checkedAt: "2026-07-13T07:50:00Z",
  expectedChannelId: "UCmain", observedChannelId: "UCmain",
  readMethod: "empty", readVerified: true, committed: true, status: "checked"
};

function device(receipts = [], saved = {}) {
  return {
    active: true, channels: ["Jotform", "Apps"], lastSeenAt: "2026-07-13T07:59:00Z",
    payload: { channelReceipts: saved, lastStudioScan: { scanId: "scan", checkedAt: "2026-07-13T07:55:00Z", receipts } }
  };
}

test("configuration and a current heartbeat do not prove a channel was read", () => {
  assert.equal(hasFreshConnectorData([device()], ["Jotform"], now), false);
  assert.equal(hasFreshConnectorData([device()], [], now), false);
  const statuses = [device([receipt])];
  assert.equal(hasFreshConnectorData(statuses, ["Jotform"], now), true);
  assert.equal(hasFreshConnectorData(statuses, ["Jotform", "Apps"], now), false);
  assert.equal(hasFreshConnectorData(statuses, [], now), false);
  assert.equal(hasFreshConnectorData(statuses, ["Jotform"], now, 600000), false);
  assert.equal(hasFreshConnectorData(statuses, ["Jotform"], now + 3 * 3600000), false);
});

test("saved and new per-channel receipts can cover aliases across separate reads", () => {
  const apps = { ...receipt, channel: "Jotform Apps", expectedChannelId: "UCapps", observedChannelId: "UCapps", readMethod: "rows" };
  const statuses = [device([apps], { UCmain: receipt })];
  assert.equal(hasFreshConnectorData(statuses, ["Jotform", "Apps"], now), true);
  assert.equal(hasFreshConnectorData(statuses, [], now), true);
  assert.equal(hasFreshConnectorData([{ ...statuses[0], active: false }], ["Apps"], now), false);
});

test("partial, deferred, conflicting, unverified or mismatched receipts fail closed", () => {
  for (const change of [
    { committed: false }, { readVerified: false }, { observedChannelId: "other" },
    { deferred: 1 }, { queued: 1 }, { error: "failed" }, { readMethod: "unread" },
    { status: "partial" }, { checkedAt: "2026-07-13T09:00:00Z" }
  ]) {
    const invalid = { ...receipt, ...change };
    assert.equal(hasFreshConnectorData([device([invalid])], ["Jotform"], now), false);
    assert.equal(hasFreshConnectorData([device([], { UCmain: invalid })], ["Jotform"], now), false);
  }
  const partial = { ...receipt, checkedAt: "2026-07-13T07:58:00Z", committed: false };
  assert.equal(hasFreshConnectorData([device([partial], { UCmain: receipt })], ["Jotform"], now), false);
  const other = { ...receipt, expectedChannelId: "UC2", observedChannelId: "UC2" };
  assert.equal(hasFreshConnectorData([device([receipt, other])], ["Jotform"], now), false);
  assert.equal(hasFreshConnectorData([device([{ ...receipt, scanId: "wrong" }])], ["Jotform"], now), false);
});

test("type-scoped receipts never imply all tests were checked", () => {
  const statuses = [device([{ ...receipt, scope: { testType: "title" } }])];
  assert.equal(hasFreshConnectorData(statuses, ["Jotform"], now), false);
  assert.equal(hasFreshConnectorData(statuses, ["Jotform"], now, 3600000, "thumbnail"), false);
  assert.equal(hasFreshConnectorData(statuses, ["Jotform"], now, 3600000, "title"), true);
});
