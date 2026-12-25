const STORE = "saved-inbox";

// Keeps the last inbox readable in this browser while the database is unavailable.
// Nothing here is ever sent back: decisions still need the live database.
export async function saveInbox({ runs, channelLogos }, storage = globalThis.caches) {
  try {
    const cache = await storage.open(STORE);
    await cache.put("/saved-inbox", new Response(JSON.stringify({ runs, channelLogos, savedAt: new Date().toISOString() })));
  } catch {}
}

export async function readSavedInbox(storage = globalThis.caches) {
  try {
    const saved = await (await (await storage.open(STORE)).match("/saved-inbox")).json();
    if (!Array.isArray(saved.runs)) return null;
    const when = new Date(saved.savedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    return { ...saved, note: ` Showing the inbox saved on ${when}. Decisions cannot be saved until the live inbox is back.` };
  } catch {
    return null;
  }
}

export async function forgetInbox(storage = globalThis.caches) {
  try { await storage.delete(STORE); } catch {}
}
