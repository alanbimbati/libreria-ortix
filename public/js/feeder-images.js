/**
 * feeder-images.js — pictures of the articles. They come through the server, only when they are
 * about to be seen, and are kept shrunk for reading offline, within a fixed space.
 */
import { getToken } from './api.js';

const MAX_TOTAL = 40 * 1024 * 1024;
const WIDTH = 1080;
const PARALLEL = 3;

let _db;
function openDb() {
  _db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('codexa-feeder-img', 1);
    req.onupgradeneeded = () => { req.result.createObjectStore('img'); req.result.createObjectStore('meta'); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _db;
}
const request = (mode, run) => openDb().then(db => new Promise((resolve, reject) => {
  const tx = db.transaction(['img', 'meta'], mode);
  const req = run(tx.objectStore('img'), tx.objectStore('meta'));
  tx.oncomplete = () => resolve(req && req.result);
  tx.onerror = tx.onabort = () => reject(tx.error);
}));

/** "Load pictures" can be turned off to save mobile data: what is already here stays visible. */
export const picturesOn = () => localStorage.getItem('br_feeder_images') !== '0';
export const setPictures = (on) => { localStorage.setItem('br_feeder_images', on ? '1' : '0'); failed.clear(); };

/** A smaller JPEG of a picture, at most `width` wide. */
export async function shrink(blob, width, quality = 0.8) {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, width / bitmap.width, (width * 2) / bitmap.height);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const paint = canvas.getContext('2d');
  paint.fillStyle = '#fff';
  paint.fillRect(0, 0, canvas.width, canvas.height);
  paint.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  if (bitmap.close) bitmap.close();
  return new Promise((resolve, reject) =>
    canvas.toBlob(out => (out ? resolve(out) : reject(new Error('picture'))), 'image/jpeg', quality));
}

/** Drop the pictures not seen for the longest, until everything fits. */
function prune() {
  return request('readwrite', (img, meta) => {
    const all = [];
    meta.openCursor().onsuccess = (e) => {
      const cursor = e.target.result;
      if (cursor) { all.push({ key: cursor.key, ...cursor.value }); cursor.continue(); return; }
      let total = all.reduce((sum, p) => sum + p.size, 0);
      for (const p of all.sort((a, b) => a.used - b.used)) {
        if (total <= MAX_TOTAL) break;
        img.delete(p.key);
        meta.delete(p.key);
        total -= p.size;
      }
    };
  });
}

let running = 0;
const queue = [];
function next() {
  while (running < PARALLEL && queue.length) {
    running++;
    queue.shift()().finally(() => { running--; next(); });
  }
}
const failed = new Set();
const pending = new Map();

async function download(key, id, n) {
  const res = await fetch(`/api/feeder/items/${id}/images/${n}`, { headers: { Authorization: `Bearer ${getToken()}` } });
  // Refused or broken: not asked again until the page is reopened.
  if (!res.ok) { failed.add(key); return null; }
  const blob = await shrink(await res.blob(), WIDTH);
  await request('readwrite', (img, meta) => {
    img.put(blob, key);
    meta.put({ size: blob.size, used: Date.now() }, key);
  });
  await prune();
  return blob;
}

/** The picture `n` of an article as a Blob, or null if it cannot be had now. */
export function picture(account, id, n) {
  const key = `${account}:${id}:${n}`;
  if (!pending.has(key)) {
    const job = (async () => {
      const kept = await request('readonly', img => img.get(key)).catch(() => null);
      if (kept) {
        request('readwrite', (img, meta) => { meta.put({ size: kept.size, used: Date.now() }, key); }).catch(() => {});
        return kept;
      }
      if (!picturesOn() || failed.has(key) || !navigator.onLine) return null;
      return new Promise(resolve => {
        queue.push(() => download(key, id, n).catch(() => null).then(resolve));
        next();
      });
    })();
    pending.set(key, job);
    job.finally(() => pending.delete(key));
  }
  return pending.get(key);
}
