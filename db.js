// IndexedDB layer. Video records live here (catalogs run to tens of
// thousands of rows — far past localStorage comfort).
//
// Record: {videoId, title, channelId, channelTitle, publishedAt (ISO string),
//          thumb, duration? (seconds, -1 = unknown), views?}
const DB = (() => {
  const DB_NAME = 'curated-feed';
  const DB_VERSION = 2;
  const STORE = 'videos';
  const KV = 'kv'; // small blobs that can't live in localStorage (file handles)

  let dbPromise = null;

  function openDB() {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE)) {
            const store = db.createObjectStore(STORE, { keyPath: 'videoId' });
            store.createIndex('channelId', 'channelId');
            store.createIndex('publishedAt', 'publishedAt');
          }
          if (!db.objectStoreNames.contains(KV)) {
            db.createObjectStore(KV);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbPromise;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  function reqResult(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  function fileDirty() {
    if (typeof FileSync !== 'undefined') FileSync.scheduleSave();
  }

  async function putVideos(videos) {
    if (!videos.length) return;
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    for (const v of videos) store.put(v);
    await txDone(tx);
    fileDirty();
  }

  async function getAllVideos() {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readonly');
    return reqResult(tx.objectStore(STORE).getAll());
  }

  async function countVideos() {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readonly');
    return reqResult(tx.objectStore(STORE).count());
  }

  // Set of known videoIds for one channel — used by incremental sync to know
  // where to stop walking newest-first.
  async function getChannelVideoIds(channelId) {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readonly');
    const keys = await reqResult(
      tx.objectStore(STORE).index('channelId').getAllKeys(IDBKeyRange.only(channelId)),
    );
    return new Set(keys);
  }

  async function deleteChannelVideos(channelId) {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    const store = tx.objectStore(STORE);
    const keys = await reqResult(store.index('channelId').getAllKeys(IDBKeyRange.only(channelId)));
    for (const k of keys) store.delete(k);
    await txDone(tx);
    fileDirty();
    return keys.length;
  }

  async function clearVideos() {
    const db = await openDB();
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).clear();
    await txDone(tx);
    fileDirty();
  }

  async function kvGet(key) {
    const db = await openDB();
    const tx = db.transaction(KV, 'readonly');
    return reqResult(tx.objectStore(KV).get(key));
  }

  async function kvSet(key, value) {
    const db = await openDB();
    const tx = db.transaction(KV, 'readwrite');
    tx.objectStore(KV).put(value, key);
    await txDone(tx);
  }

  return { openDB, putVideos, getAllVideos, countVideos, getChannelVideoIds, deleteChannelVideos, clearVideos, kvGet, kvSet };
})();
