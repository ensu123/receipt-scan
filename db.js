'use strict';
/*
 * データの保存（iPhoneの中の IndexedDB を使う）
 * - receipts : 領収書の内容（日付・金額など。画像は入れない＝一覧が軽くなる）
 * - blobs    : 画像（元写真 orig / 加工後 img / 小さい見本 thumb）
 * - settings : 設定（勘定科目など）
 * 画像は iPhone で壊れにくいように ArrayBuffer にして保存する。
 */
const DB = (() => {
  const NAME = 'receipt-scan';
  const VERSION = 1;
  let dbPromise = null;

  function open() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('receipts')) {
          const s = db.createObjectStore('receipts', { keyPath: 'id' });
          s.createIndex('date', 'date');
        }
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'key' });
        if (!db.objectStoreNames.contains('settings')) db.createObjectStore('settings', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
    return dbPromise;
  }

  function reqP(r) {
    return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
  }
  function txDone(tx) {
    return new Promise((res, rej) => {
      tx.oncomplete = () => res();
      tx.onerror = () => rej(tx.error);
      tx.onabort = () => rej(tx.error || new Error('保存が中断されました（容量不足の可能性があります）'));
    });
  }

  // 画像（Blob）→ 保存用の形
  async function toEntry(key, blob) {
    return { key, type: blob.type || 'image/jpeg', buf: await blob.arrayBuffer() };
  }

  // rec: 領収書の内容 / blobs: { orig, img, thumb }（変えるものだけ）
  async function saveReceipt(rec, blobs) {
    const entries = [];
    for (const [kind, blob] of Object.entries(blobs || {})) {
      if (blob) entries.push(await toEntry(rec.id + ':' + kind, blob));
    }
    const db = await open();
    const tx = db.transaction(['receipts', 'blobs'], 'readwrite');
    tx.objectStore('receipts').put(rec);
    for (const e of entries) tx.objectStore('blobs').put(e);
    return txDone(tx);
  }

  async function getReceipt(id) {
    const db = await open();
    return reqP(db.transaction('receipts').objectStore('receipts').get(id));
  }

  async function allReceipts() {
    const db = await open();
    return reqP(db.transaction('receipts').objectStore('receipts').getAll());
  }

  async function getBlob(id, kind) {
    const db = await open();
    const e = await reqP(db.transaction('blobs').objectStore('blobs').get(id + ':' + kind));
    return e ? new Blob([e.buf], { type: e.type }) : null;
  }

  async function deleteReceipt(id) {
    const db = await open();
    const tx = db.transaction(['receipts', 'blobs'], 'readwrite');
    tx.objectStore('receipts').delete(id);
    for (const k of ['orig', 'img', 'thumb']) tx.objectStore('blobs').delete(id + ':' + k);
    return txDone(tx);
  }

  async function getSetting(key, def) {
    const db = await open();
    const e = await reqP(db.transaction('settings').objectStore('settings').get(key));
    return e ? e.value : def;
  }

  async function setSetting(key, value) {
    const db = await open();
    const tx = db.transaction('settings', 'readwrite');
    tx.objectStore('settings').put({ key, value });
    return txDone(tx);
  }

  return { open, saveReceipt, getReceipt, allReceipts, getBlob, deleteReceipt, getSetting, setSetting };
})();
