'use strict';
// Feeder: RSS/Atom inside Ortix Libreria. The server is what the devices of one account share:
// subscriptions, groups, read and saved live here; each device keeps an offline copy.
// Everything is per user (also with SHARED_LIBRARY), and feed addresses are never logged,
// because some carry a private token.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { getDb } = require('../db');
const { authenticateToken } = require('../middleware/auth');
const { parseOpml, parseFeed, httpUrl, MAX_ENTRIES } = require('../utils/feederXml');
const { fetchFeed, fetchImage } = require('../utils/feederFetch');
const { acceptedType } = require('../utils/feederImages');
const { exportShared, mergeShared, addSubscription, removeSubscription, shareKey, MAX_SUBS } = require('../utils/feederShare');

const router = express.Router();
router.use(authenticateToken);

const SNAPSHOT_ITEMS = 1000;
const REFRESH_BUDGET_MS = 20000;
const REFRESH_PARALLEL = 4;
const MIN_REFETCH_MS = 60 * 1000;

const fetchLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 120, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `feeder:${req.user.id}`,
});

// Pictures are downloaded only when a device shows them: nothing is fetched in advance.
const imageLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, max: 600, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => `feeder-img:${req.user.id}`,
});

// The async function also catches what a handler throws straight away.
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err.status === 400) return res.status(400).json({ error: err.message });
    console.error('[feeder]', err.message);
    res.status(500).json({ error: 'Internal server error' });
  }
};

const folderKey = (path) => JSON.stringify(path);

function snapshot(userId) {
  const db = getDb();
  const folders = db.prepare('SELECT folder FROM feeder_folders WHERE user_id = ? ORDER BY position, id')
    .all(userId).map(r => JSON.parse(r.folder));
  const subs = db.prepare(`
    SELECT s.id, s.feed_url AS url, s.title, s.site_url AS siteUrl, s.folder, f.error
    FROM feeder_subs s
    LEFT JOIN feeder_feeds f ON f.user_id = s.user_id AND f.feed_url = s.feed_url
    WHERE s.user_id = ? ORDER BY s.position, s.id
  `).all(userId).map(r => ({ ...r, folder: JSON.parse(r.folder), error: r.error || '' }));
  // Newest items, plus every saved one however old.
  const items = db.prepare(`
    SELECT id, feed_url AS url, guid, title, link, author, published_at AS publishedAt, content,
           is_read AS read, is_saved AS saved, read_at AS readAt, saved_at AS savedAt, images
    FROM feeder_items
    WHERE user_id = @userId AND (is_saved = 1 OR id IN (
      SELECT id FROM feeder_items WHERE user_id = @userId
      ORDER BY COALESCE(published_at, fetched_at) DESC, id DESC LIMIT @limit))
    ORDER BY COALESCE(published_at, fetched_at) DESC, id DESC
  `).all({ userId, limit: SNAPSHOT_ITEMS }).map(({ guid, ...r }) => ({
    ...r, key: shareKey({ url: r.url, guid, link: r.link }), read: !!r.read, saved: !!r.saved,
    // Devices get where each picture goes, never where it comes from.
    images: JSON.parse(r.images).map(p => p.at),
  }));
  return { folders, subs, items };
}

/** Adds what is missing and leaves what is there, so importing twice changes nothing. */
function subscribe(userId, { folders, feeds }) {
  const db = getDb();
  const addFolder = db.prepare('INSERT OR IGNORE INTO feeder_folders (user_id, folder, position) VALUES (?, ?, ?)');
  const count = db.prepare('SELECT COUNT(*) AS n FROM feeder_subs WHERE user_id = ?');
  return db.transaction(() => {
    let added = 0;
    for (const f of folders) addFolder.run(userId, folderKey(f.path), f.id);
    for (const f of feeds) {
      added += addSubscription(userId, { ...f, position: f.id });
    }
    if (count.get(userId).n > MAX_SUBS) {
      throw Object.assign(new Error('feeder.error_too_many'), { status: 400 });
    }
    return added;
  })();
}

router.get('/snapshot', wrap((req, res) => res.json(snapshot(req.user.id))));

// Only the addresses a feed of this account declared: this is not a general purpose proxy.
router.get('/items/:id/images/:n', imageLimiter, wrap(async (req, res) => {
  const row = getDb().prepare('SELECT images FROM feeder_items WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  const picture = row && JSON.parse(row.images)[Number(req.params.n)];
  if (!picture) return res.status(404).json({ error: 'Not found' });
  let body;
  try {
    body = await fetchImage(picture.url);
  } catch {
    return res.status(502).json({ error: 'feeder.error_image' });
  }
  const type = acceptedType(body);
  if (!type) return res.status(415).json({ error: 'feeder.error_image' });
  res.set({ 'Content-Type': type, 'Cache-Control': 'private, max-age=604800' }).send(body);
}));

router.post('/opml/preview', wrap((req, res) => {
  const parsed = parseOpml(req.body?.opml);
  const have = new Set(getDb().prepare('SELECT feed_url, folder FROM feeder_subs WHERE user_id = ?')
    .all(req.user.id).map(r => `${r.feed_url}\n${r.folder}`));
  res.json({
    folders: parsed.folders,
    feeds: parsed.feeds.map(f => ({ ...f, subscribed: have.has(`${f.url}\n${folderKey(f.folder)}`) })),
    skipped: parsed.skipped,
  });
}));

router.post('/opml/import', wrap((req, res) => {
  const parsed = parseOpml(req.body?.opml);
  const wantedFeeds = new Set(Array.isArray(req.body.feeds) ? req.body.feeds : []);
  const wantedFolders = new Set(Array.isArray(req.body.folders) ? req.body.folders : []);
  const feeds = parsed.feeds.filter(f => wantedFeeds.has(f.id));
  // Chosen groups, plus every group above a chosen feed or group: the structure stays as it was.
  const keep = new Set();
  const addPath = (path) => { for (let i = 1; i <= path.length; i++) keep.add(folderKey(path.slice(0, i))); };
  feeds.forEach(f => addPath(f.folder));
  parsed.folders.filter(f => wantedFolders.has(f.id)).forEach(f => addPath(f.path));
  const added = subscribe(req.user.id, { folders: parsed.folders.filter(f => keep.has(folderKey(f.path))), feeds });
  res.json({ added, selected: feeds.length });
}));

router.post('/subscriptions', wrap((req, res) => {
  const url = httpUrl(req.body?.url);
  if (!url) return res.status(400).json({ error: 'feeder.error_url' });
  const group = String(req.body.group || '').trim().slice(0, 200);
  const folder = group ? [group] : [];
  const last = getDb().prepare('SELECT COALESCE(MAX(position), 0) AS p FROM feeder_subs WHERE user_id = ?').get(req.user.id).p;
  const folderLast = getDb().prepare('SELECT COALESCE(MAX(position), 0) AS p FROM feeder_folders WHERE user_id = ?').get(req.user.id).p;
  const added = subscribe(req.user.id, {
    folders: group ? [{ id: folderLast + 1, path: folder }] : [],
    feeds: [{ id: last + 1, url, title: url, siteUrl: '', folder }],
  });
  res.json({ added });
}));

router.delete('/subscriptions/:id', wrap((req, res) => {
  const db = getDb();
  const sub = db.prepare('SELECT feed_url, folder, added_at FROM feeder_subs WHERE id = ? AND user_id = ?')
    .get(req.params.id, req.user.id);
  if (!sub) return res.status(404).json({ error: 'Not found' });
  db.transaction(() => removeSubscription(req.user.id, sub.feed_url, JSON.parse(sub.folder),
    Math.max(Date.now(), sub.added_at + 1)))();
  res.status(204).end();
}));

// Changes made on a device, possibly while offline. `ago` is how long before this request the
// change was made (milliseconds): a device with a wrong clock cannot win over a newer change.
// `seen` is the stamp the device was looking at: if nothing happened since, its change comes
// after that stamp, even when it was set by a device whose clock runs ahead.
router.post('/state', wrap((req, res) => {
  const changes = Array.isArray(req.body?.changes) ? req.body.changes.slice(0, 5000) : [];
  const db = getDb();
  const now = Date.now();
  const fields = Object.fromEntries(['read', 'saved'].map(f => [f, {
    get: db.prepare(`SELECT ${f}_at AS at FROM feeder_items WHERE id = ? AND user_id = ?`),
    set: db.prepare(`UPDATE feeder_items SET is_${f} = ?, ${f}_at = ? WHERE id = ? AND user_id = ?`),
  }]));
  db.transaction(() => {
    for (const c of changes) {
      if (!c || (c.field !== 'read' && c.field !== 'saved') || !Number.isInteger(c.id)) continue;
      const stored = fields[c.field].get.get(c.id, req.user.id);
      if (!stored) continue;
      let at = now - Math.max(0, Number(c.ago) || 0);
      if (c.seen === stored.at) at = Math.max(at, stored.at + 1);
      if (stored.at <= at) fields[c.field].set.run(c.value ? 1 : 0, at, c.id, req.user.id);
    }
  })();
  res.json({ ok: true });
}));

// The exchange with the folder shared through Ortix. The app reads and writes the files; the
// merging happens here, so every device follows the same rules.
router.get('/shared/export', wrap((req, res) => res.json(exportShared(req.user.id))));

router.post('/shared/import', wrap((req, res) => res.json({ changed: mergeShared(req.user.id, req.body) })));

async function refreshOne(userId, url) {
  const db = getDb();
  const known = db.prepare('SELECT etag, last_modified FROM feeder_feeds WHERE user_id = ? AND feed_url = ?').get(userId, url);
  const remember = db.prepare(`
    INSERT INTO feeder_feeds (user_id, feed_url, etag, last_modified, fetched_at, error)
    VALUES (@userId, @url, @etag, @lastModified, @now, @error)
    ON CONFLICT(user_id, feed_url) DO UPDATE SET
      etag = excluded.etag, last_modified = excluded.last_modified,
      fetched_at = excluded.fetched_at, error = excluded.error`);
  const row = { userId, url, etag: known?.etag || '', lastModified: known?.last_modified || '', error: '' };
  try {
    const got = await fetchFeed(url, row);
    if (got.notModified) return remember.run({ ...row, now: Date.now() });
    const feed = parseFeed(got.text, url);
    const insert = db.prepare(`
      INSERT INTO feeder_items (user_id, feed_url, guid, title, link, author, published_at, content, images, fetched_at)
      VALUES (@userId, @url, @guid, @title, @link, @author, @publishedAt, @content, @images, @now)
      ON CONFLICT(user_id, feed_url, guid) DO UPDATE SET
        title = excluded.title, link = excluded.link, author = excluded.author, content = excluded.content,
        images = excluded.images`);
    db.transaction(() => {
      // Unsubscribed while the download was running: keep nothing.
      if (!db.prepare('SELECT 1 FROM feeder_subs WHERE user_id = ? AND feed_url = ?').get(userId, url)) return;
      const now = Date.now();
      for (const item of feed.items) insert.run({ userId, url, now, ...item, images: JSON.stringify(item.images) });
      db.prepare(`
        DELETE FROM feeder_items WHERE user_id = @userId AND feed_url = @url AND is_saved = 0
          AND fetched_at < @now AND id NOT IN (
            SELECT id FROM feeder_items WHERE user_id = @userId AND feed_url = @url
            ORDER BY COALESCE(published_at, fetched_at) DESC, id DESC LIMIT @keep)
          AND guid NOT IN (SELECT value FROM json_each(@current))
      `).run({ userId, url, now, keep: MAX_ENTRIES, current: JSON.stringify(feed.items.map(i => i.guid)) });
      // A feed added by address alone takes the feed's own title.
      if (feed.title) {
        db.prepare('UPDATE feeder_subs SET title = ? WHERE user_id = ? AND feed_url = ? AND title = ?')
          .run(feed.title, userId, url, url);
      }
      remember.run({ ...row, etag: got.etag, lastModified: got.lastModified, now });
    })();
  } catch (err) {
    remember.run({ ...row, now: Date.now(), error: err.code === 'EFEEDADDR' ? 'address' : 'fetch' });
  }
}

// Downloads the feeds not fetched since `since`, for a limited time; the client calls again
// while `remaining` is above zero, so a large list never outlives a proxy timeout.
router.post('/refresh', fetchLimiter, wrap(async (req, res) => {
  const now = Date.now();
  const since = Number(req.body?.since) || now - MIN_REFETCH_MS;
  const due = getDb().prepare(`
    SELECT DISTINCT s.feed_url AS url, f.fetched_at FROM feeder_subs s
    LEFT JOIN feeder_feeds f ON f.user_id = s.user_id AND f.feed_url = s.feed_url
    WHERE s.user_id = ? AND (f.fetched_at IS NULL OR f.fetched_at <= ?)
    ORDER BY COALESCE(f.fetched_at, 0)
  `).all(req.user.id, since).map(r => r.url);
  let next = 0;
  await Promise.all(Array.from({ length: REFRESH_PARALLEL }, async () => {
    while (next < due.length && Date.now() - now < REFRESH_BUDGET_MS) await refreshOne(req.user.id, due[next++]);
  }));
  res.json({ done: next, remaining: due.length - next, since });
}));

module.exports = router;
