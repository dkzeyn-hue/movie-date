'use strict';

const config = require('../config');

/**
 * Formats an ISO 8601 duration (e.g. "PT1H23M45S") into "1:23:45" or "4:12".
 */
function formatIsoDuration(iso) {
  if (!iso || typeof iso !== 'string') return '';
  const match = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso);
  if (!match) return '';
  const hours = parseInt(match[1] || '0', 10);
  const mins = parseInt(match[2] || '0', 10);
  const secs = parseInt(match[3] || '0', 10);
  const pad = (n) => String(n).padStart(2, '0');
  if (hours > 0) return `${hours}:${pad(mins)}:${pad(secs)}`;
  return `${mins}:${pad(secs)}`;
}

/**
 * Searches YouTube via the official YouTube Data API v3 on the backend.
 * Never exposes the API key to browser JavaScript.
 */
async function searchYouTube(query, maxResults = 10) {
  if (!config.youtubeApiKey) {
    return {
      configured: false,
      items: [],
      message:
        'YouTube keyword search requires YOUTUBE_API_KEY on the server. Paste a YouTube URL or video ID instead.',
    };
  }

  const trimmed = String(query || '').trim().slice(0, 120);
  if (!trimmed) {
    return { configured: true, items: [] };
  }

  const limit = Math.max(1, Math.min(20, Number(maxResults) || 10));
  const searchParams = new URLSearchParams({
    part: 'snippet',
    type: 'video',
    videoEmbeddable: 'true',
    maxResults: String(limit),
    q: trimmed,
    key: config.youtubeApiKey,
  });

  const searchRes = await fetch(`https://www.googleapis.com/youtube/v3/search?${searchParams}`);
  if (!searchRes.ok) {
    const errText = await searchRes.text().catch(() => '');
    const err = new Error('YouTube search request failed.');
    err.status = searchRes.status === 403 ? 429 : 502;
    err.detail = errText.slice(0, 200);
    throw err;
  }

  const searchData = await searchRes.json();
  const rawItems = searchData.items || [];
  const videoIds = rawItems.map((it) => it.id && it.id.videoId).filter(Boolean);

  // Fetch durations & embeddability flags in one batched request
  const detailsMap = new Map();
  if (videoIds.length > 0) {
    const videosParams = new URLSearchParams({
      part: 'contentDetails,status',
      id: videoIds.join(','),
      key: config.youtubeApiKey,
    });
    const vidRes = await fetch(`https://www.googleapis.com/youtube/v3/videos?${videosParams}`);
    if (vidRes.ok) {
      const vidData = await vidRes.json();
      for (const v of vidData.items || []) {
        detailsMap.set(v.id, {
          duration: formatIsoDuration(v.contentDetails && v.contentDetails.duration),
          embeddable: v.status ? v.status.embeddable !== false : true,
        });
      }
    }
  }

  const items = rawItems
    .map((it) => {
      const videoId = it.id && it.id.videoId;
      if (!videoId) return null;
      const details = detailsMap.get(videoId) || { duration: '', embeddable: true };
      if (!details.embeddable) return null;
      const sn = it.snippet || {};
      const thumb =
        (sn.thumbnails && (sn.thumbnails.medium || sn.thumbnails.high || sn.thumbnails.default)) ||
        {};
      return {
        videoId,
        title: sn.title || 'Untitled YouTube Video',
        channelTitle: sn.channelTitle || '',
        thumbnail: thumb.url || '',
        duration: details.duration,
      };
    })
    .filter(Boolean);

  return { configured: true, items };
}

/**
 * Fetches minimal metadata for a single YouTube video ID when YOUTUBE_API_KEY is configured.
 * Returns null gracefully if key is absent or lookup fails.
 */
async function getYouTubeVideoInfo(videoId) {
  if (!config.youtubeApiKey || !videoId) return null;
  try {
    const params = new URLSearchParams({
      part: 'snippet,contentDetails,status',
      id: videoId,
      key: config.youtubeApiKey,
    });
    const res = await fetch(`https://www.googleapis.com/youtube/v3/videos?${params}`);
    if (!res.ok) return null;
    const data = await res.json();
    const item = data.items && data.items[0];
    if (!item) return null;
    return {
      videoId,
      title: (item.snippet && item.snippet.title) || 'YouTube Video',
      channelTitle: (item.snippet && item.snippet.channelTitle) || '',
      duration: formatIsoDuration(item.contentDetails && item.contentDetails.duration),
      embeddable: item.status ? item.status.embeddable !== false : true,
    };
  } catch {
    return null;
  }
}

module.exports = {
  formatIsoDuration,
  searchYouTube,
  getYouTubeVideoInfo,
};
