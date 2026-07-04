// Settings store backed by localStorage (small state only — video records
// live in IndexedDB, see db.js). Async API kept so sync.js reads naturally.
const Store = (() => {
  const LS_KEY = 'curated-feed-settings';

  const DEFAULTS = {
    apiKey: '',
    enrichEnabled: false,
    // channels.js is only the first-launch seed; after that, the resolutions
    // map here is the sole source of truth (managed from the Settings UI).
    seeded: false,
    // name -> {name, status: 'ok'|'unverified'|'unresolved'|'pending', id?,
    //          title?, avatar?, via?, candidateId?, candidateTitle?, note?}
    resolutions: {},
    // channelId -> {name, coldDone, lastSyncAt, error}
    syncState: {},
    lastGlobalSyncAt: 0,
    syncLockAt: 0,
    sortMode: 'newest',
    // topic graph: {version, root: {id, name, weight, channels:[{name, id?}], children:[]}}
    // seeded from tree-seed.js on first launch, then edited from the graph UI.
    tree: null,
    // savedAt of the last data.json state we imported/wrote (skip redundant loads)
    lastFileSavedAt: 0,
  };

  function read() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY)) || {};
    } catch {
      return {};
    }
  }

  async function getAll() {
    return { ...JSON.parse(JSON.stringify(DEFAULTS)), ...read() };
  }

  async function get(key) {
    const all = await getAll();
    return all[key];
  }

  async function set(patch) {
    localStorage.setItem(LS_KEY, JSON.stringify({ ...read(), ...patch }));
    // Mirror every persisted change into data.json (debounced; no-op while
    // FileSync itself is importing or when no file is linked).
    if (typeof FileSync !== 'undefined') FileSync.scheduleSave();
  }

  return { DEFAULTS, getAll, get, set };
})();
