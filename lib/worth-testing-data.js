import { ensureSchema, getSql } from "@/lib/db.js";
import { getAppConfig } from "@/lib/config.js";
import { fetchYouTubeViews } from "@/lib/youtube.js";
import { readFinishedTests } from "./insights-data.js";
import { titleIdeas } from "./title-ideas.mjs";
import { dailyViews, worthTesting } from "./worth-testing.mjs";

async function pastTests(apiKey) {
  const tests = (await readFinishedTests("finished")).filter(test => test.videoId);
  const views = await fetchYouTubeViews(tests.map(test => test.videoId), apiKey);
  return tests.flatMap(test => {
    const perDay = views[test.videoId] ? dailyViews(views[test.videoId]) : null;
    return perDay === null ? [] : [{ perDay, answered: test.result !== "inconclusive" }];
  });
}

export async function checkVideo(videoId) {
  const { youtubeApiKey } = await getAppConfig();
  if (!youtubeApiKey) throw Object.assign(new Error("Add a YouTube API key in Settings first."), { status: 409 });
  const video = (await fetchYouTubeViews([videoId], youtubeApiKey))[videoId];
  const perDay = video ? dailyViews(video) : null;
  if (perDay === null) throw Object.assign(new Error("YouTube did not return views for this video. It may be private."), { status: 404 });
  return { title: video.title, ...worthTesting(perDay, await pastTests(youtubeApiKey)),
    ideas: titleIdeas(video.title, await readFinishedTests("finished")) };
}

export async function checkRunningTests() {
  await ensureSchema();
  const { youtubeApiKey } = await getAppConfig();
  if (!youtubeApiKey) return {};
  const rows = await getSql()`SELECT DISTINCT video_id FROM test_runs
    WHERE video_id <> '' AND status = 'running' AND start_date BETWEEN CURRENT_DATE - 14 AND CURRENT_DATE`;
  if (!rows.length) return {};
  const past = await pastTests(youtubeApiKey);
  const views = await fetchYouTubeViews(rows.map(row => row.video_id), youtubeApiKey);
  return Object.fromEntries(Object.entries(views).flatMap(([id, video]) => {
    const perDay = dailyViews(video);
    return perDay === null ? [] : [[id, worthTesting(perDay, past)]];
  }));
}
