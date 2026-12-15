function fold(value) {
  return String(value ?? "").normalize("NFC").toLowerCase().replace(/i\u0307/g, "i").trim();
}

export function normalizeSearch(value) {
  return fold(value).replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim();
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

// Only read an ID from the video route or its named parameter. Channel IDs,
// playlist IDs, tracking parameters and arbitrary URLs are not video IDs.
function linkedVideoId(raw) {
  if (!/^(?:https?:\/\/|\/\/)?(?:[\w-]+\.)*(?:youtube(?:-nocookie)?\.com|youtu\.be)\//i.test(raw)) return null;
  try {
    const link = raw.replace(/&amp;/gi, "&");
    const url = new URL(/^https?:/i.test(link) ? link : "https://" + link.replace(/^\/\//, ""));
    const path = url.pathname.split("/").filter(Boolean);
    const segment = index => decodeURIComponent(path[index] || "");
    const host = url.hostname;
    if (host === "youtu.be" || host === "www.youtu.be") return segment(0);
    if (host === "studio.youtube.com") {
      const index = path.indexOf("video");
      if (index !== -1) return segment(index + 1);
      return url.searchParams.get("videoId") || url.searchParams.get("video_id") || url.searchParams.get("v") || "";
    }
    if (host === "youtube.com" || host.endsWith(".youtube.com") ||
        host === "youtube-nocookie.com" || host === "www.youtube-nocookie.com") {
      if (path[0] === "watch") return url.searchParams.get("v") || segment(1);
      if (["shorts", "live", "embed", "v", "e"].includes(path[0])) return segment(1);
    }
  } catch {
    // Incomplete or malformed pasted URLs must not interrupt typing.
  }
  return "";
}

export function variantSearchFields(options = {}) {
  return ["A", "B", "C"].flatMap(slot => {
    const value = options?.[slot];
    if (typeof value === "string") return [value];
    if (!value || typeof value !== "object") return [];
    return [value.text, value.title, value.label, value.url, value.thumbnailUrl, value.imageUrl]
      .filter(field => typeof field === "string");
  });
}

export function matchesVideoSearch(query, videoId, fields) {
  const raw = String(query ?? "").trim();
  if (!raw) return true;
  // IDs are case-sensitive. Never fold '-' and '_' into the same separator.
  const id = String(videoId ?? "").trim();
  if (raw === id) return true;
  const linked = linkedVideoId(raw);
  if (linked !== null) return VIDEO_ID.test(linked) && linked === id;
  if (VIDEO_ID.test(raw)) {
    // Preserve ordinary eleven-letter searches and names like Product2026.
    if (fold(id) === fold(raw) || !/^[A-Z]?[a-z]+(?:\d{4})?$/.test(raw)) return false;
  } else if (id.includes(raw)) {
    return true;
  }
  const text = normalizeSearch(raw);
  if (!text) return fields.some(field => fold(field).includes(fold(raw)));
  return fields.some(field => normalizeSearch(field).includes(text));
}
