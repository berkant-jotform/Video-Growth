import assert from "node:assert/strict";
import { test } from "node:test";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const playwright = process.env.PLAYWRIGHT_MODULE;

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
        onChanged: { addListener() {} }
      },
      tabs: { query: async () => watcherTabs.slice(0, mode === "partial" ? 3 : 4) },
      runtime: {
        getManifest: () => ({ version: "2.0.0" }),
        openOptionsPage: () => window.calls.push("settings"),
        sendMessage: async msg => {
          window.calls.push(msg.type);
          if (msg.type === "get-control-status") return { ok: true, configured: mode !== "setup", lastScan: scan };
          if (msg.type === "get-connector-config") return {
            ok: true, watcherTabs: mode === "setup" ? [] : watcherTabs,
            channels: mode === "missing" ? ["Jotform", "Boards"] : []
          };
          if (msg.type === "send-heartbeat") return { ok: true };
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
  for (const [mode, ratio] of [["full", "4/4"], ["partial", "1/4"], ["stale", "0/4"], ["setup", "—"], ["missing", "4/5"]]) {
    await page.goto("https://watcher.invalid/popup.html?" + mode);
    await page.waitForSelector("#smartStart:enabled");
    assert.equal(await page.textContent("#ratio"), ratio);
    if (mode==="full") assert.match(await page.locator(".channel small").first().innerText(),/No A\/B finishes found/);
    if (mode === "missing") assert.equal(await page.locator(".badge").last().textContent(), "Needs ID");
    t.diagnostic(mode + " " + JSON.stringify(await layout(true)));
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
