"use client";

import { useEffect, useRef, useState } from "react";

// Do not reorder a list under an active reviewer or interrupt a foreground read.
export function useQueueSync({ blocked, refresh, refreshAt = Infinity }) {
  const stamp = useRef("");
  const latest = useRef(null);
  const [delayed, setDelayed] = useState(false);
  useEffect(() => {
    latest.current = {blocked, refresh, refreshAt};
  });
  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    let requested = 0;
    function paused() {
      return controller.signal.aborted || document.hidden || latest.current.blocked;
    }
    async function sync() {
      if (paused() || busy || !stamp.current || Date.now() - requested < 5000) return;
      requested = Date.now();
      busy = true;
      try {
        const response = await fetch("/api/queue/stamp", {
          cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)])
        });
        const data = await response.json();
        if (paused()) return;
        if (!response.ok || !data.ok || !data.stamp) throw new Error("No queue stamp");
        // A verification can time out without another database write.
        if (data.stamp !== stamp.current || Date.now() >= latest.current.refreshAt) {
          const read = await latest.current.refresh({ notify:true, background:true });
          if (!read.ok && !read.cancelled) throw new Error("Refresh failed");
        }
        if (!controller.signal.aborted) setDelayed(false);
      } catch {
        if (!controller.signal.aborted) setDelayed(true);
      } finally {
        busy = false;
      }
    }
    const interval = window.setInterval(sync, 60000);
    document.addEventListener("visibilitychange", sync);
    window.addEventListener("focus", sync);
    window.addEventListener("online", sync);
    return () => {
      controller.abort();
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", sync);
      window.removeEventListener("focus", sync);
      window.removeEventListener("online", sync);
    };
  }, []);
  return {
    delayed,
    published(value) {
      stamp.current = value || "";
      setDelayed(false);
    }
  };
}
