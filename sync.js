// Sync engine.
//
// Source playlists: always the undocumented UULF ("long form") variant —
// channel id UCxxxx -> playlist UULFxxxx — which is exactly the channel's
// Videos tab: regular uploads only, no Shorts, no livestreams/VODs. If UULF
// 404s for a channel, the channel is flagged in Settings; we deliberately do
// NOT fall back to the raw UU playlist because that would reintroduce Shorts
// and streams.
const Sync = (() => {
  const SYNC_MIN_INTERVAL_MS = 55 * 60 * 1000; // at most one auto sync per hour
  const LOCK_TTL_MS = 2 * 60 * 1000;

  // Make stored resolutions complete: seed from channels.js once (first launch
  // only), then resolve any 'pending' entries. Quota/key errors propagate.
  async function ensureResolutions(apiKey, onProgress) {
    const s = await Store.getAll();
    const resolutions = { ...s.resolutions };

    if (!s.seeded) {
      for (const e of CF_CHANNELS) {
        if (!resolutions[e.name]) {
          resolutions[e.name] = { name: e.name, status: 'pending', handle: e.handle, id: e.id };
        }
      }
      await Store.set({ resolutions, seeded: true });
    }

    const pending = Object.values(resolutions).filter((r) => r.status === 'pending');
    let i = 0;
    for (const entry of pending) {
      i++;
      if (onProgress) onProgress({ phase: 'resolve', index: i, total: pending.length, name: entry.name });
      resolutions[entry.name] = {
        name: entry.name,
        handle: entry.handle,
        ...(await Resolve.resolveChannel(entry, apiKey)),
      };
      await Store.set({ resolutions }); // persist incrementally: quota death keeps progress
    }
    return resolutions;
  }

  // Change/confirm a channel's resolution. Cleans up videos of a previously
  // resolved different id so the feed never shows orphans.
  async function setResolution(name, res) {
    const s = await Store.getAll();
    const resolutions = { ...s.resolutions };
    const syncState = { ...s.syncState };
    const old = resolutions[name];
    if (old && old.id && res.id && old.id !== res.id) {
      await DB.deleteChannelVideos(old.id);
      delete syncState[old.id];
    }
    resolutions[name] = { ...res, name };
    await Store.set({ resolutions, syncState });
  }

  // Add a channel from user input: {id} | {handle, name?} | {name}. Resolved
  // channels are keyed by their real title and cold-synced immediately.
  async function addChannel(input, onProgress) {
    const s = await Store.getAll();
    const key = s.apiKey;

    const uniqueName = (title) => {
      let name = title;
      let n = 2;
      while (s.resolutions[name]) name = `${title} (${n++})`;
      return name;
    };
    const findDup = (id) =>
      Object.values(s.resolutions).find((r) => r.id === id || r.candidateId === id);

    let found = null;
    if (input.id) found = await Api.lookupChannelId(input.id, key);
    if (!found && input.handle) found = await Api.lookupHandle(input.handle, key);

    if (found) {
      const dup = findDup(found.id);
      if (dup) return { error: 'duplicate', name: dup.name };
      const name = uniqueName(found.title);
      await setResolution(name, { status: 'ok', ...found, via: 'added' });
      const synced = await syncOneChannel(name, onProgress);
      return { name, synced };
    }

    if (input.name) {
      const result = await Resolve.resolveChannel({ name: input.name }, key);
      const rid = result.id || result.candidateId;
      if (rid) {
        const dup = findDup(rid);
        if (dup) return { error: 'duplicate', name: dup.name };
      }
      const name = uniqueName(result.title || input.name);
      await setResolution(name, result);
      if (result.status === 'ok') {
        return { name, synced: await syncOneChannel(name, onProgress) };
      }
      return { name, needsAttention: true };
    }
    return { error: 'not-found' };
  }

  // Remove a channel and delete its cached videos.
  async function removeChannel(name) {
    const s = await Store.getAll();
    const resolutions = { ...s.resolutions };
    const syncState = { ...s.syncState };
    const r = resolutions[name];
    if (!r) return;
    if (r.id) {
      await DB.deleteChannelVideos(r.id);
      delete syncState[r.id];
    }
    delete resolutions[name];
    await Store.set({ resolutions, syncState });
  }

  function itemToVideo(item, res) {
    const sn = item.snippet;
    const cd = item.contentDetails;
    // Deleted/private videos have no videoPublishedAt and placeholder titles.
    if (!cd || !cd.videoId || !cd.videoPublishedAt) return null;
    const title = (sn && sn.title) || '';
    if (title === 'Private video' || title === 'Deleted video') return null;
    return {
      videoId: cd.videoId,
      title,
      channelId: res.id,
      channelTitle: res.title || (sn && sn.channelTitle) || '',
      publishedAt: cd.videoPublishedAt,
      thumb: (sn && sn.thumbnails && sn.thumbnails.medium && sn.thumbnails.medium.url) || '',
    };
  }

  // Cold sync: paginate the whole UULF playlist. Incremental: walk newest-first
  // and stop at the first videoId already in the DB.
  async function syncChannel(res, state, apiKey, onProgress) {
    const playlistId = 'UULF' + res.id.slice(2);
    const cold = !(state && state.coldDone);
    const known = cold ? new Set() : await DB.getChannelVideoIds(res.id);
    const collected = [];
    let pageToken;
    let sawKnown = false;

    do {
      let data;
      try {
        data = await Api.playlistPage(playlistId, pageToken, apiKey);
      } catch (e) {
        if (e.status === 404) return { added: 0, error: 'no-longform' };
        throw e;
      }
      for (const item of data.items || []) {
        const v = itemToVideo(item, res);
        if (!v) continue;
        if (!cold && known.has(v.videoId)) {
          sawKnown = true;
          break;
        }
        collected.push(v);
      }
      pageToken = data.nextPageToken;
      if (collected.length && onProgress) {
        onProgress({ phase: 'videos', name: res.name, count: collected.length });
      }
    } while (!sawKnown && pageToken);

    if (collected.length) await DB.putVideos(collected);
    return { added: collected.length };
  }

  // Sync a single channel by name (used by Settings actions and addChannel).
  async function syncOneChannel(name, onProgress) {
    const s = await Store.getAll();
    const r = s.resolutions[name];
    if (!r || r.status !== 'ok') return { added: 0, error: 'not-resolved' };
    const syncState = { ...s.syncState };
    const st = syncState[r.id] || {};
    const result = await syncChannel(r, st, s.apiKey, onProgress);
    syncState[r.id] = result.error
      ? { ...st, name, error: result.error, lastSyncAt: Date.now() }
      : { name, coldDone: true, lastSyncAt: Date.now(), error: null };
    await Store.set({ syncState });
    return result;
  }

  async function enrichMissing(apiKey, onProgress) {
    const all = await DB.getAllVideos();
    const missing = all.filter((v) => v.duration === undefined || v.duration === null);
    for (let i = 0; i < missing.length; i += 50) {
      const batch = missing.slice(i, i + 50);
      const data = await Api.videoDetails(batch.map((v) => v.videoId), apiKey);
      const byId = new Map((data.items || []).map((it) => [it.id, it]));
      for (const v of batch) {
        const it = byId.get(v.videoId);
        v.duration = it ? isoDurationToSeconds(it.contentDetails && it.contentDetails.duration) : -1;
        const views = it && it.statistics && it.statistics.viewCount;
        v.views = views !== undefined && views !== null ? Number(views) : null;
      }
      await DB.putVideos(batch);
      if (onProgress) {
        onProgress({ phase: 'enrich', done: Math.min(i + 50, missing.length), total: missing.length });
      }
    }
    return missing.length;
  }

  function isoDurationToSeconds(iso) {
    if (!iso) return -1;
    const m = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
    if (!m) return -1;
    const d = Number(m[1] || 0);
    const h = Number(m[2] || 0);
    const min = Number(m[3] || 0);
    const sec = Number(m[4] || 0);
    return d * 86400 + h * 3600 + min * 60 + sec;
  }

  // Full sync run: resolutions, then every 'ok' channel, then optional
  // enrichment. Guarded by a min interval (unless force) and a soft lock so
  // two tabs never sync concurrently. Quota/key errors abort the run (state
  // persisted first) and propagate to the caller.
  async function runSync({ force = false, onProgress } = {}) {
    const s = await Store.getAll();
    if (!s.apiKey) return { skipped: 'no-key' };
    const now = Date.now();
    if (!force && now - s.lastGlobalSyncAt < SYNC_MIN_INTERVAL_MS) return { skipped: 'recent' };
    if (now - s.syncLockAt < LOCK_TTL_MS) return { skipped: 'locked' };
    await Store.set({ syncLockAt: now });

    try {
      const resolutions = await ensureResolutions(s.apiKey, onProgress);
      const list = Object.values(resolutions).filter((r) => r.status === 'ok');
      const syncState = { ...(await Store.get('syncState')) };
      const errors = [];
      const seen = new Set();
      let added = 0;
      let i = 0;

      for (const r of list) {
        i++;
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        if (onProgress) onProgress({ phase: 'channel', index: i, total: list.length, name: r.name });
        const st = syncState[r.id] || {};
        try {
          const result = await syncChannel(r, st, s.apiKey, onProgress);
          if (result.error) {
            syncState[r.id] = { ...st, name: r.name, error: result.error, lastSyncAt: Date.now() };
            errors.push({ name: r.name, error: result.error });
          } else {
            added += result.added;
            syncState[r.id] = { name: r.name, coldDone: true, lastSyncAt: Date.now(), error: null };
          }
          if (onProgress) {
            onProgress({ phase: 'channel-done', name: r.name, added: result.added, error: result.error || null });
          }
        } catch (e) {
          const errText = e.reason === 'quotaExceeded' ? 'quota' : e.message || 'error';
          syncState[r.id] = { ...st, name: r.name, error: errText, lastSyncAt: Date.now() };
          errors.push({ name: r.name, error: errText });
          if (onProgress) onProgress({ phase: 'channel-done', name: r.name, added: 0, error: errText });
          if (e.reason === 'quotaExceeded' || e.reason === 'keyInvalid') {
            await Store.set({ syncState });
            throw e; // never wipe anything — cache stays, next run resumes
          }
        }
        await Store.set({ syncState, syncLockAt: Date.now() }); // refresh lock while working
      }

      await Store.set({ lastGlobalSyncAt: Date.now() });

      if (s.enrichEnabled) {
        try {
          await enrichMissing(s.apiKey, onProgress);
        } catch (e) {
          errors.push({ name: 'enrichment', error: e.reason || e.message });
        }
      }
      return { added, errors };
    } finally {
      await Store.set({ syncLockAt: 0 });
    }
  }

  return {
    ensureResolutions,
    setResolution,
    addChannel,
    removeChannel,
    syncChannel,
    syncOneChannel,
    enrichMissing,
    isoDurationToSeconds,
    runSync,
  };
})();
