/**
 * feeder.js — the Feeder page. Remote text is only ever set with textContent.
 */
import { apiFetch, getToken } from './api.js';
import { initI18n, t } from './i18n.js';
import { syncStatusBarAppearance } from './ui.js';
import { queueChange, applyPending, syncFeeder } from './feeder-state.js';
import { appBridge, importFolder, folderDocument, markDocument, nativeCopy, launcherList, groupKey } from './feeder-shared.js';
import { picture, shrink, picturesOn, setPictures } from './feeder-images.js';

const $ = (id) => document.getElementById(id);
const PAGE = 100;

if (!getToken()) window.location.href = '/login.html';

// ── Offline copy, one per account ────────────────────────────────────────────
let _db;
function openDb() {
  _db ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('codexa-feeder', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('kv');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return _db;
}
function userKey() {
  try {
    const user = JSON.parse(localStorage.getItem('br_user') || '{}');
    return user.id ?? user.username ?? '';
  } catch { return ''; }
}
function idb(mode, run) {
  return openDb().then(db => new Promise((resolve, reject) => {
    // Written through to disk: Android ends apps at any time, and a half-written record makes
    // Chromium drop the whole database, with the changes still waiting to be sent.
    const tx = db.transaction('kv', mode, { durability: 'strict' });
    const req = run(tx.objectStore('kv'));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
  }));
}
const store = {
  get: (name) => idb('readonly', s => s.get(`${userKey()}:${name}`)),
  set: (name, value) => idb('readwrite', s => s.put(value, `${userKey()}:${name}`)),
};

// ── State ────────────────────────────────────────────────────────────────────
let data = { folders: [], subs: [], items: [] };
let filter = 'unread';
let source = 'all';       // 'all' | 'folder:<json path>' | 'sub:<id>'
let shown = PAGE;
let openId = null;
let chain = Promise.resolve();

const serial = (job) => (chain = chain.then(job, job));

function setStatus(text) { $('feeder-status').textContent = text || ''; }

// ── Ortix: shared folder and Launcher (only inside the Android app) ──────────
const ortix = appBridge(window.OrtixFeeder);
const imported = new Map();
let folderName = '';
let launcher = { enabled: false, groups: [] };
const ask = (type, extra, timeout) => ortix(type, { account: String(userKey()), ...extra }, timeout);

async function shareFolder() {
  if (!ortix || !folderName) return;
  try {
    const { files } = await ask('read');
    if (await importFolder({ files, api: apiFetch, done: imported })) {
      data = await syncFeeder({ store, api: apiFetch });
    }
    const { text, privateFeeds } = await folderDocument(apiFetch);
    await ask('write', { text });
    await store.set('document', text);
    showFolder(privateFeeds);
  } catch {
    $('ortix-folder').textContent = t('feeder.folder_error');
  }
}

// ── The app's own list and article, shown before this page is ready ──────────
let wanted = 0;           // article open on the app's screen
// An older app never answers the new requests: only ask one that says it has them.
let nativeScreen = false;
let lastKept = '';
let keeping = Promise.resolve();

/** Take over the marks made on the app's screen. */
async function takeNative() {
  if (!nativeScreen) return;
  try {
    const { changes = [], want = 0 } = await ask('changes');
    wanted = want;
    if (!changes.length) return;
    let pending = (await store.get('pending')) || {};
    for (const c of changes) {
      if (c.field !== 'read' && c.field !== 'saved') continue;
      pending = queueChange(pending, c.id, c.field, c.value, c.at, seenStamp(c.id, c.field));
    }
    await store.set('pending', pending);
    data = applyPending(data, pending);
    await ask('changes', { done: changes.map(c => c.seq) });
  } catch { /* they stay in the app for the next time */ }
}

/** A colour as #rrggbb, whatever way the style sheet writes it. */
function hex(variable) {
  const paint = document.createElement('canvas').getContext('2d');
  paint.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(variable).trim();
  return paint.fillStyle;
}

function keepNative() {
  if (!nativeScreen || !(data.subs.length || data.items.length)) return;
  keeping = keeping.then(async () => {
    const labels = Object.fromEntries(['all', 'all_feeds', 'manage', 'no_feeds', 'no_articles', 'mark_read',
      'mark_unread', 'mark_all', 'save', 'unsave'].map(name => [name, t(`feeder.${name}`)]));
    const theme = {
      bg: hex('--color-bg'), surface: hex('--color-surface'), text: hex('--color-text'),
      muted: hex('--color-text-muted'), accent: hex('--color-accent'), link: hex('--f-link'),
    };
    const copy = { ...nativeCopy(data, wanted), labels, theme, status: $('feeder-status').textContent };
    const text = JSON.stringify(copy);
    if (text === lastKept) return;
    const { missing = [] } = await ask('keep', { data: copy });
    lastKept = text;
    for (const [id, n] of missing) {
      const blob = await picture(userKey(), id, n);
      if (blob) await ask('keepImage', { article: id, n, data: await asText(await shrink(blob, 720, 0.75)) });
    }
  }).catch(() => {});
}

/** With the server out of reach, the marks still waiting go into the folder at once. */
async function markFolder() {
  if (!ortix || !folderName) return;
  try {
    const pending = (await store.get('pending')) || {};
    const snapshot = await store.get('snapshot');
    if (!snapshot || !Object.keys(pending).length) return;
    let last = await store.get('document');
    if (!last) {
      const { files, own } = await ask('read');
      last = files.find(f => f.name === own)?.text;
    }
    const text = markDocument(last, snapshot, pending);
    if (!text) return;
    await ask('write', { text });
    await store.set('document', text);
  } catch {
    $('ortix-folder').textContent = t('feeder.folder_error');
  }
}

/** Whether the folder is shared, with whom, whether it is up to date, and conflicts. */
async function showSyncthing() {
  if (!nativeScreen) return;
  let state;
  try { state = await ask('syncthing'); } catch { return; }
  const lines = [];
  if (!state.available) {
    lines.push(t('feeder.sync_no_ortix'));
  } else {
    lines.push(state.explanation);
    if (state.elsewhere) lines.push(t('feeder.sync_elsewhere'));
    for (const d of state.devices) {
      const how = d.upToDate ? 'sync_up_to_date' : d.connected ? 'sync_behind' : 'sync_away';
      lines.push(`${d.name}: ${t(`feeder.${how}`)}`);
    }
    if (state.conflicts) lines.push(t('feeder.sync_conflicts', { n: state.conflicts }));
    if (state.lastArrival) {
      lines.push(t('feeder.sync_last', { when: new Date(state.lastArrival).toLocaleString() }));
    }
  }
  $('ortix-sync').textContent = lines.join('\n');
  $('ortix-share').classList.toggle('hidden', !state.available);
}

function showFolder(privateFeeds = 0) {
  const lines = [folderName ? t('feeder.folder_ok', { folder: folderName }) : t('feeder.folder_none')];
  if (privateFeeds) lines.push(t('feeder.folder_private', { n: privateFeeds }));
  $('ortix-folder').textContent = lines.join(' ');
}

const asText = (blob) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1]);
  reader.onerror = () => reject(reader.error);
  reader.readAsDataURL(blob);
});

let publishing = Promise.resolve();
function publishLauncher() {
  if (!ortix) return;
  publishing = publishing.then(async () => {
    // The app answers with the pictures it does not have yet; an older app answers with none.
    const { missing = [] } = await ask('publish', launcherList(data, launcher));
    for (const id of missing) {
      const blob = await picture(userKey(), id, 0);
      if (blob) await ask('image', { article: id, data: await asText(await shrink(blob, 480, 0.7)) });
    }
  }).catch(() => {});
}

function renderLauncherGroups() {
  if (!ortix) return;
  const paths = [...(data.subs.some(s => !s.folder.length) ? [[]] : []), ...data.folders];
  $('ortix-launcher').checked = launcher.enabled;
  $('ortix-groups').classList.toggle('hidden', !launcher.enabled);
  $('ortix-groups').replaceChildren(...paths.map(path => {
    const box = el('input', { type: 'checkbox', checked: launcher.groups.includes(groupKey(path)) });
    box.addEventListener('change', () => {
      const groups = launcher.groups.filter(g => g !== groupKey(path));
      setLauncher({ ...launcher, groups: box.checked ? [...groups, groupKey(path)] : groups });
    });
    const name = path.length ? path.join(' / ') : t('feeder.no_group');
    return el('li', {}, el('label', { className: 'import-label' }, box, el('span', { textContent: ` ${name}` })));
  }));
}

async function setLauncher(choice) {
  launcher = choice;
  await store.set('launcher', choice);
  renderLauncherGroups();
  publishLauncher();
}

async function startOrtix() {
  if (!ortix || userKey() === '') return;
  launcher = (await store.get('launcher')) || launcher;
  $('ortix-launcher').addEventListener('change', (e) => setLauncher({ ...launcher, enabled: e.target.checked }));
  $('ortix-choose').addEventListener('click', async () => {
    try {
      // No time limit: the person is in a system screen.
      folderName = (await ask('choose', {}, 0)).folder || '';
      imported.clear();
      showFolder();
      await sync();
      await showSyncthing();
    } catch {
      $('ortix-folder').textContent = t('feeder.folder_error');
    }
  });
  $('ortix-share').addEventListener('click', () => ask('ortix').catch(() => {}));
  $('feeder-ortix-open').addEventListener('click', showSyncthing);
  try {
    const status = await ask('status');
    folderName = status.folder || '';
    nativeScreen = !!status.native;
  } catch { return; }
  showFolder();
  $('feeder-ortix-open').classList.remove('hidden');
}

function sync() {
  return serial(async () => {
    await takeNative();
    try {
      data = await syncFeeder({ store, api: apiFetch });
      setStatus('');
      await shareFolder();
    } catch {
      setStatus(t('feeder.offline'));
      await markFolder();
    }
    render();
    publishLauncher();
    keepNative();
  });
}

const seenStamp = (id, field) => data.items.find(i => i.id === id)?.[`${field}At`] || 0;

async function change(id, field, value) {
  await serial(async () => {
    const pending = queueChange((await store.get('pending')) || {}, id, field, value, Date.now(), seenStamp(id, field));
    await store.set('pending', pending);
    data = applyPending(data, pending);
    render();
    publishLauncher();
  });
  sync();
}

async function refresh() {
  $('feeder-refresh').disabled = true;
  setStatus(t('feeder.refreshing'));
  try {
    let since;
    let remaining = 1;
    while (remaining > 0) {
      const res = await apiFetch('/feeder/refresh', { method: 'POST', body: JSON.stringify({ since }) });
      since = res.since;
      remaining = res.done > 0 ? res.remaining : 0;
    }
  } catch { /* sync() below says whether the server is reachable */ }
  await sync();
  $('feeder-refresh').disabled = false;
}

// ── Rendering ────────────────────────────────────────────────────────────────
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

const within = (folder, path) => path.every((name, i) => folder[i] === name);

function selectedUrls() {
  if (source.startsWith('sub:')) {
    return new Set(data.subs.filter(s => `sub:${s.id}` === source).map(s => s.url));
  }
  if (source.startsWith('folder:')) {
    const path = JSON.parse(source.slice(7));
    return new Set(data.subs.filter(s => within(s.folder, path)).map(s => s.url));
  }
  return null;
}

function renderSources() {
  const select = $('feeder-source');
  const options = [el('option', { value: 'all', textContent: t('feeder.all_feeds') })];
  const pad = (depth) => '\u00a0\u00a0'.repeat(depth);
  const feedOption = (s, depth) => el('option', {
    value: `sub:${s.id}`, textContent: `${pad(depth)}${s.error ? '⚠ ' : ''}${s.title}`,
  });
  // Groups in file order, each followed by its own feeds and then its sub-groups.
  const addFolder = (parent) => {
    const depth = parent.length;
    data.subs.filter(s => s.folder.length === depth && within(s.folder, parent))
      .forEach(s => options.push(feedOption(s, depth)));
    data.folders.filter(f => f.length === depth + 1 && within(f, parent)).forEach(f => {
      options.push(el('option', { value: `folder:${JSON.stringify(f)}`, textContent: `${pad(depth)}▸ ${f[depth]}` }));
      addFolder(f);
    });
  };
  addFolder([]);
  select.replaceChildren(...options);
  if (!options.some(o => o.value === source)) source = 'all';
  select.value = source;
  $('feeder-remove').classList.toggle('hidden', !source.startsWith('sub:'));
  // The top groups, one touch away.
  const chips = [['all', t('feeder.all')], ...data.folders.filter(f => f.length === 1).map(f => [`folder:${JSON.stringify(f)}`, f[0]])];
  $('feeder-groups').replaceChildren(...(chips.length > 1 ? chips : []).map(([value, label]) => {
    const chip = el('button', { type: 'button', textContent: label });
    chip.setAttribute('aria-pressed', String(source === value));
    chip.addEventListener('click', () => { source = value; shown = PAGE; render(); });
    return chip;
  }));
}

function visibleItems() {
  const urls = selectedUrls();
  return data.items.filter(i =>
    (!urls || urls.has(i.url)) &&
    (filter === 'all' || (filter === 'saved' ? i.saved : !i.read || i.id === openId)));
}

// ── Pictures ─────────────────────────────────────────────────────────────────
const shownUrls = new Map();

/** Fill an <img> when it can; it goes away if there is nothing to show. */
async function showPicture(img, id, n) {
  const key = `${id}:${n}`;
  if (!shownUrls.has(key)) {
    const blob = await picture(userKey(), id, n);
    if (!blob) { img.remove(); return; }
    if (!shownUrls.has(key)) shownUrls.set(key, URL.createObjectURL(blob));
  }
  img.src = shownUrls.get(key);
}

// Only the cards near the screen ask for their picture.
const nearby = window.IntersectionObserver && new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    nearby.unobserve(entry.target);
    showPicture(entry.target, Number(entry.target.dataset.item), 0);
  }
}, { rootMargin: '300px' });

function cardPicture(id) {
  const img = el('img', { alt: '' });
  img.dataset.item = id;
  if (shownUrls.has(`${id}:0`)) img.src = shownUrls.get(`${id}:0`);
  else if (nearby) nearby.observe(img);
  else showPicture(img, id, 0);
  return img;
}

const day = (stamp) => (stamp ? new Date(stamp).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : '');

function renderList() {
  const items = visibleItems();
  const names = new Map(data.subs.map(s => [s.url, s.title]));
  nearby?.disconnect();
  $('feeder-list').replaceChildren(...items.slice(0, shown).map(item => {
    const text = el('span', { className: 'f-text' },
      el('span', { className: 'f-name', textContent: `${item.saved ? '★ ' : ''}${item.title || item.link}` }),
      el('span', { className: 'f-preview', textContent: (item.content || '').slice(0, 200) }),
      el('span', { className: 'f-meta', textContent: [day(item.publishedAt), names.get(item.url)].filter(Boolean).join(' · ') }));
    const row = el('button', { type: 'button', className: `feeder-card${item.read ? ' read' : ''}` },
      ...(item.images?.length ? [cardPicture(item.id)] : []), text);
    row.addEventListener('click', () => openArticle(item.id));
    return el('li', {}, row);
  }));
  $('feeder-empty').classList.toggle('hidden', items.length > 0);
  $('feeder-empty').textContent = t(data.subs.length ? 'feeder.no_articles' : 'feeder.no_feeds');
  $('feeder-more').classList.toggle('hidden', items.length <= shown);
  $('feeder-mark-all').classList.toggle('hidden', !items.some(i => !i.read));
}

let drawn = '';
/** Paragraphs as plain text, each picture after the paragraph it followed in the feed. */
function renderBody(item) {
  const key = JSON.stringify([item.id, item.content, item.images, picturesOn()]);
  if (key === drawn) return;
  drawn = key;
  const paragraphs = (item.content || '').split(/\n+/).filter(Boolean);
  const places = item.images || [];
  const at = (i) => places.map((place, n) => [place, n])
    .filter(([place]) => (i < 0 ? place <= 0 : place === i || (i === paragraphs.length && place > i)))
    .map(([, n]) => {
      const img = el('img', { alt: '' });
      showPicture(img, item.id, n);
      return img;
    });
  $('article-body').replaceChildren(...at(-1),
    ...paragraphs.flatMap((text, i) => [el('p', { textContent: text }), ...at(i + 1)]));
}

function toggle(button, on, label) {
  button.setAttribute('aria-pressed', String(on));
  button.title = label;
  button.setAttribute('aria-label', label);
}

function renderArticle() {
  const item = data.items.find(i => i.id === openId);
  $('feeder-article').classList.toggle('hidden', !item);
  $('feeder-browse').classList.toggle('hidden', !!item);
  $('feeder-bar').classList.toggle('hidden', !!item);
  if (!item) { openId = null; return; }
  $('article-title').textContent = item.title || item.link;
  $('article-site').textContent = data.subs.find(s => s.url === item.url)?.title || '';
  $('article-meta').textContent = [
    item.author, item.publishedAt ? new Date(item.publishedAt).toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' }) : '',
  ].filter(Boolean).join(' · ');
  renderBody(item);
  $('article-link').classList.toggle('hidden', !/^https?:\/\//i.test(item.link));
  $('article-link').href = /^https?:\/\//i.test(item.link) ? item.link : '#';
  toggle($('article-read'), item.read, t(item.read ? 'feeder.mark_unread' : 'feeder.mark_read'));
  toggle($('article-saved'), item.saved, t(item.saved ? 'feeder.unsave' : 'feeder.save'));
}

function render() {
  renderSources();
  document.querySelectorAll('[data-filter]').forEach(b =>
    b.setAttribute('aria-pressed', String(b.dataset.filter === filter)));
  renderList();
  renderArticle();
  renderLauncherGroups();
}

function openArticle(id) {
  openId = id;
  const item = data.items.find(i => i.id === id);
  render();
  window.scrollTo(0, 0);
  if (item && !item.read) change(id, 'read', true);
}

// ── OPML import with preview ─────────────────────────────────────────────────
let opmlText = '';

function showImport(on) {
  $('feeder-import').classList.toggle('hidden', !on);
  openId = null;
  renderArticle();
  $('feeder-browse').classList.toggle('hidden', on);
  window.scrollTo(0, 0);
  if (!on) { opmlText = ''; $('import-tree').replaceChildren(); $('import-file').value = ''; }
}

async function previewFile(file) {
  if (!file) return;
  try {
    opmlText = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(file);
    });
    const preview = await apiFetch('/feeder/opml/preview', { method: 'POST', body: JSON.stringify({ opml: opmlText }) });
    renderTree(preview);
  } catch (err) {
    $('import-tree').replaceChildren(el('p', { textContent: err.message }));
  }
}

function checkbox(kind, id, label, note) {
  const input = el('input', { type: 'checkbox', checked: true });
  input.dataset[kind] = id;
  return el('label', { className: 'import-label' }, input, el('span', { textContent: ` ${label}` }),
    el('small', { textContent: note ? ` ${note}` : '' }));
}

function renderTree({ folders, feeds, skipped }) {
  const feedRow = (f) => el('li', {}, checkbox('feed', f.id, f.title, f.subscribed ? t('feeder.already') : ''));
  const level = (parent) => {
    const depth = parent.length;
    const list = el('ul', { className: 'import-list' });
    feeds.filter(f => f.folder.length === depth && within(f.folder, parent)).forEach(f => list.append(feedRow(f)));
    folders.filter(f => f.path.length === depth + 1 && within(f.path, parent)).forEach(f => {
      const box = checkbox('folder', f.id, f.path[depth]);
      box.classList.add('import-group');
      const item = el('li', {}, box, level(f.path));
      // A group ticks or unticks everything inside it.
      box.querySelector('input').addEventListener('change', (e) =>
        item.querySelectorAll('input').forEach(i => { i.checked = e.target.checked; }));
      list.append(item);
    });
    return list;
  };
  const summary = t('feeder.found', { feeds: feeds.length, groups: folders.length, skipped });
  $('import-tree').replaceChildren(el('p', { textContent: summary }), level([]));
}

async function runImport() {
  if (!opmlText) return;
  const picked = (kind) => Array.from($('import-tree').querySelectorAll(`input[data-${kind}]:checked`))
    .map(i => Number(i.dataset[kind]));
  $('import-confirm').disabled = true;
  try {
    const res = await apiFetch('/feeder/opml/import', {
      method: 'POST', body: JSON.stringify({ opml: opmlText, feeds: picked('feed'), folders: picked('folder') }),
    });
    showImport(false);
    await refresh();
    setStatus(t('feeder.imported', { added: res.added, selected: res.selected }));
  } catch (err) {
    setStatus(err.message);
  }
  $('import-confirm').disabled = false;
}

// ── Wiring ───────────────────────────────────────────────────────────────────
async function start() {
  await initI18n();
  syncStatusBarAppearance(getComputedStyle(document.documentElement).getPropertyValue('--color-bg'));
  const query = new URLSearchParams(window.location.search);
  if (query.get('folder')) {
    try {
      const path = JSON.parse(query.get('folder'));
      if (Array.isArray(path)) source = `folder:${JSON.stringify(path)}`;
    } catch { /* a bad link shows everything */ }
  }

  $('feeder-refresh').addEventListener('click', refresh);
  $('feeder-source').addEventListener('change', (e) => { source = e.target.value; shown = PAGE; render(); });
  document.querySelectorAll('[data-filter]').forEach(b => b.addEventListener('click', () => {
    // Touching the chosen one again shows everything.
    filter = filter === b.dataset.filter ? 'all' : b.dataset.filter; shown = PAGE; render();
  }));
  $('feeder-menu').addEventListener('click', (e) => {
    if (e.target.closest('button')) $('feeder-menu').open = false;
  });
  document.addEventListener('click', (e) => { if (!$('feeder-menu').contains(e.target)) $('feeder-menu').open = false; });
  $('feeder-add-open').addEventListener('click', () => { $('feeder-add').classList.toggle('hidden'); $('add-url').focus(); });
  $('feeder-ortix-open').addEventListener('click', () => { $('feeder-ortix').classList.toggle('hidden'); window.scrollTo(0, 0); });
  $('feeder-pictures').checked = picturesOn();
  $('feeder-pictures').addEventListener('change', (e) => { setPictures(e.target.checked); render(); });
  $('feeder-more').addEventListener('click', () => { shown += PAGE; renderList(); });
  $('feeder-mark-all').addEventListener('click', async () => {
    const ids = visibleItems().filter(i => !i.read).map(i => i.id);
    await serial(async () => {
      let pending = (await store.get('pending')) || {};
      ids.forEach(id => { pending = queueChange(pending, id, 'read', true, Date.now(), seenStamp(id, 'read')); });
      await store.set('pending', pending);
      data = applyPending(data, pending);
      render();
    });
    sync();
  });
  $('feeder-remove').addEventListener('click', async () => {
    const sub = data.subs.find(s => `sub:${s.id}` === source);
    if (!sub || !window.confirm(t('feeder.confirm_remove', { title: sub.title }))) return;
    try {
      await apiFetch(`/feeder/subscriptions/${sub.id}`, { method: 'DELETE' });
      source = 'all';
      await sync();
    } catch (err) { setStatus(err.message); }
  });
  $('article-back').addEventListener('click', () => { openId = null; render(); });
  for (const field of ['read', 'saved']) {
    $(`article-${field}`).addEventListener('click', () => {
      const item = data.items.find(i => i.id === openId);
      if (item) change(item.id, field, !item[field]);
    });
  }
  $('feeder-add').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/feeder/subscriptions', {
        method: 'POST', body: JSON.stringify({ url: $('add-url').value, group: $('add-group').value }),
      });
      e.target.reset();
      e.target.classList.add('hidden');
      await refresh();
    } catch (err) { setStatus(err.message); }
  });
  $('feeder-import-open').addEventListener('click', () => showImport(true));
  $('import-cancel').addEventListener('click', () => showImport(false));
  $('import-file').addEventListener('change', (e) => previewFile(e.target.files[0]));
  $('import-confirm').addEventListener('click', runImport);
  window.addEventListener('online', sync);
  window.addEventListener('ortix-feeder', sync);

  await startOrtix();
  // Downloaded articles first, so the page is usable with no network.
  await serial(async () => {
    const saved = await store.get('snapshot');
    if (saved) data = applyPending(saved, (await store.get('pending')) || {});
    await takeNative();
    render();
    keepNative();
  });
  await sync();
  const wanted = Number(query.get('item'));
  if (wanted && data.items.some(i => i.id === wanted)) openArticle(wanted);
  refresh();
}

start();
