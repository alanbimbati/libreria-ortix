'use strict';
// What a Feeder installation puts in the folder shared through Ortix, and how it takes in what
// the others put there. Merging is "last change wins" per subscription and per article field, so
// reading the same files again, in any order, changes nothing. Imported files are untrusted.
// Nothing that looks like a credential leaves the server: see secretUrl().
const { getDb } = require('../db');
const { httpUrl } = require('./feederXml');

const FORMAT = 'ortix-feeder';
const VERSION = 1;
const MAX_SUBS = 2000;
const MAX_FOLDERS = 5000;
const MAX_ITEMS = 5000;
// The server accepts request bodies up to 2 MB, and a document is imported as one body.
const MAX_DOC_BYTES = 1900 * 1024;
const FUTURE_MS = 24 * 60 * 60 * 1000;

const SECRET_NAME = /(key|token|auth|secret|pass|pwd|sig|session|sid|hash|code)/i;
// Identifiers that are long but public, such as YouTube's.
const PUBLIC_NAME = /^(channel_id|playlist_id)$/i;
const LONG_TOKEN = /[A-Za-z0-9_]{24,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const looksRandom = (s) => (s.match(new RegExp(LONG_TOKEN, 'gi')) || [])
  .some(t => /\d/.test(t) && /[a-z]/i.test(t));

/**
 * Whether an address carries something private. `strict` (feed addresses) also refuses long
 * random-looking pieces; article addresses often have long public identifiers.
 */
function secretUrl(value, strict = false) {
  let url;
  try { url = new URL(value); } catch { return false; }
  if (url.username || url.password) return true;
  for (const [name, v] of url.searchParams) {
    if (SECRET_NAME.test(name)) return true;
    if (strict && !PUBLIC_NAME.test(name) && looksRandom(v)) return true;
  }
  return strict && url.pathname.split('/').some(looksRandom);
}

const scrub = (text) => text.replace(/https?:\/\/[^\s"'<>]+/gi, (u) => (secretUrl(u) ? '…' : u));

/**
 * What a device needs to write a saved or read mark in the folder by itself, while the server
 * cannot be reached: the article's identifier, or nothing when the article must not be shared.
 */
function shareKey({ url, guid, link }) {
  return secretUrl(url, true) || secretUrl(guid) || secretUrl(link) ? null : guid;
}

// ── Local changes ────────────────────────────────────────────────────────────

/** Adds a subscription if missing. A new one is stamped after any earlier removal. */
function addSubscription(userId, sub, at = Date.now()) {
  const db = getDb();
  const key = [userId, sub.url, JSON.stringify(sub.folder)];
  const gone = db.prepare('SELECT removed_at FROM feeder_removed WHERE user_id = ? AND feed_url = ? AND folder = ?').get(...key);
  const changes = db.prepare(`INSERT OR IGNORE INTO feeder_subs
      (user_id, feed_url, title, site_url, folder, position, added_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(userId, sub.url, sub.title, sub.siteUrl, key[2], sub.position, Math.max(at, (gone?.removed_at || 0) + 1)).changes;
  db.prepare('DELETE FROM feeder_removed WHERE user_id = ? AND feed_url = ? AND folder = ?').run(...key);
  return changes;
}

/** Removes a subscription and remembers when, so another device does not bring it back. */
function removeSubscription(userId, url, folder, at) {
  const db = getDb();
  const key = [userId, url, JSON.stringify(folder)];
  db.prepare(`INSERT INTO feeder_removed (user_id, feed_url, folder, removed_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(user_id, feed_url, folder) DO UPDATE SET removed_at = MAX(removed_at, excluded.removed_at)`)
    .run(...key, at);
  db.prepare('DELETE FROM feeder_subs WHERE user_id = ? AND feed_url = ? AND folder = ?').run(...key);
  if (db.prepare('SELECT 1 FROM feeder_subs WHERE user_id = ? AND feed_url = ?').get(userId, url)) return;
  // Saved articles stay, the rest goes with the subscription.
  db.prepare('DELETE FROM feeder_items WHERE user_id = ? AND feed_url = ? AND is_saved = 0').run(userId, url);
  db.prepare('DELETE FROM feeder_feeds WHERE user_id = ? AND feed_url = ?').run(userId, url);
}

// ── Export ───────────────────────────────────────────────────────────────────

/** The same data gives the same document, so a file is rewritten only when something changed. */
function exportShared(userId) {
  const db = getDb();
  const all = db.prepare(`
    SELECT feed_url AS url, title, site_url AS siteUrl, folder, position, added_at AS at, 0 AS removed
    FROM feeder_subs WHERE user_id = @userId
    UNION ALL
    SELECT feed_url, '', '', folder, 0, removed_at, 1 FROM feeder_removed WHERE user_id = @userId
    ORDER BY url, folder
  `).all({ userId });
  const isPrivate = new Set(all.filter(s => secretUrl(s.url, true)).map(s => s.url));
  const subs = all.filter(s => !isPrivate.has(s.url)).map(s => ({
    ...s,
    siteUrl: secretUrl(s.siteUrl) ? '' : s.siteUrl,
    folder: JSON.parse(s.folder),
    removed: !!s.removed,
  }));
  const folders = db.prepare('SELECT folder, position FROM feeder_folders WHERE user_id = ? ORDER BY position, folder')
    .all(userId).map(r => ({ path: JSON.parse(r.folder), position: r.position }));

  const doc = { format: FORMAT, version: VERSION, folders, subs, items: [] };
  let size = Buffer.byteLength(JSON.stringify(doc));
  let omitted = 0;
  // Saved articles first, then the latest changes.
  const rows = db.prepare(`
    SELECT feed_url AS url, guid, title, link, author, published_at AS publishedAt, content,
           is_read AS read, read_at AS readAt, is_saved AS saved, saved_at AS savedAt
    FROM feeder_items WHERE user_id = ? AND (read_at > 0 OR saved_at > 0)
    ORDER BY is_saved DESC, MAX(read_at, saved_at) DESC, feed_url, guid LIMIT ?
  `).all(userId, MAX_ITEMS);
  for (const row of rows) {
    if (isPrivate.has(row.url) || secretUrl(row.url, true) || secretUrl(row.guid)) continue;
    const { content, ...rest } = row;
    const item = { ...rest, link: secretUrl(row.link) ? '' : row.link, read: !!row.read, saved: !!row.saved };
    const full = item.saved && content ? { ...item, content: scrub(content) } : null;
    const fits = [full, item].find(c => c && size + Buffer.byteLength(JSON.stringify(c)) + 1 <= MAX_DOC_BYTES);
    if (fits !== (full || item)) omitted++;
    if (!fits) continue;
    size += Buffer.byteLength(JSON.stringify(fits)) + 1;
    doc.items.push(fits);
  }
  return { doc, privateFeeds: isPrivate.size, omitted };
}

// ── Import ───────────────────────────────────────────────────────────────────

const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
const number = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
const validFolder = (v) => Array.isArray(v) && v.length <= 12 &&
  v.every(n => typeof n === 'string' && n.length > 0 && n.length <= 200);
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max).filter(e => e && typeof e === 'object') : []);

/** Merges one document and returns how many things changed here. */
function mergeShared(userId, doc, now = Date.now()) {
  if (doc?.format !== FORMAT || doc.version !== VERSION) {
    throw Object.assign(new Error('feeder.error_shared'), { status: 400 });
  }
  const db = getDb();
  const stamp = (v) => Math.min(number(v), now + FUTURE_MS);
  const getSub = db.prepare('SELECT title, added_at FROM feeder_subs WHERE user_id = ? AND feed_url = ? AND folder = ?');
  const getGone = db.prepare('SELECT removed_at FROM feeder_removed WHERE user_id = ? AND feed_url = ? AND folder = ?');
  const countSubs = db.prepare('SELECT COUNT(*) AS n FROM feeder_subs WHERE user_id = ?');
  const subscribed = db.prepare('SELECT 1 FROM feeder_subs WHERE user_id = ? AND feed_url = ?');
  const getItem = db.prepare(`SELECT id, content, is_read, read_at, is_saved, saved_at FROM feeder_items
    WHERE user_id = ? AND feed_url = ? AND guid = ?`);
  // Later change wins; at the same instant "yes" wins, so every device ends the same.
  const newer = (value, at, oldValue, oldAt) => at > oldAt || (at === oldAt && at > 0 && value && !oldValue);

  return db.transaction(() => {
    let changed = 0;
    const addFolder = db.prepare('INSERT OR IGNORE INTO feeder_folders (user_id, folder, position) VALUES (?, ?, ?)');
    for (const f of list(doc.folders, MAX_FOLDERS)) {
      if (validFolder(f.path) && f.path.length) {
        changed += addFolder.run(userId, JSON.stringify(f.path), number(f.position)).changes;
      }
    }

    for (const s of list(doc.subs, MAX_SUBS * 2)) {
      const url = httpUrl(s.url);
      if (!url || !validFolder(s.folder)) continue;
      const key = [userId, url, JSON.stringify(s.folder)];
      const at = stamp(s.at);
      const here = getSub.get(...key);
      const gone = getGone.get(...key);
      if (s.removed === true) {
        if (here ? here.added_at > at : gone && gone.removed_at >= at) continue;
        removeSubscription(userId, url, s.folder, at);
        changed++;
      } else if (here) {
        const title = text(s.title, 500);
        db.prepare(`UPDATE feeder_subs SET added_at = MAX(added_at, ?) WHERE user_id = ? AND feed_url = ? AND folder = ?`)
          .run(at, ...key);
        // A feed known only by its address takes the title another device already has.
        if (here.title === url && title && title !== url) {
          db.prepare('UPDATE feeder_subs SET title = ? WHERE user_id = ? AND feed_url = ? AND folder = ?').run(title, ...key);
          changed++;
        }
      } else if (!(gone && gone.removed_at >= at) && countSubs.get(userId).n < MAX_SUBS) {
        changed += addSubscription(userId, {
          url, folder: s.folder, title: text(s.title, 500) || url,
          siteUrl: httpUrl(s.siteUrl), position: number(s.position),
        }, at);
      }
    }

    for (const i of list(doc.items, MAX_ITEMS * 2)) {
      const url = httpUrl(i.url);
      const guid = text(i.guid, 2048);
      if (!url || !guid) continue;
      const read = i.read === true, saved = i.saved === true;
      const readAt = stamp(i.readAt), savedAt = stamp(i.savedAt);
      const content = text(i.content, 20000);
      const here = getItem.get(userId, url, guid);
      if (!here) {
        if (!saved && !subscribed.get(userId, url)) continue;
        // Not downloaded here yet: the next refresh completes it and keeps these marks.
        db.prepare(`INSERT INTO feeder_items (user_id, feed_url, guid, title, link, author, published_at, content,
            fetched_at, is_read, read_at, is_saved, saved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(userId, url, guid, text(i.title, 500), httpUrl(i.link), text(i.author, 200),
            number(i.publishedAt) || null, content, now, read ? 1 : 0, readAt, saved ? 1 : 0, savedAt);
        changed++;
        continue;
      }
      if (newer(read, readAt, !!here.is_read, here.read_at)) {
        db.prepare('UPDATE feeder_items SET is_read = ?, read_at = ? WHERE id = ?').run(read ? 1 : 0, readAt, here.id);
        changed++;
      }
      if (newer(saved, savedAt, !!here.is_saved, here.saved_at)) {
        db.prepare('UPDATE feeder_items SET is_saved = ?, saved_at = ? WHERE id = ?').run(saved ? 1 : 0, savedAt, here.id);
        changed++;
      }
      if (!here.content && content) {
        db.prepare('UPDATE feeder_items SET content = ? WHERE id = ?').run(content, here.id);
        changed++;
      }
    }
    return changed;
  })();
}

module.exports = { exportShared, mergeShared, shareKey, addSubscription, removeSubscription, secretUrl, MAX_SUBS };
