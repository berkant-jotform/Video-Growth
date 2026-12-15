import { after } from "next/server.js";
import { drainAlerts } from "./alert-outbox.js";

// Delivery failures never roll back an already acknowledged Studio receipt.
export function dispatchAlerts() {
  if (process.env.DISABLE_FINISH_ALERTS === "1") return;
  try {
    after(async () => {
      try { await drainAlerts(); }
      catch { console.error("Finish alert check failed. Pending deliveries will be checked again."); }
    });
  } catch {
    // Outside a request (route tests and offline replay), never contact providers.
  }
}
