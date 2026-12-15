export function studioDestination(run) {
  const knownChannel = /^UC[\w-]{22}$/.test(run.youtubeChannelId || "");
  // All candidate attempts can share a video without proving which attempt finished.
  // Use the verifier's target for navigation only, never to assign a decision.
  const videoId = run.videoId || (knownChannel && run.queueStatus === "possible_finish" && run.verificationVideoId);
  if (!run.uncertainVideo && typeof videoId === "string" && /^[\w-]{11}$/.test(videoId)) {
    return `https://studio.youtube.com/video/${videoId}/edit`;
  }
  if (knownChannel) return `https://studio.youtube.com/channel/${run.youtubeChannelId}/videos`;
  return "https://studio.youtube.com/";
}
