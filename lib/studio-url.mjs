export function studioCandidateVideoId(run) {
  if (run.videoId || run.uncertainVideo || !/^UC[\w-]{22}$/.test(run.youtubeChannelId || "") ||
      !/^[\w-]{11}$/.test(run.verificationVideoId || "")) return "";
  return run.verificationVideoId;
}

export function studioDestination(run) {
  const knownChannel = /^UC[\w-]{22}$/.test(run.youtubeChannelId || "");
  // All candidate attempts can share a video without proving which attempt finished.
  // Use the verifier's target for navigation only, never to assign a decision.
  const videoId = (!run.uncertainVideo && run.videoId) || studioCandidateVideoId(run);
  if (typeof videoId === "string" && /^[\w-]{11}$/.test(videoId)) {
    return `https://studio.youtube.com/video/${videoId}/edit`;
  }
  if (knownChannel) return `https://studio.youtube.com/channel/${run.youtubeChannelId}/videos`;
  return "https://studio.youtube.com/";
}
