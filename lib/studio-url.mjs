export function studioDestination(run) {
  if (!run.uncertainVideo && /^[\w-]{11}$/.test(run.videoId || "")) return `https://studio.youtube.com/video/${run.videoId}/edit`;
  if (/^UC[\w-]{22}$/.test(run.youtubeChannelId || "")) return `https://studio.youtube.com/channel/${run.youtubeChannelId}/videos`;
  return "https://studio.youtube.com/";
}
