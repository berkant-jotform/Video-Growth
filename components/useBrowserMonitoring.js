"use client";

import { useCallback, useEffect, useRef, useState } from "react";

// Resolve again at click time: the tab set can change without the page losing focus.
export default function useBrowserMonitoring(enabled) {
  const [monitoring, setMonitoring] = useState(null);
  const revision = useRef(0);
  const read = useCallback(async (primaryId) => {
    const request = ++revision.current;
    const save = primaryId !== undefined;
    const requestId = crypto.randomUUID();
    const result = await new Promise((resolve, reject) => {
      function finish(response) {
        clearTimeout(timer);
        window.removeEventListener("message", receive);
        if (response?.ok && Array.isArray(response.channels) && Array.isArray(response.ids)) resolve(response);
        else reject(new Error(response?.error || "Could not verify this browser's monitored channels."));
      }
      function receive(event) {
        const data = event.data;
        if (event.source === window && event.origin === location.origin &&
            data?.source === "youtube-ab-tests-extension" && data.requestId === requestId) finish(data.response);
      }
      const timer = setTimeout(() => finish(null), save ? 20000 : 8000);
      window.addEventListener("message", receive);
      window.postMessage({ source:"youtube-ab-tests-app", requestId,
        type: save ? "set-monitoring" : "get-monitoring", payload:{ primaryId } }, location.origin);
    });
    if (request === revision.current || save) setMonitoring(result);
    return result;
  }, []);
  useEffect(() => {
    if (!enabled) return;
    const refresh = () => { read().catch(() => {}); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      revision.current++;
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, read]);
  return [monitoring, read];
}
