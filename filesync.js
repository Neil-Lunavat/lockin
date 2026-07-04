// data.json persistence. The folder's data.json is the durable store: on boot
// it is read (and wins over the browser cache); every change to Store/DB is
// mirrored back into it, debounced. The API key lives in the folder's .env
// (api="AIza…") and is never written into data.json. Browsers can't touch
// local files without a one-time picker grant, so the folder handle is kept
// in IndexedDB and re-armed on the first click of a session when Chrome
// demands a fresh gesture.
const FileSync = (() => {
  const HANDLE_KEY = 'dataDirHandle';
  let handle = null; // directory handle for the site folder
  let suspended = false; // true while importing, so imports don't echo back
  let timer = null;
  let maxTimer = null;
  let saving = false;
  let dirtyAgain = false;
  let onStatus = null;

  const supported = typeof window !== 'undefined' && 'showDirectoryPicker' in window;

  function setStatus(text, state) {
    if (onStatus) onStatus(text, state);
  }

  // -> 'granted' | 'need-gesture' | 'unlinked' | 'unsupported'
  async function init() {
    if (!supported) {
      setStatus('This browser can’t write files — data stays in browser storage only.', 'off');
      return 'unsupported';
    }
    try {
      handle = await DB.kvGet(HANDLE_KEY);
    } catch {
      handle = null;
    }
    if (!handle || !handle.queryPermission) {
      handle = null;
      return 'unlinked';
    }
    try {
      const perm = await handle.queryPermission({ mode: 'readwrite' });
      if (perm === 'granted') return 'granted';
      return 'need-gesture';
    } catch {
      handle = null;
      return 'unlinked';
    }
  }

  // Must run inside a user gesture (click/keypress).
  async function requestAccess() {
    if (!handle) return false;
    try {
      return (await handle.requestPermission({ mode: 'readwrite' })) === 'granted';
    } catch {
      return false;
    }
  }

  // Must run inside a user gesture. Picking the folder that holds index.html
  // grants access to both data.json (read/write) and .env (read).
  async function pickFolder() {
    const h = await window.showDirectoryPicker({ mode: 'readwrite' });
    handle = h;
    await DB.kvSet(HANDLE_KEY, h);
    return true;
  }

  async function readFile() {
    if (!handle) return null;
    let fh;
    try {
      fh = await handle.getFileHandle('data.json');
    } catch {
      return null; // no data.json yet — saveNow() will create it
    }
    const text = await (await fh.getFile()).text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  // API key from the folder's .env: a line like api="AIza…" (quotes optional,
  // name case-insensitive, API_KEY etc. also accepted).
  async function readEnvKey() {
    if (!handle) return null;
    try {
      const fh = await handle.getFileHandle('.env');
      const text = await (await fh.getFile()).text();
      const m = text.match(/^\s*(?:export\s+)?api[_a-z0-9]*\s*=\s*['"]?([A-Za-z0-9_-]{20,})['"]?\s*$/im);
      return m ? m[1] : null;
    } catch {
      return null; // no .env — the key can still be pasted in settings
    }
  }

  function isLinked() {
    return !!handle;
  }

  async function suspendWhile(fn) {
    suspended = true;
    try {
      return await fn();
    } finally {
      suspended = false;
    }
  }

  function scheduleSave() {
    if (!handle || suspended) return;
    clearTimeout(timer);
    timer = setTimeout(saveNow, 1200);
    // During long syncs Store.set fires constantly; still flush periodically.
    if (!maxTimer) maxTimer = setTimeout(saveNow, 8000);
  }

  async function saveNow() {
    clearTimeout(timer);
    clearTimeout(maxTimer);
    timer = null;
    maxTimer = null;
    if (!handle || suspended) return;
    if (saving) {
      dirtyAgain = true;
      return;
    }
    saving = true;
    setStatus('Saving data.json…', 'dirty');
    try {
      const settings = await Store.getAll();
      delete settings.apiKey; // the key lives in .env, never in data.json
      const videos = await DB.getAllVideos();
      const savedAt = Date.now();
      settings.lastFileSavedAt = savedAt;
      const payload = { app: 'lockin', version: 2, savedAt, settings, videos };
      const fh = await handle.getFileHandle('data.json', { create: true });
      const w = await fh.createWritable();
      await w.write(JSON.stringify(payload));
      await w.close();
      await suspendWhile(() => Store.set({ lastFileSavedAt: savedAt }));
      setStatus('data.json connected — every change is saved to it.', 'linked');
    } catch {
      setStatus('Couldn’t write data.json — changes are safe in browser storage.', 'error');
    } finally {
      saving = false;
      if (dirtyAgain) {
        dirtyAgain = false;
        scheduleSave();
      }
    }
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && (timer || maxTimer)) saveNow();
    });
  }

  return {
    supported,
    init,
    requestAccess,
    pickFolder,
    readFile,
    readEnvKey,
    isLinked,
    suspendWhile,
    scheduleSave,
    saveNow,
    onStatus(cb) {
      onStatus = cb;
    },
  };
})();
