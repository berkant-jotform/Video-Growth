import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(new URL("../extension/content.js", import.meta.url), "utf8");
const won = "A/B test won Example: Part One: We updated your video to use the winner";
const same = "A/B test performed well for all Example: Results with very similar performance";
const tie = "A/B test inconclusive Example: The test completed with no winner";
const low = "A/B test inconclusive Example: Not enough views to determine a winner";

function scope(children) {
  const root = {
    querySelectorAll(selector) {
      return children.flatMap(child => [
        ...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)
      ]);
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  };
  for (const child of children) child.parentNode = root;
  return root;
}

function element(tag, text = "", attrs = {}, children = []) {
  const node = scope(children);
  return Object.assign(node, {
    nodeType: 1, localName: tag, innerText: text,
    getAttribute: key => attrs[key] ?? null,
    getBoundingClientRect: () => ({ width: attrs.hidden ? 0 : 100, height: 50 }),
    matches: selector => selector.split(",").some(s => s === "*" || s === tag ||
      Object.entries(attrs).some(([key, value]) => s === "[" + key + "]" || s === "[" + key + "=" + value + "]")),
    closest: selector => node.matches(selector) ? node : node.parentNode?.closest?.(selector)
  });
}

function fixture(...nodes) {
  const document = Object.assign(scope(nodes), { body: {}, createDocumentFragment: () => scope([]) });
  const context = vm.createContext({
    document, Node: { ELEMENT_NODE: 1 }, URL, Event,
    location: { href: "https://studio.youtube.com/channel/UCtestchannel123" },
    window: { setTimeout() {}, setInterval() {}, getComputedStyle: () => ({}) },
    chrome: { runtime: { onMessage: { addListener() {} } } }
  });
  vm.runInContext(source, context);
  context.delay = async () => {};
  const scrape = async (options = {}) => structuredClone(await context.scrapeStudioNotifications({
    ...context.normalizeRuntimeConfig({}), waitForRowsMs: 0, scrollRounds: 0, ...options
  }));
  return { context, scrape };
}

test("a parser miss leaves independent, canonical evidence across glued rows and scrolls", async () => {
  const panel = element("ytcp-notifications-dialog", "Notifications TodayThumbnail " + won + ".2 days ago" + same + " 4 hours ago");
  const { context, scrape } = fixture(panel);
  context.collectNotificationEvents = () => ({ events: [], rows: 0, labels: 0, incomplete: false });
  context.openNotificationMenu = async () => {
    panel.innerText = tie + " 11 minutes ago";
    return true;
  };
  panel.scrollHeight = 300;
  panel.clientHeight = 100;
  panel.dispatchEvent = () => {
    panel.innerText = panel.scrollTop ? won + " 3 days ago" : low + " 1 week ago";
  };
  const { events, diagnostics } = await scrape({ scrollRounds: 2 });
  assert.deepEqual(events, []);
  assert.equal(diagnostics.readMethod, "unread");
  assert.deepEqual(diagnostics.witness, { readable: true, truncated: false, items: [
    { text: won, age: "2 days ago" }, { text: same, age: "4 hours ago" },
    { text: tie, age: "11 minutes ago" }, { text: low, age: "1 week ago" },
    { text: won, age: "3 days ago" }
  ] });
});

test("empty is readable; absent, blank, hidden and loading surfaces are not", async () => {
  for (const nodes of [[], [element("ytcp-notification-menu")], [element("ytcp-notification-menu", won, { hidden: true })],
    [element("ytcp-notification-menu", "Notifications All Earn Analytics Ideas News Loading...")],
    [element("ytcp-notification-menu", won, { "aria-busy": "true" })]]) {
    const { diagnostics } = await fixture(...nodes).scrape();
    assert.deepEqual(diagnostics.witness, { readable: false, truncated: false, items: [] });
  }
  for (const panel of [element("ytcp-notification-menu", "No notifications yet"),
    element("ytcp-notifications-dialog", "", {}, [element("ytcp-notifications-empty-state")])]) {
    const { diagnostics } = await fixture(panel).scrape();
    assert.deepEqual(diagnostics.witness, { readable: true, truncated: false, items: [] });
  }
});

test("only explicitly marked visible notification labels qualify outside the panel", async () => {
  const { diagnostics } = await fixture(
    element("span", "", { "aria-label": same }),
    element("span", "", { "aria-label": "New notification. " + low, hidden: true }),
    element("span", "", { "aria-label": "New notification. " + won + " 21 days ago" })
  ).scrape({ accessibleLabelsEnabled: false });
  assert.deepEqual(diagnostics.witness, { readable: true, truncated: false, items: [{ text: won, age: "21 days ago" }] });
});

test("shadow text and labels work without parser accessibility support and deduplicate", async () => {
  const panel = element("ytcp-notifications-dialog");
  panel.shadowRoot = scope([
    element("div", won),
    element("span", "", { "aria-label": "Title " + won + ". 23 hours ago" }),
    element("span", "", { "aria-label": same, hidden: true }),
    element("input", "", { "aria-label": low })
  ]);
  panel.shadowRoot.host = panel;
  const { diagnostics, events } = await fixture(panel).scrape({ accessibleLabelsEnabled: false });
  assert.deepEqual(events, []);
  assert.deepEqual(diagnostics.witness, { readable: true, truncated: false, items: [{ text: won, age: "23 hours ago" }] });
});

test("noise, incomplete headings, mismatched evidence and unrelated data never leave the panel", async () => {
  const panel = element("ytcp-notification-menu", [
    "Private comment by someone", "A/B test won Partial 2 days ago",
    "A/B test won Not a winner: The test completed with no winner",
    "A/B test won : We updated your video to use the winner",
    "A/B test won contact@example.test: We updated your video to use the winner",
    "A/B test won Unfinished", "Private: We updated your video to use the winner",
    "Old notice " + same + ". Private comment 7 days ago", "New notification. " + tie + " 1 day ago More"
  ].join("\n"));
  const { diagnostics } = await fixture(panel, element("div", low), element("tp-yt-iron-dropdown", won)).scrape();
  assert.deepEqual(diagnostics.witness, { readable: true, truncated: false, items: [
    { text: same, age: "" }, { text: tie, age: "1 day ago" }
  ] });
});

test("only unique snippets count toward the limit and oversized titles are never clipped into evidence", async () => {
  const panel = element("ytcp-notification-menu", Array.from({ length: 60 }, (_, i) => won.replace("Example", "Title " + i)).join("\n"));
  const { scrape } = fixture(panel);
  const full = (await scrape()).diagnostics.witness;
  assert.equal(full.items.length, 60);
  assert.equal(full.truncated, false);
  panel.innerText += "\n" + same;
  assert.deepEqual((await scrape()).diagnostics.witness, { ...full, truncated: true });
  panel.innerText = won.replace("Example", "x".repeat(201));
  assert.deepEqual((await scrape()).diagnostics.witness, { readable: true, truncated: true, items: [] });
});

test("a failed diagnostic read does not change a real row capture", async () => {
  const { context, scrape } = fixture(element("ytcp-notification-item", won + " 1 hour ago"));
  const baseline = await scrape();
  assert.equal(baseline.events.length, 1);
  context.sampleBellSurfaces = () => { throw new Error("unavailable"); };
  const { events, diagnostics } = await scrape();
  assert.equal(events.length, 1);
  assert.equal(events[0].rawText, won);
  assert.equal(diagnostics.readMethod, "rows");
  assert.equal(diagnostics.truncated, false);
  assert.deepEqual(diagnostics.witness, { readable: false, truncated: true, items: [] });
});
