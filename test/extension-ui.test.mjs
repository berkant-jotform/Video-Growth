import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import * as core from "../extension/reliability-core.js";

const require = createRequire(import.meta.url);
const playwright = process.env.PLAYWRIGHT_MODULE;

test("popup uses worker-resolved editor IDs and cannot turn partial or uncertain Auto coverage green", async () => {
  const watcherTabs = ["Jotform", "Apps", "Sign", "Podcast"].map((label, i) => ({
    label, url: "https://studio.youtube.com/channel/UCabcdefghijk" + i
  }));
  const ids = watcherTabs.map(core.watcherId);
  const scope = { channels: watcherTabs.map(t => t.label), testType: "all" };
  const receipts = core.channelReceipts(ids.map((channelId, i) => ({
    ok: true, diagnostics: { channelId, readMethod: i ? "unread" : "empty" }
  })), { watcherTabs, scope, scanId: "scan" });
  const lastScan = { scanId: "scan", status: "partial", receipts };
  const control = { ok: true, configured: true, lastScan, primaryId: ids[0], openIds: ids };
  let unavailable = null;
  let stored = {};
  const calls = [];
  const element = () => ({ style: { setProperty() {} }, dataset: {}, children: [], append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; }, setAttribute() {} });
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= element(), createElement: element, querySelectorAll: () => [] };
  const chrome = {
    storage: { local: { get: async () => stored }, onChanged: { addListener() {} } },
    runtime: { getManifest: () => ({}), sendMessage: async (message) => {
      calls.push(message);
      if (message.type === "get-control-status") return control;
      if (message.type === "scan-studio-tab") return lastScan;
      return unavailable || { ok: true, watcherTabs };
    } }
  };
  const popup = readFileSync(new URL("../extension/popup.js", import.meta.url), "utf8");
  const context = vm.createContext({ ...core, document, chrome });
  await vm.runInContext(popup.replace(/^import [^;]+;/, ""), context);
  assert.equal(nodes.ratio.textContent, "1/4");
  assert.equal(nodes.healthTitle.textContent, "Partial coverage");
  control.openIds = [ids[0]];
  control.unresolvedEditors = 3;
  await context.render();
  assert.equal(nodes.ratio.textContent, "—");
  assert.match(nodes.healthText.textContent, /editors/);
  control.unresolvedEditors = 0;
  await context.render();
  assert.equal(nodes.healthTitle.textContent, "Partial coverage");
  lastScan.status = "completed";
  lastScan.receipts = receipts.slice(0, 1);
  await context.render();
  assert.equal(nodes.ratio.textContent, "1/1");
  assert.equal(nodes.healthTitle.textContent, "Monitoring verified");
  unavailable = { ok: false, code: "database_quota_exceeded", offlineCapture: true };
  lastScan.diagnosis = { code: "offline_capture", message: "1 of 1 open Studio channels read locally." };
  lastScan.receipts = [{ ...receipts[0], committed: false, status: "partial", deferred: 3 }];
  control.pending = { count: 3, unscopedCount: 1, deadCount: 2 };
  assert.equal(nodes.queued.hidden, true);
  stored = { pendingConnectorEvents: [{ key: "one", event: { channelId: "UC" + "a".repeat(22), channel: "Apps", videoId: "abcdefghijk",
    videoTitle: "A finished test", testType: "title", detectedOutcome: "performed_same", rawText: "A/B test performed well for all" } }] };
  await context.render();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(nodes.queued.hidden, false);
  const [[title, note]] = nodes.queuedList.children.map(line => line.children[0].children);
  assert.deepEqual([title.href, title.textContent, note.textContent],
    ["https://studio.youtube.com/video/abcdefghijk/edit", "A finished test", "Apps · title · performed same"]);
  assert.equal(nodes.healthTitle.textContent, "Dashboard quota reached");
  assert.equal(nodes.primaryTitle.textContent, "Check open tabs");
  assert.equal(context.receiptState(lastScan, lastScan.receipts[0]), "Read locally");
  await nodes.smartStart.onclick();
  assert.equal(calls.find(message => message.type === "scan-studio-tab").openTabsOnly, true);
  assert.equal(nodes.summary.textContent, "3 awaiting delivery · 1 held without scope · 2 failed deliveries");
  unavailable = { ok: false, error: "Failed to fetch" };
  await context.render();
  assert.equal(nodes.primaryTitle.textContent, "Retry status");
  unavailable = { ok: false, code: "connection_rejected", error: "Expired token" };
  await context.render();
  assert.equal(nodes.primaryTitle.textContent, "Connection settings");
});

test("isolated popup and options workflows at Chrome sizes", { skip: !playwright && "Set PLAYWRIGHT_MODULE to the local Playwright package" }, async t => {
  const browser = await require(playwright).chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    args: ["--disable-background-networking"]
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 600 }, reducedMotion: "reduce", serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(1);
    if (url.origin !== "https://watcher.invalid" || !/^(popup|options)\.(html|js)$|^extension\.css$|^reliability-core\.js$|^icons\/icon-48\.png$/.test(path)) {
      errors.push("Unexpected URL: " + url.origin);
      return route.abort();
    }
    return route.fulfill({ path: fileURLToPath(new URL("../extension/" + path, import.meta.url)) });
  });
  await page.addInitScript(() => {
    const watcherTabs = ["Jotform", "AI Agents Podcast", "Apps", "Sign"].map((label, i) => ({
      label, url: "https://studio.youtube.com/channel/UCabcdefghijk" + i
    }));
    const checkedAt = new Date(Date.now() - 120000).toISOString();
    const receipts = watcherTabs.map((item, i) => ({
      scanId: "one", channel: item.label, checkedAt, readMethod: i ? "rows" : "empty",
      expectedChannelId: "UCabcdefghijk" + i, observedChannelId: "UCabcdefghijk" + i,
      committed: true, readVerified: true, status: "checked", candidates:i, accepted: i, duplicate: 0
    }));
    const mode = location.search.slice(1);
    if (mode === "partial") {
      receipts[1].observedChannelId = "UCwrongchannel";
      receipts[2].deferred = 1;
      receipts.pop();
    }
    if (mode === "stale") {
      watcherTabs[0].label = "LongChannelName".repeat(8);
      receipts[0].checkedAt = "2001-01-01";
      receipts[1].scope = {testType: "thumbnail"};
      receipts[2].readVerified = false;
      receipts[3].committed = false;
    }
    const scan = { receipts, scanId: "one", status: mode === "partial" ? "partial" : "completed" };
    const sync = { appUrl: "https://video-growth.vercel.app", actorName: "Test" };
    const local = { lastStudioScanAt: checkedAt, connectorToken: "synthetic-browser-token" };
    window.calls = [];
    window.chrome = {
      storage: {
        local: { get: async () => local, set: async data => Object.assign(local, data) },
        sync: { get: async () => sync, set: async data => { window.calls.push("save"); Object.assign(sync, data); } },
        onChanged: { addListener(fn) { window.notifyPopup = fn; } }
      },
      runtime: {
        getManifest: () => ({ version: "2.0.0" }),
        openOptionsPage: () => window.calls.push("settings"),
        sendMessage: async msg => {
          window.calls.push(msg.type);
          if (msg.type === "get-control-status") return { ok: true, configured: mode !== "setup", lastScan: scan,
            openIds: watcherTabs.slice(0, mode === "personal" ? 1 : mode === "partial" ? 3 : 4)
              .map(item => item.url.split("/").pop()),
            primaryId: mode === "personal" ? "UCabcdefghijk0" : "" };
          if (msg.type === "get-connector-config") return {
            ok: true, watcherTabs: mode === "setup" ? [] : watcherTabs,
            channels: mode === "missing" ? ["Jotform", "Boards"] : []
          };
          if (msg.type === "send-heartbeat") return { ok: true };
          if (msg.type === "scan-studio-tab" && mode === "full") {
            window.notifyPopup({studioProgress:{newValue:{
              channels:["UCabcdefghijk0","UCabcdefghijk1"],message:"Checking Jotform and AI Agents Podcast (1-2 of 4)"
            }}}, "local");
            return new Promise(resolve=>{window.finishCheck=()=>resolve(scan);});
          }
          return scan;
        }
      }
    };
  });
  async function layout(fit = false) {
    const metrics = await page.evaluate(() => ({
      height: document.documentElement.scrollHeight,
      width: document.documentElement.scrollWidth,
      clipped: [...document.querySelectorAll("button, small, strong, .badge, h2, p, summary, label, dd")].filter(el =>
        el.clientWidth && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1)).map(el => el.textContent)
    }));
    assert.deepEqual(metrics.clipped, []);
    assert.ok(metrics.width <= page.viewportSize().width);
    if (fit) assert.ok(metrics.height <= page.viewportSize().height);
    return metrics;
  }
  for (const [mode, ratio] of [["full", "4/4"], ["partial", "1/4"], ["stale", "0/4"], ["setup", "—"], ["missing", "4/5"], ["personal","1/1"]]) {
    await page.goto("https://watcher.invalid/popup.html?" + mode);
    await page.waitForSelector("#smartStart:enabled");
    assert.equal(await page.textContent("#ratio"), ratio);
    if (mode==="full") assert.match(await page.locator(".channel small").first().innerText(),/No A\/B finishes found/);
    if (mode === "missing") assert.equal(await page.locator(".badge").last().textContent(), "Needs ID");
    t.diagnostic(mode + " " + JSON.stringify(await layout(true)));
    if (mode === "personal") {
      assert.equal(await page.textContent("#primaryTitle"),"Check now");
      assert.deepEqual(await page.locator(".badge").allTextContents(),["Verified","On demand","On demand","On demand"]);
      assert.equal(await page.locator(".channel button").count(),3);
      await page.click("#smartStart");
      assert.ok(await page.evaluate(()=>calls.includes("scan-studio-tab") && !calls.includes("open-watcher-tabs")));
      await page.click("summary");
      assert.ok(await page.isVisible("#openAll"));
      await layout();
      await page.click(".channel button");
      assert.ok(await page.evaluate(()=>calls.includes("open-watcher-tabs")));
    }
    if (mode === "full") {
      await page.click("#smartStart");
      assert.match(await page.textContent("#healthText"),/1-2 of 4/);
      assert.equal(await page.getByText("Checking",{exact:true}).count(),2);
      await layout(true);
      await page.evaluate(()=>window.finishCheck());
      await page.waitForSelector("#smartStart:enabled");
      assert.equal(await page.textContent("#healthTitle"),"All channels verified");
    }
    if (mode === "partial") {
      assert.match(await page.locator(".channel small").nth(1).innerText(),/Check Studio account/);
      assert.match(await page.locator(".channel small").nth(2).innerText(),/Delivery pending/);
      assert.deepEqual(await page.locator(".badge").allTextContents(), ["Verified", "Partial", "Partial", "Unchecked"]);
      await page.click("#smartStart");
      assert.ok(await page.evaluate(() => calls.includes("open-watcher-tabs")));
      await page.click("summary");
      await page.click("#scan");
      await layout();
      await page.locator(".log").last().scrollIntoViewIfNeeded();
      assert.equal(await page.locator(".log").count(), 3);
    }
    if (mode === "setup") {
      await page.click("#smartStart");
      assert.ok(await page.evaluate(() => calls.includes("settings")));
    }
  }
  for (const width of [320, 1024]) {
    await page.setViewportSize({ width, height: 740 });
    await page.goto("https://watcher.invalid/options.html");
    await page.waitForSelector("#save:enabled");
    await layout(true);
    await page.click("#toggleToken");
    assert.equal(await page.getAttribute("#connectorToken", "type"), "text");
    await page.click("#heartbeat");
    assert.deepEqual(await page.evaluate(() => calls), ["send-heartbeat"]);
    await page.fill("#actorName", "");
    await page.click("#save");
    assert.equal(await page.isDisabled("#heartbeat"), true);
    await page.fill("#actorName", "Reviewer");
    await page.click("#save");
    assert.deepEqual(await page.evaluate(() => calls), ["send-heartbeat", "save", "send-heartbeat"]);
    assert.equal(await page.getAttribute("#connectorToken", "type"), "password");
  }
  assert.deepEqual(errors, []);
});
