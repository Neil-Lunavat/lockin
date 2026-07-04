// Page controller: paints instantly from IndexedDB, then syncs in the
// background. Hosts first-run setup, the cold-sync progress overlay and the
// settings panel (incl. add/remove channels).
(() => {
  const $ = (id) => document.getElementById(id);
  const CHUNK = 60;

  const state = {
    settings: null,
    all: [], // every video record from IDB
    visible: [], // filtered + sorted
    channel: '', // active channel filter (channelId) or ''
    query: '',
    sortMode: 'newest',
    renderIndex: 0,
    lastHeaderChannel: null,
    syncing: false,
    avatars: new Map(), // channelId -> url ('' = known none)
  };

  // ---------------------------------------------------------------- helpers

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function fmtRel(iso) {
    const diff = Date.now() - new Date(iso).getTime();
    if (diff < 60e3) return 'just now';
    const units = [
      [60, 60e3, 'minute'],
      [24, 3600e3, 'hour'],
      [7, 86400e3, 'day'],
      [4.35, 604800e3, 'week'],
      [12, 2629800e3, 'month'],
      [Infinity, 31557600e3, 'year'],
    ];
    for (const [max, ms, label] of units) {
      const n = Math.floor(diff / ms);
      if (n < max) return `${n} ${label}${n === 1 ? '' : 's'} ago`;
    }
    return '';
  }

  function fmtDuration(sec) {
    if (!(sec > 0)) return '';
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const pad = (n) => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  }

  function fmtViews(n) {
    if (n === null || n === undefined) return '';
    if (n >= 1e9) return `${(n / 1e9).toFixed(1).replace(/\.0$/, '')}B views`;
    if (n >= 1e6) return `${(n / 1e6).toFixed(1).replace(/\.0$/, '')}M views`;
    if (n >= 1e3) return `${Math.round(n / 1e3)}K views`;
    return `${n} views`;
  }

  function shuffleSeed() {
    let seed = sessionStorage.getItem('cf-shuffle-seed');
    if (!seed) {
      seed = String((Math.random() * 2 ** 31) | 0);
      sessionStorage.setItem('cf-shuffle-seed', seed);
    }
    return Number(seed);
  }

  function mulberry32(a) {
    return () => {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Channel avatar node: real image or colored-initial fallback.
  function avatarNode(channelId, title, cls) {
    const url = state.avatars.get(channelId);
    if (url) {
      const img = document.createElement('img');
      img.className = cls || 'avatar';
      img.loading = 'lazy';
      img.src = url;
      img.alt = '';
      return img;
    }
    const node = el('span', (cls || 'avatar').replace('avatar', 'avatar-fallback'), (title || '?')[0].toUpperCase());
    let hash = 0;
    for (const ch of channelId || '') hash = (hash * 31 + ch.charCodeAt(0)) | 0;
    node.style.background = `hsl(${((hash % 360) + 360) % 360} 40% 38%)`;
    return node;
  }

  function rebuildAvatarMap() {
    state.avatars = new Map();
    for (const r of Object.values(state.settings.resolutions)) {
      if (r.id) state.avatars.set(r.id, r.avatar || '');
    }
  }

  // ---------------------------------------------------------------- data

  async function refreshData() {
    state.all = await DB.getAllVideos();
    for (const v of state.all) {
      v._search = (v.title + ' ' + v.channelTitle).toLowerCase();
    }
    rebuildAvatarMap();
    buildSidebar();
    applyFilters();
  }

  function applyFilters() {
    let list = state.all;
    if (state.channel) list = list.filter((v) => v.channelId === state.channel);
    const q = state.query.trim().toLowerCase();
    if (q) list = list.filter((v) => v._search.includes(q));
    state.visible = sortList(list.slice());
    $('count').textContent = `${state.visible.length.toLocaleString()} videos`;
    renderReset();
  }

  function sortList(list) {
    switch (state.sortMode) {
      case 'oldest':
        return list.sort((a, b) => a.publishedAt.localeCompare(b.publishedAt));
      case 'shuffle': {
        const rand = mulberry32(shuffleSeed());
        for (let i = list.length - 1; i > 0; i--) {
          const j = Math.floor(rand() * (i + 1));
          [list[i], list[j]] = [list[j], list[i]];
        }
        return list;
      }
      case 'channel':
        return list.sort(
          (a, b) =>
            a.channelTitle.localeCompare(b.channelTitle) ||
            b.publishedAt.localeCompare(a.publishedAt),
        );
      default: // newest
        return list.sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
    }
  }

  // ---------------------------------------------------------------- rendering

  function renderReset() {
    $('grid').textContent = '';
    state.renderIndex = 0;
    state.lastHeaderChannel = null;
    const empty = $('empty');
    if (!state.visible.length) {
      empty.textContent = state.all.length
        ? 'No videos match.'
        : 'No videos yet — open Settings and run a sync.';
      empty.classList.remove('hidden');
    } else {
      empty.classList.add('hidden');
    }
    fillViewport();
  }

  function appendChunk() {
    const frag = document.createDocumentFragment();
    const end = Math.min(state.renderIndex + CHUNK, state.visible.length);
    for (; state.renderIndex < end; state.renderIndex++) {
      const v = state.visible[state.renderIndex];
      if (state.sortMode === 'channel' && v.channelId !== state.lastHeaderChannel) {
        state.lastHeaderChannel = v.channelId;
        const head = el('div', 'group-head');
        head.appendChild(avatarNode(v.channelId, v.channelTitle, 'avatar'));
        head.appendChild(el('span', null, v.channelTitle));
        const n = state.visible.filter((x) => x.channelId === v.channelId).length;
        head.appendChild(el('span', 'side-count', `${n.toLocaleString()} videos`));
        frag.appendChild(head);
      }
      frag.appendChild(card(v));
    }
    $('grid').appendChild(frag);
  }

  function fillViewport() {
    let guard = 0;
    while (state.renderIndex < state.visible.length && guard++ < 40) {
      const rect = $('sentinel').getBoundingClientRect();
      if (rect.top > window.innerHeight + 1200) break;
      appendChunk();
    }
  }

  function card(v) {
    const a = el('a', 'card');
    a.href = `https://www.youtube.com/watch?v=${v.videoId}`;
    a.target = '_blank';
    a.rel = 'noopener';

    const thumb = el('div', 'thumb');
    const img = document.createElement('img');
    img.loading = 'lazy';
    img.src = v.thumb || `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`;
    img.onerror = () => {
      img.onerror = null;
      img.src = `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`;
    };
    thumb.appendChild(img);
    if (state.settings.enrichEnabled && v.duration > 0) {
      thumb.appendChild(el('span', 'dur', fmtDuration(v.duration)));
    }
    a.appendChild(thumb);

    const body = el('div', 'card-body');
    body.appendChild(avatarNode(v.channelId, v.channelTitle, 'avatar'));
    const text = el('div', 'card-text');
    text.appendChild(el('div', 'title', v.title));
    text.appendChild(el('div', 'byline', v.channelTitle));
    const metaParts = [];
    if (state.settings.enrichEnabled && v.views !== null && v.views !== undefined) {
      metaParts.push(fmtViews(v.views));
    }
    metaParts.push(fmtRel(v.publishedAt));
    text.appendChild(el('div', 'meta', metaParts.join(' · ')));
    body.appendChild(text);
    a.appendChild(body);
    return a;
  }

  function buildSidebar() {
    const counts = new Map(); // channelId -> {title, n}
    for (const v of state.all) {
      const c = counts.get(v.channelId) || { title: v.channelTitle, n: 0 };
      c.n++;
      counts.set(v.channelId, c);
    }
    const listEl = $('channel-list');
    listEl.textContent = '';

    const mk = (id, title, n) => {
      const b = el('button', 'side-item' + (state.channel === id ? ' active' : ''));
      b.appendChild(avatarNode(id, title, 'avatar'));
      b.appendChild(el('span', 'side-name', title));
      b.appendChild(el('span', 'side-count', n.toLocaleString()));
      b.addEventListener('click', () => {
        state.channel = state.channel === id ? '' : id;
        buildSidebar();
        applyFilters();
        window.scrollTo(0, 0);
      });
      listEl.appendChild(b);
    };

    const all = el('button', 'side-item' + (state.channel === '' ? ' active' : ''));
    const home = el('span', 'avatar-fallback', '⌂');
    all.appendChild(home);
    all.appendChild(el('span', 'side-name', 'All channels'));
    all.appendChild(el('span', 'side-count', state.all.length.toLocaleString()));
    all.addEventListener('click', () => {
      state.channel = '';
      buildSidebar();
      applyFilters();
      window.scrollTo(0, 0);
    });
    listEl.appendChild(all);

    [...counts.entries()]
      .sort((a, b) => a[1].title.localeCompare(b[1].title, undefined, { sensitivity: 'base' }))
      .forEach(([id, c]) => mk(id, c.title, c.n));
  }

  // Fetch avatars for resolved channels that don't have one yet (2 quota
  // units for ~62 channels, once), then re-render.
  async function backfillAvatars() {
    const s = state.settings;
    if (!s.apiKey) return;
    const need = Object.values(s.resolutions).filter(
      (r) => r.status === 'ok' && r.id && (r.avatar === undefined || r.avatar === null),
    );
    if (!need.length) return;
    try {
      const resolutions = { ...s.resolutions };
      for (let i = 0; i < need.length; i += 50) {
        const batch = need.slice(i, i + 50);
        const items = await Api.channelsByIds(batch.map((r) => r.id), s.apiKey);
        const byId = new Map(items.map((it) => [it.id, it]));
        for (const r of batch) {
          const it = byId.get(r.id);
          resolutions[r.name] = {
            ...r,
            avatar: (it && it.snippet && it.snippet.thumbnails && it.snippet.thumbnails.default && it.snippet.thumbnails.default.url) || '',
          };
        }
      }
      await Store.set({ resolutions });
      state.settings = await Store.getAll();
      rebuildAvatarMap();
      buildSidebar();
      applyFilters();
    } catch {
      // avatars are cosmetic; never block the feed on them
    }
  }

  // ---------------------------------------------------------------- banner / toast

  function showBanner(text) {
    $('banner-text').textContent = text;
    $('banner').classList.remove('hidden');
  }

  function showToast(text, actionLabel, onAction) {
    $('toast-text').textContent = text;
    const btn = $('toast-action');
    btn.textContent = actionLabel || 'OK';
    btn.onclick = () => {
      $('toast').classList.add('hidden');
      if (onAction) onAction();
    };
    $('toast').classList.remove('hidden');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => $('toast').classList.add('hidden'), 15000);
  }

  function setSyncChip(text) {
    const chip = $('sync-chip');
    if (text) {
      chip.textContent = text;
      chip.classList.remove('hidden');
    } else {
      chip.classList.add('hidden');
    }
  }

  function updateAttention() {
    const res = Object.values(state.settings.resolutions);
    const bad =
      res.filter((r) => r.status === 'unverified' || r.status === 'unresolved').length +
      Object.values(state.settings.syncState).filter((s) => s.error).length;
    const dot = $('attention-dot');
    if (bad > 0) {
      dot.textContent = bad;
      dot.classList.remove('hidden');
    } else {
      dot.classList.add('hidden');
    }
  }

  // ---------------------------------------------------------------- sync flows

  function syncErrorBanner(e) {
    if (e.reason === 'quotaExceeded') {
      showBanner(
        'YouTube API quota exhausted — the feed shows everything synced so far. Sync resumes automatically after the quota resets (midnight Pacific Time).',
      );
    } else if (e.reason === 'keyInvalid') {
      showBanner('Your API key was rejected by Google. Open Settings and check it.');
    } else {
      showBanner(`Sync problem: ${e.message}`);
    }
  }

  function needsColdSync(s) {
    const oks = Object.values(s.resolutions).filter((r) => r.status === 'ok');
    if (!s.seeded) return true;
    return oks.some((r) => {
      const st = s.syncState[r.id];
      return !(st && st.coldDone) && !(st && st.error);
    }) || Object.values(s.resolutions).some((r) => r.status === 'pending');
  }

  function overlayProgress() {
    const logEl = $('overlay-log');
    const lines = [];
    return (p) => {
      if (p.phase === 'resolve') {
        $('overlay-phase').textContent = `Resolving channels (${p.index}/${p.total}): ${p.name}`;
        $('overlay-bar').style.width = `${(p.index / p.total) * 25}%`;
      } else if (p.phase === 'channel') {
        $('overlay-phase').textContent = `Fetching uploads (${p.index}/${p.total}): ${p.name}`;
        $('overlay-bar').style.width = `${25 + (p.index / p.total) * 75}%`;
      } else if (p.phase === 'videos') {
        $('overlay-phase').textContent = `Fetching uploads: ${p.name} — ${p.count.toLocaleString()} videos`;
      } else if (p.phase === 'channel-done') {
        const line = el(
          'div',
          p.error ? 'warn' : 'ok',
          p.error ? `⚠ ${p.name} — ${p.error}` : `✓ ${p.name} — ${p.added.toLocaleString()} videos`,
        );
        lines.push(line);
        if (lines.length > 200) lines.shift().remove();
        logEl.appendChild(line);
        logEl.scrollTop = logEl.scrollHeight;
      } else if (p.phase === 'enrich') {
        $('overlay-phase').textContent = `Fetching durations & view counts (${p.done}/${p.total})`;
        $('overlay-bar').style.width = '100%';
      }
    };
  }

  async function runOverlaySync(title) {
    if (state.syncing) return;
    state.syncing = true;
    $('overlay-title').textContent = title;
    $('overlay-phase').textContent = 'Starting…';
    $('overlay-bar').style.width = '0%';
    $('overlay-log').textContent = '';
    $('overlay').classList.remove('hidden');
    try {
      const result = await Sync.runSync({ force: true, onProgress: overlayProgress() });
      state.settings = await Store.getAll();
      await refreshData();
      updateAttention();
      if (result.skipped === 'locked') {
        showToast('Another sync is already running (another tab?). Try again in a minute.');
      } else {
        const bad = Object.values(state.settings.resolutions).filter((r) => r.status !== 'ok').length;
        let msg = `Synced — ${state.all.length.toLocaleString()} videos in your feed.`;
        if (bad) msg += ` ${bad} channel${bad === 1 ? '' : 's'} need attention.`;
        showToast(msg, bad ? 'Open Settings' : 'OK', bad ? openSettings : null);
      }
    } catch (e) {
      state.settings = await Store.getAll();
      await refreshData();
      updateAttention();
      syncErrorBanner(e);
    } finally {
      state.syncing = false;
      $('overlay').classList.add('hidden');
      await syncTreeWithChannels();
      backfillAvatars();
    }
  }

  async function backgroundSync({ force = false } = {}) {
    if (state.syncing) return;
    state.syncing = true;
    setSyncChip('Syncing…');
    try {
      const result = await Sync.runSync({
        force,
        onProgress: (p) => {
          if (p.phase === 'channel') setSyncChip(`Syncing ${p.index}/${p.total}…`);
          if (p.phase === 'enrich') setSyncChip(`Enriching ${p.done}/${p.total}…`);
        },
      });
      state.settings = await Store.getAll();
      updateAttention();
      if (result.added > 0) {
        showToast(`${result.added.toLocaleString()} new video${result.added === 1 ? '' : 's'}`, 'Show', async () => {
          await refreshData();
          window.scrollTo(0, 0);
        });
      } else if (force && !result.skipped) {
        showToast('Up to date — no new videos.');
      } else if (force && result.skipped === 'locked') {
        showToast('A sync is already running.');
      }
    } catch (e) {
      syncErrorBanner(e);
    } finally {
      state.syncing = false;
      setSyncChip('');
      await syncTreeWithChannels();
    }
  }

  // ---------------------------------------------------------------- settings

  async function openSettings() {
    state.settings = await Store.getAll();
    const s = state.settings;
    $('api-key').value = '';
    $('api-key').placeholder = s.apiKey ? '••••••••  (key saved — paste to replace)' : 'YouTube Data API v3 key';
    $('key-status').textContent = s.apiKey
      ? (state.envKey ? 'Key loaded from the folder’s .env file.' : 'A key is saved in this browser.')
      : 'No key yet — add api="AIza…" to the folder’s .env, or paste one here.';
    $('opt-enrich').checked = s.enrichEnabled;
    $('add-status').textContent = '';
    const last = s.lastGlobalSyncAt;
    $('sync-meta').textContent = last
      ? `Last sync: ${fmtRel(new Date(last).toISOString())}. The feed also re-syncs automatically when opened (at most hourly).`
      : 'Never synced.';
    renderChannelTable();
    $('settings-modal').classList.remove('hidden');
  }

  function renderChannelTable() {
    const s = state.settings;
    const table = $('channel-table');
    table.textContent = '';
    const counts = new Map();
    for (const v of state.all) counts.set(v.channelId, (counts.get(v.channelId) || 0) + 1);

    const rows = Object.values(s.resolutions).sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );
    const attention = rows.filter((r) => r.status !== 'ok').length;
    $('channels-meta').textContent = `— ${rows.length} configured${attention ? `, ${attention} need attention` : ''}`;
    if (!rows.length) {
      table.appendChild(el('div', 'hint', 'No channels yet — add one above.'));
      return;
    }

    for (const r of rows) {
      const st = r.id ? s.syncState[r.id] : null;
      const hasIssue = r.status !== 'ok' || !!(st && st.error);
      const row = el('div', 'ch-row' + (hasIssue ? ' attention' : ''));

      row.appendChild(avatarNode(r.id || r.candidateId || r.name, r.title || r.name, 'avatar'));
      row.appendChild(el('div', 'name', r.name));
      row.appendChild(el('span', `pill ${st && st.error ? 'error' : r.status}`, st && st.error ? 'error' : r.status));

      const resolvedText =
        r.status === 'ok'
          ? `${r.title} (${r.via || 'manual'})`
          : r.status === 'unverified'
            ? `found: ${r.candidateTitle} (${r.via})`
            : r.note || '—';
      row.appendChild(el('div', 'resolved', resolvedText));
      row.appendChild(el('div', 'vids', r.id ? (counts.get(r.id) || 0).toLocaleString() : ''));

      if (st && st.error) {
        const noteText =
          st.error === 'no-longform'
            ? 'No long-form uploads playlist found (Shorts/streams-only channel, or YouTube changed the scheme). Not synced — Shorts/streams are never mixed in.'
            : `Last sync error: ${st.error}`;
        row.appendChild(el('div', 'ch-note', noteText));
      }

      const actions = el('div', 'ch-actions');
      if (r.status === 'unverified') {
        const accept = el('button', 'primary', `Accept "${r.candidateTitle}"`);
        accept.addEventListener('click', () =>
          channelAction(r.name, async () => {
            await Sync.setResolution(r.name, {
              status: 'ok',
              id: r.candidateId,
              title: r.candidateTitle,
              via: r.via,
            });
            await Sync.syncOneChannel(r.name);
          }),
        );
        actions.appendChild(accept);
      }
      const input = document.createElement('input');
      input.type = 'text';
      input.placeholder = '@handle, UC… id, or URL';
      const setBtn = el('button', null, 'Set');
      setBtn.addEventListener('click', () =>
        channelAction(r.name, async () => {
          const found = await resolveManualInput(input.value);
          if (!found) throw new Error('Nothing found for that input.');
          await Sync.setResolution(r.name, { status: 'ok', ...found, via: 'manual' });
          await Sync.syncOneChannel(r.name);
        }),
      );
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') setBtn.click();
      });
      const retry = el('button', null, 'Retry');
      retry.title = 'Re-run automatic resolution / sync for this channel';
      retry.addEventListener('click', () =>
        channelAction(r.name, async () => {
          if (r.status === 'ok') {
            await Sync.syncOneChannel(r.name);
          } else {
            await Sync.setResolution(r.name, { status: 'pending', handle: r.handle });
            await Sync.ensureResolutions(state.settings.apiKey);
            await Sync.syncOneChannel(r.name);
          }
        }),
      );
      const remove = el('button', 'danger', 'Remove');
      remove.addEventListener('click', async () => {
        if (!window.confirm(`Remove "${r.name}" and delete its cached videos?`)) return;
        setSyncChip(`Removing ${r.name}…`);
        await Sync.removeChannel(r.name);
        setSyncChip('');
        state.settings = await Store.getAll();
        await refreshData();
        updateAttention();
        renderChannelTable();
        await syncTreeWithChannels();
      });
      actions.append(input, setBtn, retry, remove);
      row.appendChild(actions);
      table.appendChild(row);
    }
  }

  async function channelAction(name, fn) {
    if (!state.settings.apiKey) {
      showBanner('Save an API key first.');
      return;
    }
    try {
      setSyncChip(`Updating ${name}…`);
      await fn();
      if (state.settings.enrichEnabled) await Sync.enrichMissing(state.settings.apiKey);
    } catch (e) {
      showBanner(`${name}: ${e.message}`);
    } finally {
      setSyncChip('');
      state.settings = await Store.getAll();
      await refreshData();
      updateAttention();
      renderChannelTable();
      await syncTreeWithChannels();
      backfillAvatars();
    }
  }

  // "@handle", "UCxxxx…", URLs containing either, or a bare name.
  function parseChannelInput(raw) {
    const text = (raw || '').trim();
    if (!text) return null;
    const idMatch = text.match(/UC[0-9A-Za-z_-]{22}/);
    if (idMatch) return { id: idMatch[0] };
    const handleMatch = text.match(/@([A-Za-z0-9._-]{3,})/);
    if (handleMatch) return { handle: handleMatch[1], name: handleMatch[1] };
    if (/^[A-Za-z0-9._-]+$/.test(text)) return { handle: text, name: text };
    return { name: text };
  }

  async function resolveManualInput(raw) {
    const input = parseChannelInput(raw);
    if (!input) return null;
    const key = state.settings.apiKey;
    if (input.id) return Api.lookupChannelId(input.id, key);
    if (input.handle) return Api.lookupHandle(input.handle, key);
    return Api.lookupHandle((input.name || '').replace(/\s+/g, ''), key);
  }

  async function addChannelFromInput() {
    const raw = $('add-input').value.trim();
    if (!raw) return;
    if (!state.settings.apiKey) {
      $('add-status').textContent = 'Save an API key first.';
      return;
    }
    const input = parseChannelInput(raw);
    const status = $('add-status');
    status.textContent = 'Looking up…';
    $('add-btn').disabled = true;
    try {
      const result = await Sync.addChannel(input, (p) => {
        if (p.phase === 'videos') status.textContent = `Syncing ${p.name} — ${p.count.toLocaleString()} videos…`;
      });
      if (result.error === 'duplicate') {
        status.textContent = `Already in your feed as "${result.name}".`;
      } else if (result.error) {
        status.textContent = 'Nothing found for that input. Try the @handle or channel URL.';
      } else if (result.needsAttention) {
        status.textContent = `Added "${result.name}" — couldn't verify automatically, confirm it in the list below.`;
      } else {
        status.textContent = `Added "${result.name}" — ${(result.synced && result.synced.added) || 0} videos synced.`;
        $('add-input').value = '';
      }
      if (state.settings.enrichEnabled && !result.error) {
        await Sync.enrichMissing(state.settings.apiKey);
      }
    } catch (e) {
      status.textContent = e.message;
    } finally {
      $('add-btn').disabled = false;
      state.settings = await Store.getAll();
      await refreshData();
      updateAttention();
      renderChannelTable();
      await syncTreeWithChannels();
      backfillAvatars();
    }
  }

  // ---------------------------------------------------------------- data.json

  function setFileStatus(text) {
    $('file-status').textContent = text;
  }

  // Pull the folder's data.json into the browser stores. The file wins:
  // it's the durable copy that survives cache clears and browser moves.
  async function loadFromFile() {
    const file = await FileSync.readFile();
    if (!file) {
      // linked but empty/new file — populate it with the current state
      await FileSync.saveNow();
      return;
    }
    if (!file.settings || !file.settings.resolutions) return;
    const fileSavedAt = file.savedAt || Date.parse(file.exportedAt || '') || 0;
    const local = await Store.getAll();
    if (fileSavedAt && local.lastFileSavedAt === fileSavedAt) return; // already mirrored
    await FileSync.suspendWhile(async () => {
      await Store.set({ ...file.settings, lastFileSavedAt: fileSavedAt });
      if (Array.isArray(file.videos) && file.videos.length) {
        await DB.clearVideos();
        await DB.putVideos(file.videos);
      }
    });
    state.settings = await Store.getAll();
    state.sortMode = state.settings.sortMode || 'newest';
    updateSortChips();
    await refreshData();
    updateAttention();
    setFileStatus('data.json connected — every change is saved to it.');
  }

  // The folder's .env holds the API key (api="AIza…"). It overrides whatever
  // is cached (or was inside a legacy data.json), so call it after any import.
  async function applyEnvKey() {
    const envKey = await FileSync.readEnvKey();
    state.envKey = !!envKey;
    if (envKey && envKey !== (await Store.get('apiKey'))) {
      await Store.set({ apiKey: envKey });
      state.settings = await Store.getAll();
    }
  }

  // Seed the topic tree on first run, keep it matching the channel list after.
  async function ensureTree() {
    const s = await Store.getAll();
    if (!s.tree) {
      await Store.set({ tree: Tree.buildFromSeed(s.resolutions) });
    } else if (Tree.reconcile(s.tree, s.resolutions)) {
      await Store.set({ tree: s.tree });
    }
    state.settings = await Store.getAll();
  }

  async function syncTreeWithChannels() {
    await ensureTree();
    Graph.refresh();
  }

  // Must be called from a user gesture (button click).
  async function connectDataFile() {
    if (!FileSync.supported) {
      setFileStatus('This browser can’t write local files — use Chrome/Edge for data.json storage.');
      return false;
    }
    try {
      await FileSync.pickFolder();
    } catch {
      return false; // picker cancelled
    }
    await loadFromFile();
    await applyEnvKey();
    await FileSync.saveNow();
    await syncTreeWithChannels();
    updateAttention();
    if (!$('settings-modal').classList.contains('hidden')) renderChannelTable();
    return true;
  }

  // One-time gesture re-arm: browsers demand a fresh user gesture per session
  // before a stored file handle may be used again.
  function armFileReconnect() {
    setFileStatus('Click anywhere on the page to reconnect your folder.');
    const once = async () => {
      document.removeEventListener('pointerdown', once, true);
      if (await FileSync.requestAccess()) {
        await loadFromFile();
        await applyEnvKey();
        await syncTreeWithChannels();
        if (state.settings.apiKey) {
          $('setup').classList.add('hidden');
          if (needsColdSync(state.settings)) runOverlaySync('Building your feed');
        }
      } else {
        setFileStatus('Folder access was denied — use Settings → Connect folder.');
      }
    };
    document.addEventListener('pointerdown', once, true);
  }

  function bindSettings() {
    $('settings-btn').addEventListener('click', openSettings);
    $('settings-close').addEventListener('click', () => $('settings-modal').classList.add('hidden'));
    $('settings-modal').addEventListener('click', (e) => {
      if (e.target === $('settings-modal')) $('settings-modal').classList.add('hidden');
    });

    $('add-btn').addEventListener('click', addChannelFromInput);
    $('add-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') addChannelFromInput();
    });
    $('add-channel-side').addEventListener('click', async () => {
      await openSettings();
      $('add-input').focus();
    });

    $('save-key').addEventListener('click', async () => {
      const key = $('api-key').value.trim();
      if (!key) return;
      await Store.set({ apiKey: key });
      state.settings = await Store.getAll();
      $('key-status').textContent = 'Key saved.';
      $('api-key').value = '';
      if (needsColdSync(state.settings)) {
        $('settings-modal').classList.add('hidden');
        runOverlaySync('Building your feed');
      }
    });

    $('opt-enrich').addEventListener('change', async (e) => {
      const on = e.target.checked;
      await Store.set({ enrichEnabled: on });
      state.settings.enrichEnabled = on;
      if (on && state.settings.apiKey && state.all.length) {
        try {
          setSyncChip('Enriching…');
          await Sync.enrichMissing(state.settings.apiKey, (p) => {
            if (p.phase === 'enrich') setSyncChip(`Enriching ${p.done}/${p.total}…`);
          });
        } catch (err) {
          syncErrorBanner(err);
        } finally {
          setSyncChip('');
        }
      }
      await refreshData();
    });

    $('connect-file').addEventListener('click', connectDataFile);

    $('sync-now').addEventListener('click', () => {
      $('settings-modal').classList.add('hidden');
      backgroundSync({ force: true });
    });

    $('force-resync').addEventListener('click', async () => {
      if (!window.confirm('Delete the local video cache and refetch every channel from scratch?')) return;
      await DB.clearVideos();
      await Store.set({ syncState: {}, lastGlobalSyncAt: 0 });
      state.settings = await Store.getAll();
      $('settings-modal').classList.add('hidden');
      runOverlaySync('Rebuilding your feed');
    });
  }

  // ---------------------------------------------------------------- toolbar / init

  function bindToolbar() {
    let debounce;
    $('search').addEventListener('input', (e) => {
      clearTimeout(debounce);
      debounce = setTimeout(() => {
        state.query = e.target.value;
        applyFilters();
      }, 120);
    });
    $('search-form').addEventListener('submit', (e) => {
      e.preventDefault();
      state.query = $('search').value;
      applyFilters();
    });

    for (const chip of document.querySelectorAll('#chipbar .chip')) {
      chip.addEventListener('click', async () => {
        state.sortMode = chip.dataset.sort;
        await Store.set({ sortMode: state.sortMode });
        updateSortChips();
        applyFilters();
        window.scrollTo(0, 0);
      });
    }

    $('menu-btn').addEventListener('click', () => {
      document.body.classList.toggle('sidebar-collapsed');
      localStorage.setItem('cf-sidebar-collapsed', document.body.classList.contains('sidebar-collapsed') ? '1' : '');
    });
    if (localStorage.getItem('cf-sidebar-collapsed') === '1') {
      document.body.classList.add('sidebar-collapsed');
    }

    $('sync-btn').addEventListener('click', () => backgroundSync({ force: true }));
    $('graph-btn').addEventListener('click', () => Graph.open());
    $('banner-close').addEventListener('click', () => $('banner').classList.add('hidden'));

    document.addEventListener('keydown', (e) => {
      if (e.key === '/' && !['INPUT', 'SELECT', 'TEXTAREA'].includes(document.activeElement && document.activeElement.tagName)) {
        e.preventDefault();
        $('search').focus();
      }
    });

    new IntersectionObserver(() => fillViewport(), { rootMargin: '1200px' }).observe($('sentinel'));
    window.addEventListener('scroll', () => fillViewport(), { passive: true });
  }

  function updateSortChips() {
    for (const chip of document.querySelectorAll('#chipbar .chip')) {
      chip.classList.toggle('active', chip.dataset.sort === state.sortMode);
    }
  }

  function bindSetup() {
    $('setup-save').addEventListener('click', async () => {
      const key = $('setup-key').value.trim();
      const err = $('setup-error');
      if (!key || !key.startsWith('AIza')) {
        err.textContent = 'That does not look like a Google API key (they start with "AIza").';
        err.classList.remove('hidden');
        return;
      }
      err.classList.add('hidden');
      await Store.set({ apiKey: key });
      state.settings = await Store.getAll();
      $('setup').classList.add('hidden');
      runOverlaySync('Building your feed');
    });
    $('setup-key').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') $('setup-save').click();
    });
    $('setup-connect').addEventListener('click', async () => {
      if (!(await connectDataFile())) return;
      state.settings = await Store.getAll();
      if (state.settings.apiKey) {
        $('setup').classList.add('hidden');
        if (needsColdSync(state.settings)) {
          runOverlaySync('Building your feed');
        } else {
          backgroundSync();
          backfillAvatars();
        }
      } else {
        const err = $('setup-error');
        err.textContent = 'No API key found in the folder’s .env (or data.json) — paste one below to finish setup.';
        err.classList.remove('hidden');
      }
    });
  }

  async function init() {
    state.settings = await Store.getAll();
    state.sortMode = state.settings.sortMode || 'newest';
    updateSortChips();

    bindToolbar();
    bindSettings();
    bindSetup();

    await refreshData(); // instant paint from cache — no network
    updateAttention();

    // Re-sync while the page stays open (runSync's 55-min guard makes these
    // cheap no-ops most of the time).
    setInterval(() => backgroundSync(), 60 * 60 * 1000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) backgroundSync();
    });

    // data.json is the durable store: load it (or arm the reconnect gesture).
    FileSync.onStatus((text) => setFileStatus(text));
    const fsState = await FileSync.init();
    if (fsState === 'granted') {
      try {
        await loadFromFile();
        await applyEnvKey();
      } catch {
        setFileStatus('Couldn’t read data.json — use Settings → Connect folder.');
      }
    } else if (fsState === 'need-gesture') {
      armFileReconnect();
    } else if (fsState === 'unlinked' && FileSync.supported) {
      setFileStatus('Not connected — pick the folder that holds index.html.');
    }

    await ensureTree();

    if (!state.settings.apiKey) {
      if (!state.all.length) $('setup').classList.remove('hidden');
      return;
    }
    if (needsColdSync(state.settings)) {
      runOverlaySync('Building your feed');
    } else {
      backgroundSync(); // respects the 1-hour guard; usually a no-op
      backfillAvatars();
    }
    if (fsState === 'unlinked' && FileSync.supported) {
      showToast('Connect your folder so everything saves to data.json', 'Connect', connectDataFile);
    }
  }

  // ------------------------------------------------------- graph view bridge

  // Jump from the graph to this channel's feed.
  function showChannelInFeed(channelId) {
    state.channel = channelId;
    buildSidebar();
    applyFilters();
    window.scrollTo(0, 0);
  }

  // Add a channel from the graph sidebar: same pipeline as the settings form
  // (resolve → cold-sync videos), then file it under the chosen topic node.
  async function addChannelToNode(raw, nodeId, onStatus = () => {}) {
    state.settings = await Store.getAll();
    if (!state.settings.apiKey) return { status: 'error', message: 'Save an API key in lockin settings first.' };
    const input = parseChannelInput(raw);
    if (!input || (!input.id && !input.handle)) {
      return { status: 'error', message: 'Use an @handle, channel URL, or UC… id.' };
    }
    onStatus('Looking up…');
    try {
      const result = await Sync.addChannel(input, (p) => {
        if (p.phase === 'videos') onStatus(`Syncing ${p.name} — ${p.count.toLocaleString()} videos…`);
      });
      if (result.error === 'duplicate') return { status: 'duplicate', name: result.name };
      if (result.error) return { status: 'error', message: 'Nothing found for that input.' };
      const s = await Store.getAll();
      const r = s.resolutions[result.name];
      if (r && r.id && s.tree) {
        Tree.addChannelTo(s.tree, nodeId, r.title || result.name, r.id);
        Tree.reconcile(s.tree, s.resolutions);
        await Store.set({ tree: s.tree });
      }
      if (state.settings.enrichEnabled) {
        try {
          await Sync.enrichMissing(state.settings.apiKey);
        } catch { /* cosmetic */ }
      }
      state.settings = await Store.getAll();
      await refreshData();
      updateAttention();
      renderChannelTable();
      backfillAvatars();
      if (result.needsAttention) return { status: 'attention', name: result.name };
      return { status: 'added', name: (r && r.title) || result.name, count: (result.synced && result.synced.added) || 0 };
    } catch (e) {
      return { status: 'error', message: e.message };
    }
  }

  // Remove a channel (and its cached videos) given its channel id — the graph
  // identifies channels by id, the feed keys them by whitelist name.
  async function removeChannelById(channelId) {
    const s = await Store.getAll();
    const r = Object.values(s.resolutions).find((x) => x.id === channelId);
    if (!r) return false;
    await Sync.removeChannel(r.name);
    if (state.channel === channelId) state.channel = '';
    state.settings = await Store.getAll();
    await refreshData();
    updateAttention();
    renderChannelTable();
    return true;
  }

  window.App = { showChannelInFeed, addChannelToNode, removeChannelById };

  init();
})();
