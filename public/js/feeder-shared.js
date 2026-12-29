/**
 * feeder-shared.js — the Feeder and Ortix: the shared folder and the list shown by Ortix
 * Launcher. No DOM, so it can be tested with a made-up folder. Only the Android app can reach
 * them, through the `OrtixFeeder` message port; a browser has neither.
 */

const ANSWER_MS = 20000;
const LAUNCHER_MAX = 50;
// The server refuses larger request bodies, and our own files stay below this.
const MAX_FILE_BYTES = 2000 * 1024;

/** Requests and answers over the app's message port, or null outside the app. */
export function appBridge(port) {
  if (!port || typeof port.postMessage !== 'function') return null;
  const waiting = new Map();
  let last = 0;
  port.onmessage = (event) => {
    let answer;
    try { answer = JSON.parse(event.data); } catch { return; }
    const job = waiting.get(answer.id);
    if (!job) return;
    waiting.delete(answer.id);
    clearTimeout(job.timer);
    if (answer.error) job.reject(new Error(answer.error));
    else job.resolve(answer);
  };
  return (type, data = {}, timeout = ANSWER_MS) => new Promise((resolve, reject) => {
    const id = ++last;
    const timer = timeout && setTimeout(() => { waiting.delete(id); reject(new Error('timeout')); }, timeout);
    waiting.set(id, { resolve, reject, timer });
    port.postMessage(JSON.stringify({ ...data, id, type }));
  });
}

/**
 * Take in what the files of the folder say. `done` remembers what was already sent, so an
 * unchanged file costs nothing. Returns how many things changed on the server.
 */
export async function importFolder({ files, api, done = new Map() }) {
  let changed = 0;
  for (const { name, text } of files) {
    if (done.get(name) === text) continue;
    try {
      const doc = JSON.parse(text);
      if (!doc || typeof doc !== 'object' || new TextEncoder().encode(text).length > MAX_FILE_BYTES) {
        done.set(name, text);
        continue;
      }
      changed += (await api('/feeder/shared/import', { method: 'POST', body: text })).changed;
    } catch (err) {
      // Half written, damaged or from a newer version: leave it and go on with the others.
      if (!(err instanceof SyntaxError) && err.status !== 400) throw err;
    }
    done.set(name, text);
  }
  return changed;
}

/** What this installation puts in the folder. */
export async function folderDocument(api) {
  const { doc, privateFeeds, omitted } = await api('/feeder/shared/export');
  return { text: JSON.stringify(doc), privateFeeds, omitted };
}

export const groupKey = (path) => JSON.stringify(path);
const within = (folder, path) => path.every((name, i) => folder[i] === name);

const oneLine = (text, max) => String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);

/**
 * The only data Ortix Launcher gets, for the articles of the chosen groups: identifier, title,
 * feed name, date, the first words, state, group and whether there is a picture. No address and
 * no full text. A group includes its sub-groups; the empty path is the feeds outside any group.
 * Unread and saved come first in the room there is, then the latest already read.
 */
export function launcherList(snapshot, choice, max = LAUNCHER_MAX) {
  if (!choice?.enabled) return { enabled: false, groups: [], articles: [] };
  const chosen = (choice.groups || []).map(k => JSON.parse(k));
  const wanted = (folder) => chosen.some(p => (p.length ? within(folder, p) : !folder.length));
  const feeds = new Map();
  for (const sub of snapshot.subs) {
    if (wanted(sub.folder) && !feeds.has(sub.url)) feeds.set(sub.url, sub);
  }
  const mine = snapshot.items.filter(i => feeds.has(i.url));
  const keep = new Set([...mine.filter(i => !i.read || i.saved), ...mine.filter(i => i.read && !i.saved)].slice(0, max));
  const articles = mine.filter(i => keep.has(i)).map(i => ({
    id: i.id, title: (i.title || '').slice(0, 300), group: feeds.get(i.url).folder,
    read: !!i.read, saved: !!i.saved, published: i.publishedAt || 0,
    site: oneLine(feeds.get(i.url).title, 120), preview: oneLine(i.content, 200), image: !!i.images?.length,
  }));
  const there = (p) => (p.length ? snapshot.folders.some(f => within(f, p) && f.length === p.length)
    : snapshot.subs.some(s => !s.folder.length));
  return { enabled: true, groups: chosen.filter(there), articles };
}
