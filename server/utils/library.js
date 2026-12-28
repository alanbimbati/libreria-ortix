// Shared library (Ortix Libreria): with SHARED_LIBRARY=1 every account sees the same catalog,
// the one owned by the first user (the admin). A book stays a single row and a single file;
// what is personal lives elsewhere and is keyed by the user who is reading:
//   - reading_progress, bookmarks, annotations, reading_sessions, chapter_visits, stats
//     (these already carry their own user_id), and
//   - read status, rating and "last opened" in book_user_state (they used to be columns of
//     books, which would make them shared).
// Without SHARED_LIBRARY every helper below falls back to the upstream per-user behaviour:
// the "library owner" of a user is the user.
const { getDb } = require('../db');

function sharedEnabled() {
  return /^(1|true|yes|on)$/i.test(String(process.env.SHARED_LIBRARY || ''));
}

let ownerCache;
function ownerId() {
  if (ownerCache == null) {
    ownerCache = getDb().prepare('SELECT id FROM users ORDER BY id ASC LIMIT 1').get()?.id ?? null;
  }
  return ownerCache;
}

// The user whose books and shelves the given user sees.
function libraryOwnerId(userId) {
  if (!sharedEnabled()) return userId;
  return ownerId() ?? userId;
}

// For "user_id IN (?, ?)" filters on books: the shared catalog plus the user's own rows
// (ephemeral BookOrbit peeks are always created under the reading user).
function bookScope(userId) {
  return [libraryOwnerId(userId), userId];
}

// Only the library owner may change the shared catalog (delete books, edit shelves...).
function canEditLibrary(userId) {
  return !sharedEnabled() || libraryOwnerId(userId) === userId;
}

function getUserState(db, userId, bookId) {
  return db.prepare(
    'SELECT read_status, rating, status_modified, last_opened_at FROM book_user_state WHERE user_id = ? AND book_id = ?'
  ).get(userId, bookId) || { read_status: '', rating: null, status_modified: null, last_opened_at: null };
}

// fields: any of read_status, rating, status_modified, last_opened_at. Values are SQL
// expressions only through the `now` sentinel, so callers never build SQL.
function setUserState(db, userId, bookId, fields) {
  const cols = Object.keys(fields);
  if (!cols.length) return;
  const allowed = ['read_status', 'rating', 'status_modified', 'last_opened_at'];
  for (const c of cols) if (!allowed.includes(c)) throw new Error(`book_user_state: bad column ${c}`);
  const val = c => (fields[c] === 'now' && c !== 'read_status' ? Math.floor(Date.now() / 1000) : fields[c]);
  db.prepare(`
    INSERT INTO book_user_state (user_id, book_id, ${cols.join(', ')})
    VALUES (?, ?, ${cols.map(() => '?').join(', ')})
    ON CONFLICT (user_id, book_id) DO UPDATE SET ${cols.map(c => `${c} = excluded.${c}`).join(', ')}
  `).run(userId, bookId, ...cols.map(val));
}

// Copy the old per-book columns into book_user_state for the book's owner, once.
function migrateUserState(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS book_user_state (
      user_id         INTEGER NOT NULL,
      book_id         INTEGER NOT NULL,
      read_status     TEXT    DEFAULT '',
      rating          INTEGER,
      status_modified INTEGER,
      last_opened_at  INTEGER,
      PRIMARY KEY (user_id, book_id),
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    );
  `);
  // A shared book is read by several users: archive each reader's sessions under that reader,
  // not all of them under the book's owner (upstream's version of this trigger, see db.js).
  db.exec(`
    DROP TRIGGER IF EXISTS trg_books_archive_stats;
    CREATE TRIGGER trg_books_archive_stats
    BEFORE DELETE ON books
    WHEN EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id)
     AND EXISTS (
       SELECT 1 FROM reading_sessions
        WHERE book_id = OLD.id AND end_ts IS NOT NULL AND pages_nav >= 2 AND (end_ts - start_ts) >= 60
     )
    BEGIN
      INSERT INTO book_stats_archive
        (user_id, document_hash, title, author, total_secs, sessions, pages, first_read, last_read)
      SELECT user_id, OLD.file_hash, OLD.title, COALESCE(OLD.author, ''),
             SUM(end_ts - start_ts), COUNT(*), SUM(pages_nav), MIN(start_ts), MAX(start_ts)
        FROM reading_sessions
       WHERE book_id = OLD.id AND end_ts IS NOT NULL AND pages_nav >= 2 AND (end_ts - start_ts) >= 60
       GROUP BY user_id;
    END;
  `);
  const done = db.prepare("SELECT value FROM app_settings WHERE key = 'book_user_state_migrated'").get();
  if (done) return;
  db.transaction(() => {
    db.prepare(`
      INSERT OR IGNORE INTO book_user_state (user_id, book_id, read_status, rating, status_modified, last_opened_at)
      SELECT user_id, id, COALESCE(read_status, ''), rating, status_modified, last_opened_at
        FROM books
       WHERE COALESCE(read_status, '') != '' OR rating IS NOT NULL OR last_opened_at IS NOT NULL
    `).run();
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('book_user_state_migrated', '1')").run();
  })();
}

module.exports = { sharedEnabled, libraryOwnerId, bookScope, canEditLibrary, getUserState, setUserState, migrateUserState };
