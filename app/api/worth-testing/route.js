import { requireSession } from "@/lib/auth.js";
import { extractVideoId } from "@/lib/domain.mjs";
import { badRequest, errorJson, json } from "@/lib/http.js";
import { revisionRead } from "@/lib/revision-read.mjs";
import { checkRunningTests, checkVideo } from "@/lib/worth-testing-data.js";

export const runtime = "nodejs";
export const maxDuration = 60;

const readRunning = revisionRead(checkRunningTests, { ttlMs: 60 * 60000 });

export async function GET(request) {
  try {
    await requireSession();
    const link = new URL(request.url).searchParams.get("video");
    const headers = { "Cache-Control": "private, no-store" };
    if (link === null) return json({ ok: true, videos: await readRunning("running") }, { headers });
    const videoId = /^[\w-]{11}$/.test(link.trim()) ? link.trim() : extractVideoId(link);
    if (!/^[\w-]{11}$/.test(videoId)) throw badRequest("Paste a YouTube video link.");
    return json({ ok: true, ...await checkVideo(videoId) }, { headers });
  } catch (error) {
    return errorJson(error);
  }
}
