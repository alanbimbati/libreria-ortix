// Two made-up installations (two servers, two accounts) that only share a folder, as Ortix
// shares it. Feeds come from a made-up site on this computer; nothing real is read.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { secretUrl } = require('./utils/feederShare');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'libreria-share-'));
const folder = path.join(root, 'cartella');
let site, siteUrl, A, B, web;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

const rss = (name) => `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed ${name}</title>${[1, 2, 3].map(i =>
  `<item><title>${name} ${i}</title><guid>${name}-${i}</guid><link>/articolo/${name}/${i}</link>
  <pubDate>Mon, 0${i} Dec 2026 10:00:00 GMT</pubDate><description>Corpo ${name} ${i}</description></item>`).join('')}
</channel></rss>`;

async function installation(label, username) {
  const dataDir = fs.mkdtempSync(path.join(root, `${label}-`));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    cwd: dataDir,
    env: { PATH: process.env.PATH, PORT: port, HOST: '127.0.0.1', DATA_DIR: dataDir,
      FEEDER_ALLOW_PRIVATE: '1', JWT_SECRET: crypto.randomBytes(48).toString('hex') },
  });
  let log = '';
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  for (let i = 0; !log.includes('running on'); i++) {
    if (i > 100 || child.exitCode !== null) throw new Error(`server did not start:\n${log}`);
    await new Promise(r => setTimeout(r, 100));
  }
  let token;
  const api = async (url, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base}/api${url}`, {
      method, body,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    });
    const answer = res.status === 204 ? null : await res.json();
    if (!res.ok) throw Object.assign(new Error(`${url} ${res.status}`), { status: res.status });
    return answer;
  };
  const post = (url, body) => api(url, { method: 'POST', body: JSON.stringify(body) });
  const password = `password-finta-${label}`;
  token = (await post('/auth/register', { username, password })).token;

  const memory = new Map();
  const store = {
    get: async (k) => structuredClone(memory.get(k)),
    set: async (k, v) => { memory.set(k, structuredClone(v)); },
  };
  const own = path.join(folder, `ortix-feeder-${label}.json`);
  const dev = {
    api, post, store, own, secrets: [token, password, username],
    sync: () => web.syncFeeder({ store, api }),
    change: async (id, field, value) => {
      const seen = (await store.get('snapshot'))?.items.find(i => i.id === id)?.[`${field}At`];
      await store.set('pending', web.queueChange((await store.get('pending')) || {}, id, field, value, Date.now(), seen || 0));
    },
    // What the page does with the folder, with the file rules of the app.
    exchange: async () => {
      await dev.sync();
      const files = fs.readdirSync(folder).filter(n => /^ortix-feeder-.*\.json$/.test(n))
        .map(name => ({ name, text: fs.readFileSync(path.join(folder, name), 'utf8') }));
      const changed = await web.importFolder({ files, api });
      const out = await web.folderDocument(api);
      const written = !fs.existsSync(own) || fs.readFileSync(own, 'utf8') !== out.text;
      if (written) fs.writeFileSync(own, out.text);
      return { ...out, changed, written, snapshot: await dev.sync() };
    },
    item: async (title) => (await dev.sync()).items.find(i => i.title === title),
    stop: async () => {
      if (child.exitCode !== null) return;
      const gone = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await gone;
    },
  };
  return dev;
}

const pause = () => new Promise(r => setTimeout(r, 20));

before(async () => {
  web = {
    ...(await import('../public/js/feeder-state.js')),
    ...(await import('../public/js/feeder-shared.js')),
  };
  fs.mkdirSync(folder);
  site = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/rss+xml');
    res.end(rss(req.url.split('?')[0].split('/').pop().replace('.xml', '')));
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  siteUrl = `http://127.0.0.1:${site.address().port}`;
  A = await installation('a', 'utente_finto_a');
  B = await installation('b', 'utente_finto_b');

  const opml = `<opml version="1.1"><body>
    <outline text="Notizie"><outline title="Alfa" type="rss" xmlUrl="${siteUrl}/alfa.xml"/>
      <outline text="Locali"><outline title="Beta" type="rss" xmlUrl="${siteUrl}/beta.xml"/></outline></outline>
    <outline title="Gamma" type="rss" xmlUrl="${siteUrl}/gamma.xml"/>
  </body></opml>`;
  const preview = await A.post('/feeder/opml/preview', { opml });
  await A.post('/feeder/opml/import', { opml, feeds: preview.feeds.map(f => f.id), folders: preview.folders.map(f => f.id) });
  await A.post('/feeder/refresh', {});
});

after(async () => {
  site.close();
  await A?.stop();
  await B?.stop();
  fs.rmSync(root, { recursive: true, force: true });
});

test('private-looking addresses are recognised, public identifiers are not', () => {
  for (const url of ['https://u:p@example.invalid/f', 'https://example.invalid/f?token=x',
    'https://example.invalid/f?apikey=x', 'https://example.invalid/private/9f8e7d6c5b4a39281706f5e4d3c2b1a0/rss',
    'https://example.invalid/f?u=9f8e7d6c5b4a39281706f5e4d3c2b1a0',
    'https://example.invalid/3f2b8c1a-1111-4222-8333-944455556666.xml']) {
    assert.equal(secretUrl(url, true), true, url);
  }
  for (const url of ['https://www.youtube.com/feeds/videos.xml?channel_id=UCabc123def456ghi789jkl0mn',
    'https://example.invalid/2026/12/un-titolo-molto-lungo-con-numeri-12345.html', 'https://example.invalid/feed?page=2']) {
    assert.equal(secretUrl(url, true), false, url);
  }
});

test('a second installation gets subscriptions, groups, read and saved, with no network for the saved text', async () => {
  await A.change((await A.item('alfa 1')).id, 'read', true);
  await A.change((await A.item('beta 2')).id, 'saved', true);
  await A.exchange();
  const { snapshot } = await B.exchange();
  assert.deepEqual(snapshot.folders, [['Notizie'], ['Notizie', 'Locali']]);
  assert.deepEqual(snapshot.subs.map(s => [s.title, s.folder.join('/')]).sort(),
    [['Alfa', 'Notizie'], ['Beta', 'Notizie/Locali'], ['Gamma', '']]);
  // B has downloaded nothing from the feeds: the saved article came whole through the folder.
  const saved = snapshot.items.find(i => i.title === 'beta 2');
  assert.deepEqual([saved.saved, saved.content], [true, 'Corpo beta 2']);
  assert.equal(snapshot.items.find(i => i.title === 'alfa 1').read, true);

  // Downloading afterwards completes the articles and keeps the marks, with no duplicates.
  await B.post('/feeder/refresh', {});
  const after = (await B.sync()).items;
  assert.equal(after.length, 9);
  assert.equal(after.find(i => i.title === 'alfa 1').read, true);
  assert.equal(after.find(i => i.title === 'beta 2').saved, true);
});

test('repeating the exchange changes nothing and rewrites no file', async () => {
  await A.exchange();
  await B.exchange();
  for (const dev of [A, B, A, B]) {
    const got = await dev.exchange();
    assert.deepEqual([got.changed, got.written], [0, false]);
  }
});

test('changes made apart on both sides end the same everywhere, the later one winning', async () => {
  await A.change((await A.item('alfa 2')).id, 'read', true);
  await A.sync();
  await pause();
  await B.change((await B.item('alfa 2')).id, 'read', true);
  await B.sync();
  await B.change((await B.item('alfa 2')).id, 'read', false);
  await B.change((await B.item('gamma 1')).id, 'saved', true);
  await B.sync();
  await A.exchange();
  await B.exchange();
  await A.exchange();
  for (const dev of [A, B]) {
    assert.equal((await dev.item('alfa 2')).read, false);
    assert.equal((await dev.item('gamma 1')).saved, true);
  }
});

test('with the server out of reach a saved mark still reaches the folder, and both are kept', async () => {
  const mine = (await A.item('alfa 3')), theirs = (await B.item('gamma 2'));
  const last = fs.readFileSync(A.own, 'utf8');
  // A saves without the server; B saves another article meanwhile.
  await A.change(mine.id, 'saved', true);
  const snapshot = await A.store.get('snapshot');
  const text = web.markDocument(last, snapshot, await A.store.get('pending'));
  fs.writeFileSync(A.own, text);
  // One entry per line, and nothing to write the second time.
  assert.match(text, /\n\{"url":[^\n]*"guid":"alfa-3"[^\n]*"saved":true/);
  assert.equal(web.markDocument(text, snapshot, await A.store.get('pending')), null);

  await B.change(theirs.id, 'saved', true);
  const onB = (await B.exchange()).snapshot;
  for (const title of ['alfa 3', 'gamma 2']) assert.equal(onB.items.find(i => i.title === title).saved, true, title);
  await A.exchange();
  for (const title of ['alfa 3', 'gamma 2']) assert.equal((await A.item(title)).saved, true, title);
});

test('broken files, conflict copies and hostile values do no harm', async () => {
  const good = fs.readFileSync(A.own, 'utf8');
  const put = (name, text) => fs.writeFileSync(path.join(folder, name), text);
  put('ortix-feeder-a.sync-conflict-20261228-120000-ABCDEFG.json', good);
  put('ortix-feeder-half.json', good.slice(0, good.length / 2));
  put('ortix-feeder-other.json', '{"format":"other"}');
  put('ortix-feeder-null.json', 'null');
  put('ortix-feeder-huge.json', JSON.stringify({ format: 'ortix-feeder', version: 1, pad: 'x'.repeat(3 * 1024 * 1024) }));
  put('ortix-feeder-bad.json', JSON.stringify({ format: 'ortix-feeder', version: 1,
    folders: [null, { path: 'x' }, { path: [{}] }],
    subs: [{ url: 'file:///etc/passwd', folder: [] }, { url: `${siteUrl}/zeta.xml`, folder: 'x' }, 7],
    items: [{ url: 'javascript:alert(1)', guid: 'g', saved: true },
      { url: `${siteUrl}/alfa.xml`, guid: 'alfa-3', read: true, readAt: 1e30 }] }));
  const before = (await A.sync()).subs.length;
  const { snapshot } = await A.exchange();
  assert.equal(snapshot.subs.length, before);
  // A stamp far in the future is capped, and a change made after seeing it still wins.
  const item = snapshot.items.find(i => i.title === 'alfa 3');
  assert.ok(item.read && item.readAt <= Date.now() + 24 * 60 * 60 * 1000);
  await A.change(item.id, 'read', false);
  assert.equal((await A.item('alfa 3')).read, false);
  for (const name of fs.readdirSync(folder)) if (![A.own, B.own].includes(path.join(folder, name))) fs.rmSync(path.join(folder, name));
  await A.exchange();
  await B.exchange();
  assert.equal((await B.item('alfa 3')).read, false);
});

test('a removed feed stays removed, keeps saved articles, and can be added again', async () => {
  const oldFileOfB = fs.readFileSync(B.own, 'utf8');
  const sub = (await A.sync()).subs.find(s => s.title === 'Beta');
  await A.api(`/feeder/subscriptions/${sub.id}`, { method: 'DELETE' });
  await A.exchange();
  // B still lists it in its older file: that does not bring it back.
  assert.equal(fs.readFileSync(B.own, 'utf8'), oldFileOfB);
  assert.equal((await A.exchange()).snapshot.subs.some(s => s.title === 'Beta'), false);
  const onB = (await B.exchange()).snapshot;
  assert.equal(onB.subs.some(s => s.title === 'Beta'), false);
  assert.deepEqual(onB.items.filter(i => i.title.startsWith('beta')).map(i => i.title), ['beta 2']);

  await pause();
  await B.post('/feeder/subscriptions', { url: sub.url, group: 'Di nuovo' });
  await B.exchange();
  const onA = (await A.exchange()).snapshot;
  assert.deepEqual(onA.subs.filter(s => s.url === sub.url).map(s => s.folder), [['Di nuovo']]);
});

test('no key, password, session or private address reaches the folder', async () => {
  const hidden = ['segreto-finto-1', 'parola-finta-2', '9f8e7d6c5b4a39281706f5e4d3c2b1a0'];
  for (const url of [`${siteUrl}/uno.xml?token=${hidden[0]}`,
    `${siteUrl.replace('//', `//utente:${hidden[1]}@`)}/due.xml`, `${siteUrl}/${hidden[2]}/tre.xml`]) {
    await A.post('/feeder/subscriptions', { url });
  }
  await A.post('/feeder/refresh', {});
  const items = (await A.sync()).items;
  for (const i of items.filter(i => i.title.startsWith('tre'))) await A.change(i.id, 'saved', true);
  const got = await A.exchange();
  assert.equal(got.privateFeeds >= 2, true);
  // Nor can a device write one there by itself: those articles carry no key.
  const hidden3 = (await A.store.get('snapshot')).items.filter(i => i.title.startsWith('tre'));
  assert.ok(hidden3.length && hidden3.every(i => i.key === null));
  const shared = fs.readdirSync(folder).map(n => fs.readFileSync(path.join(folder, n), 'utf8')).join('');
  for (const secret of [...hidden, ...A.secrets, ...B.secrets, 'tre 1', 'Bearer']) {
    assert.equal(shared.includes(secret), false, secret);
  }
});

test('Ortix Launcher gets only what its panel shows, for the chosen groups', async () => {
  const snapshot = await A.sync();
  assert.deepEqual(web.launcherList(snapshot, { enabled: false, groups: ['["Notizie"]'] }), { enabled: false, groups: [], articles: [] });
  const list = web.launcherList(snapshot, { enabled: true, groups: [web.groupKey(['Notizie'])] });
  assert.ok(list.articles.length > 0);
  assert.deepEqual(list.groups, [['Notizie']]);
  for (const a of list.articles) {
    assert.deepEqual(Object.keys(a).sort(), ['group', 'id', 'image', 'preview', 'published', 'read', 'saved', 'site', 'title']);
    assert.ok(a.preview.length <= 200 && !a.preview.includes('\n') && a.site);
    assert.equal(a.group[0], 'Notizie');
  }
  // Unread and saved take the room first; the order stays by date.
  const read = { ...snapshot, items: snapshot.items.map((i, n) => ({ ...i, read: n > 0, saved: false })) };
  const two = web.launcherList(read, { enabled: true, groups: [web.groupKey(['Notizie'])] }, 2);
  assert.equal(two.articles.length, 2);
  const loose = web.launcherList(snapshot, { enabled: true, groups: [web.groupKey([])] });
  assert.ok(loose.articles.length && loose.articles.every(a => a.group.length === 0));
});
