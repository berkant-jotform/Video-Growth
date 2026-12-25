import test from "node:test";
import assert from "node:assert/strict";
import { forgetInbox, readSavedInbox, saveInbox } from "../lib/saved-inbox.mjs";

test("the saved inbox survives an outage, says when it was saved and is forgotten on sign-out", async () => {
  const stores = new Map();
  const storage = {
    open: async name => {
      if (!stores.has(name)) stores.set(name, new Map());
      const store = stores.get(name);
      return { put: async (key, value) => void store.set(key, value), match: async key => store.get(key)?.clone() };
    },
    delete: async name => stores.delete(name)
  };
  assert.equal(await readSavedInbox(storage), null);
  await saveInbox({ runs: [{ testRunId: "one" }], channelLogos: { Apps: "/a.png" }, connectorStatus: "not kept" }, storage);
  const saved = await readSavedInbox(storage);
  assert.deepEqual([saved.runs, saved.channelLogos, saved.connectorStatus], [[{ testRunId: "one" }], { Apps: "/a.png" }, undefined]);
  assert.match(saved.note, /saved on \w{3} \d+, .+ Decisions cannot be saved/);
  await forgetInbox(storage);
  assert.equal(await readSavedInbox(storage), null);
  await assert.doesNotReject(saveInbox({ runs: [] }, undefined));
});
