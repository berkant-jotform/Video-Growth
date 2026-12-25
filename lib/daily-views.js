import { ensureSchema, getSql } from "@/lib/db.js";

// YouTube gives only a running total, so the effect of a new title can be measured later only if each day is saved now.
export async function recordDailyViews(records, today = new Date()) {
  const since = new Date(today.getTime() - 90 * 86400000).toISOString().slice(0, 10);
  const views = new Map(records.filter(record => record.videoId && Number.isFinite(record.youtubeViews) && record.startDate >= since)
    .map(record => [record.videoId, record.youtubeViews]));
  if (!views.size) return 0;
  await ensureSchema();
  const sql = getSql();
  // Created here so adding it does not replay the whole schema on the live database.
  await sql`CREATE TABLE IF NOT EXISTS video_daily_views (
    video_id TEXT NOT NULL, day DATE NOT NULL, views BIGINT NOT NULL, PRIMARY KEY (video_id, day))`;
  await sql`INSERT INTO video_daily_views (video_id, day, views)
    SELECT video_id, ${today.toISOString().slice(0, 10)}::date, views
    FROM unnest(${[...views.keys()]}::text[], ${[...views.values()]}::bigint[]) AS seen(video_id, views)
    ON CONFLICT (video_id, day) DO UPDATE SET views = EXCLUDED.views`;
  return views.size;
}
