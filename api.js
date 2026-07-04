// YouTube Data API v3 client. All calls cost 1 quota unit each.
// The API allows CORS from any origin, so this works from a local file or
// any host — no server needed.
const Api = (() => {
  const BASE = 'https://www.googleapis.com/youtube/v3/';
  const MAX_ATTEMPTS = 4;

  class ApiError extends Error {
    constructor(message, { status = 0, reason = '' } = {}) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.reason = reason;
    }
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function ytFetch(endpoint, params, apiKey) {
    const url = new URL(BASE + endpoint);
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, v);
    }
    url.searchParams.set('key', apiKey);

    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let res;
      try {
        res = await fetch(url.toString());
      } catch {
        if (attempt === MAX_ATTEMPTS - 1) {
          throw new ApiError('Network error reaching googleapis.com', { reason: 'network' });
        }
        await sleep(1000 * 2 ** attempt);
        continue;
      }
      if (res.ok) return res.json();

      let message = `HTTP ${res.status}`;
      let reason = '';
      try {
        const body = await res.json();
        message = (body && body.error && body.error.message) || message;
        reason = (body && body.error && body.error.errors && body.error.errors[0] && body.error.errors[0].reason) || '';
      } catch {
        // non-JSON error body
      }

      if (res.status === 404) {
        throw new ApiError(message, { status: 404, reason: reason || 'notFound' });
      }
      if (res.status === 403 && /quota|dailyLimit|rateLimit/i.test(reason)) {
        throw new ApiError('YouTube API quota exceeded (resets at midnight Pacific Time)', {
          status: 403,
          reason: 'quotaExceeded',
        });
      }
      if (res.status === 400 && /keyInvalid|badRequest/i.test(reason) && /api key/i.test(message)) {
        throw new ApiError('API key not valid. Check it in Settings.', { status: 400, reason: 'keyInvalid' });
      }
      if (res.status === 400 || res.status === 403) {
        throw new ApiError(message, { status: res.status, reason });
      }
      // 429 / 5xx: exponential backoff, then give up.
      if (attempt === MAX_ATTEMPTS - 1) {
        throw new ApiError(message, { status: res.status, reason: reason || 'server' });
      }
      await sleep(1000 * 2 ** attempt);
    }
    throw new ApiError('Unreachable', { reason: 'internal' });
  }

  function firstChannel(data) {
    const item = data && data.items && data.items[0];
    if (!item) return null;
    const sn = item.snippet || {};
    return {
      id: item.id,
      title: sn.title || '',
      avatar: (sn.thumbnails && sn.thumbnails.default && sn.thumbnails.default.url) || '',
    };
  }

  // All three lookups return {id, title, avatar} or null when nothing matches.
  async function lookupHandle(handle, apiKey) {
    try {
      return firstChannel(await ytFetch('channels', { part: 'id,snippet', forHandle: handle }, apiKey));
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async function lookupUsername(username, apiKey) {
    try {
      return firstChannel(await ytFetch('channels', { part: 'id,snippet', forUsername: username }, apiKey));
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  async function lookupChannelId(id, apiKey) {
    try {
      return firstChannel(await ytFetch('channels', { part: 'id,snippet', id }, apiKey));
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  // Snippets for up to 50 channel ids per call (avatar backfill).
  async function channelsByIds(ids, apiKey) {
    const data = await ytFetch('channels', { part: 'snippet', id: ids.join(','), maxResults: 50 }, apiKey);
    return data.items || [];
  }

  // One page of a playlist. Throws ApiError(status 404) for missing playlists —
  // including UULF playlists of channels with zero long-form uploads.
  async function playlistPage(playlistId, pageToken, apiKey) {
    return ytFetch(
      'playlistItems',
      { part: 'snippet,contentDetails', maxResults: 50, playlistId, pageToken },
      apiKey,
    );
  }

  // Details for up to 50 video ids (duration + view count enrichment).
  async function videoDetails(ids, apiKey) {
    return ytFetch('videos', { part: 'contentDetails,statistics', id: ids.join(',') }, apiKey);
  }

  return { ApiError, lookupHandle, lookupUsername, lookupChannelId, channelsByIds, playlistPage, videoDetails };
})();
