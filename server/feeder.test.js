// Feeder tests: a real server, a made-up feed site on this computer, two made-up devices of one
// account. No real feed or account is ever read.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { parseOpml, parseFeed, htmlToText } = require('./utils/feederXml');
const { fetchFeed, fetchImage, isPublicAddress } = require('./utils/feederFetch');
const { acceptedType } = require('./utils/feederImages');

// A 4x4 PNG header: enough for the type and size checks, which is all the server does.
const PNG = Buffer.alloc(40);
PNG.write('\x89PNG\r\n\x1a\n', 0, 'latin1');
PNG.writeUInt32BE(400, 16);
PNG.writeUInt32BE(300, 20);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
const photos = () => `<?xml version="1.0"?><rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/"><channel><title>Foto</title>
<item><guid>f1</guid><title>Con foto</title><media:content url="${siteUrl}/foto/a.png" medium="image"/>
<description><![CDATA[<p>uno</p><img src="/foto/b.svg"><p>due</p>]]></description></item></channel></rss>`;

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libreria-feeder-'));
let child, base, site, siteUrl, token, otherToken, log = '';
let syncFeeder, queueChange;
let entries = 3;

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});

const rss = (name, count) => `<?xml version="1.0"?><rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/"><channel>
<title>Feed ${name}</title>${Array.from({ length: count }, (_, i) => `<item><title>${name} ${i + 1} &amp; co</title>
<guid>${name}-${i + 1}</guid><link>/articolo/${i + 1}</link><pubDate>Mon, 0${i + 1} Dec 2026 10:00:00 GMT</pubDate>
<content:encoded><![CDATA[<p>Testo <b>finto</b> ${i + 1}</p><script>alert(1)</script><img src="http://tracker.invalid/p.gif" onerror="x()">]]></content:encoded></item>`).join('')}
</channel></rss>`;

const opml = () => `<?xml version="1.0" encoding="UTF-8"?>
<opml version="1.1" xmlns:feeder="https://nononsenseapps.com/feeder"><head><title>Finto</title></head><body>
  <outline title="Sciolto" text="Sciolto" type="rss" xmlUrl="${siteUrl}/sciolto.xml"/>
  <outline title="Notizie" text="Notizie">
    <outline title="Alfa" type="rss" xmlUrl="${siteUrl}/alfa.xml" feeder:notify="true"/>
    <outline title="Beta" type="rss" xmlUrl="${siteUrl}/beta.xml"/>
    <outline title="Locali"><outline title="Gamma" type="rss" xmlUrl="${siteUrl}/gamma.xml"/></outline>
  </outline>
  <outline title="Vuoto"/>
  <outline title="Cattivo" type="rss" xmlUrl="file:///etc/passwd"/>
  <feeder:setting key="pref" value="1"/>
</body></opml>`;

async function call(url, { method = 'GET', body, auth = token } = {}) {
  const res = await fetch(base + url, {
    method, body,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${auth}` } : {}) },
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}
const post = (url, body, auth) => call(url, { method: 'POST', body: JSON.stringify(body), auth });

/** A device: its own offline storage and a network that can be switched off. */
function device() {
  const memory = new Map();
  const dev = {
    online: true,
    store: {
      get: async (k) => structuredClone(memory.get(k)),
      set: async (k, v) => { memory.set(k, structuredClone(v)); },
    },
    api: async (url, options = {}) => {
      if (!dev.online) throw new TypeError('network down');
      const res = await call(`/api${url}`, options);
      assert.ok(res.status < 300, `${url} ${res.status}`);
      return res.body;
    },
    sync: () => syncFeeder({ store: dev.store, api: dev.api }),
    change: async (id, field, value, at) => {
      const seen = (await dev.store.get('snapshot'))?.items.find(i => i.id === id)?.[`${field}At`];
      await dev.store.set('pending', queueChange((await dev.store.get('pending')) || {}, id, field, value, at, seen || 0));
    },
  };
  return dev;
}

before(async () => {
  ({ syncFeeder, queueChange } = await import('../public/js/feeder-state.js'));
  site = http.createServer((req, res) => {
    const name = req.url.split('?')[0].slice(1).replace('.xml', '');
    if (name === 'rotto') { res.statusCode = 500; return res.end(); }
    if (name === 'giro') { res.writeHead(302, { Location: '/giro' }); return res.end(); }
    if (name === 'foto/a.png') return res.end(PNG);
    if (name === 'foto/b.svg') { res.setHeader('Content-Type', 'image/png'); return res.end(SVG); }
    res.setHeader('Content-Type', 'application/rss+xml');
    if (name === 'foto') return res.end(photos());
    res.end(rss(name, name === 'alfa' ? entries : 2));
  });
  await new Promise(r => site.listen(0, '127.0.0.1', r));
  siteUrl = `http://127.0.0.1:${site.address().port}`;
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    cwd: dataDir,
    env: { PATH: process.env.PATH, PORT: port, HOST: '127.0.0.1', DATA_DIR: dataDir,
      FEEDER_ALLOW_PRIVATE: '1', JWT_SECRET: crypto.randomBytes(48).toString('hex') },
  });
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  for (let i = 0; !log.includes('running on'); i++) {
    if (i > 100 || child.exitCode !== null) throw new Error(`server did not start:\n${log}`);
    await new Promise(r => setTimeout(r, 100));
  }
  const register = async (username) =>
    (await post('/api/auth/register', { username, password: 'password-finta-1' }, null)).body.token;
  token = await register('utente_finto');
  otherToken = await register('altra_finta');
  assert.ok(token);
});

after(async () => {
  site.close();
  if (child && child.exitCode === null) {
    const gone = new Promise(r => child.once('exit', r));
    child.kill('SIGTERM');
    await gone;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('OPML keeps groups and order, and refuses entities and junk', () => {
  siteUrl ||= 'http://example.invalid';
  const parsed = parseOpml(opml());
  assert.deepEqual(parsed.folders.map(f => f.path), [['Notizie'], ['Notizie', 'Locali'], ['Vuoto']]);
  assert.deepEqual(parsed.feeds.map(f => [f.title, f.folder.join('/')]),
    [['Sciolto', ''], ['Alfa', 'Notizie'], ['Beta', 'Notizie'], ['Gamma', 'Notizie/Locali']]);
  assert.equal(parsed.skipped, 1);
  const bomb = '<?xml version="1.0"?><!DOCTYPE opml [<!ENTITY a "aaaa">]><opml><body>&a;</body></opml>';
  for (const bad of [bomb, '<html></html>', '<opml><body>', '', 'x'.repeat(2 * 1024 * 1024)]) {
    assert.throws(() => parseOpml(bad), { status: 400 });
  }
});

test('article bodies become plain text; Atom and escaped HTML are read too', () => {
  assert.equal(htmlToText('<p>Citt&agrave;</p><script>x()</script><img src=x onerror=y()><b>fine</b>'), 'Città\nfine');
  const atom = parseFeed(`<feed xmlns="http://www.w3.org/2005/Atom"><title>A</title><entry><id>1</id>
    <title type="html">Uno &amp;amp; due</title><link rel="alternate" href="/p/1"/>
    <content type="html">&lt;p&gt;corpo&lt;/p&gt;</content></entry>
    <entry><id>2</id><title>x</title><link href="javascript:alert(1)"/>
    <content type="xhtml"><div><p>dentro</p></div></content></entry></feed>`, 'https://example.invalid/f');
  assert.deepEqual(atom.items.map(i => [i.title, i.link, i.content]),
    [['Uno & due', 'https://example.invalid/p/1', 'corpo'], ['x', '', 'dentro']]);
  assert.throws(() => parseFeed('<!DOCTYPE r [<!ENTITY a "b">]><rss/>', 'https://example.invalid'));
});

test('feeds cannot point at this computer or the home network unless the server allows it', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '192.168.0.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '::1', 'fe80::1', 'fd00::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', '2002:7f00:1::']) {
    assert.equal(isPublicAddress(ip), false, ip);
  }
  assert.equal(isPublicAddress('93.184.215.14'), true);
  assert.equal(process.env.FEEDER_ALLOW_PRIVATE, undefined);
  for (const url of [`${siteUrl}/alfa.xml`, 'http://localhost:1/x', 'http://[::1]:1/x', 'file:///etc/passwd']) {
    await assert.rejects(fetchFeed(url), /address not allowed/, url);
  }
});

test('the Feeder needs a login', async () => {
  assert.equal((await call('/api/feeder/snapshot', { auth: null })).status, 401);
  assert.equal((await post('/api/feeder/opml/preview', { opml: opml() }, 'finto')).status, 401);
});

test('a file that is not OPML is answered with a message the page can show', async () => {
  const res = await post('/api/feeder/opml/preview', { opml: '<html></html>' });
  assert.deepEqual([res.status, res.body.error], [400, 'feeder.error_opml']);
});

test('preview shows everything and writes nothing; import takes only what was chosen, once', async () => {
  const preview = (await post('/api/feeder/opml/preview', { opml: opml() })).body;
  assert.equal(preview.feeds.length, 4);
  assert.ok(preview.feeds.every(f => !f.subscribed));
  assert.equal((await call('/api/feeder/snapshot')).body.subs.length, 0);

  // One loose feed and the nested one; the groups above come along.
  const id = (title) => preview.feeds.find(f => f.title === title).id;
  const chosen = { opml: opml(), feeds: [id('Sciolto'), id('Gamma')], folders: [] };
  assert.equal((await post('/api/feeder/opml/import', chosen)).body.added, 2);
  assert.equal((await post('/api/feeder/opml/import', chosen)).body.added, 0);
  let snap = (await call('/api/feeder/snapshot')).body;
  assert.deepEqual(snap.folders, [['Notizie'], ['Notizie', 'Locali']]);

  // The rest later: same order and structure as the file.
  const all = { opml: opml(), feeds: preview.feeds.map(f => f.id), folders: preview.folders.map(f => f.id) };
  assert.equal((await post('/api/feeder/opml/import', all)).body.added, 2);
  assert.equal((await post('/api/feeder/opml/import', all)).body.added, 0);
  snap = (await call('/api/feeder/snapshot')).body;
  assert.deepEqual(snap.folders, [['Notizie'], ['Notizie', 'Locali'], ['Vuoto']]);
  assert.deepEqual(snap.subs.map(s => s.title), ['Sciolto', 'Alfa', 'Beta', 'Gamma']);
  assert.ok((await post('/api/feeder/opml/preview', { opml: opml() })).body.feeds.every(f => f.subscribed));
});

test('two devices share read and saved, and articles are readable with no network', async () => {
  assert.deepEqual((await post('/api/feeder/refresh', {})).body.remaining, 0);
  const a = device();
  const b = device();
  let onA = await a.sync();
  await b.sync();
  assert.equal(onA.items.length, 9);
  const [first, second] = onA.items.filter(i => i.title.startsWith('alfa'));
  assert.equal(first.content, 'Testo finto 3');
  assert.equal(first.link, `${siteUrl}/articolo/3`);

  // B goes offline: what it downloaded is still there, and its changes wait.
  b.online = false;
  await assert.rejects(b.sync(), /network down/);
  assert.equal((await b.store.get('snapshot')).items.length, 9);
  await b.change(first.id, 'read', true, Date.now() - 60000);
  await b.change(second.id, 'saved', true, Date.now() - 60000);

  // A changes the same article later: the newer change wins when B comes back.
  await a.change(first.id, 'read', true);
  await a.sync();
  await a.change(first.id, 'read', false);
  await a.sync();
  b.online = true;
  const onB = await b.sync();
  assert.deepEqual(await b.store.get('pending'), {});
  onA = await a.sync();
  for (const view of [onA, onB]) {
    assert.equal(view.items.find(i => i.id === first.id).read, false);
    assert.equal(view.items.find(i => i.id === second.id).saved, true);
  }
});

test('refreshing again duplicates nothing and keeps read and saved', async () => {
  const d = device();
  const beforeItems = (await d.sync()).items;
  entries = 4;
  // Skip the one-minute rest between downloads of the same feed.
  await post('/api/feeder/refresh', { since: Date.now() + 1000 });
  const after = (await d.sync()).items;
  assert.equal(after.length, beforeItems.length + 1);
  assert.equal(after.filter(i => i.saved).length, 1);
});

test('another account sees nothing and cannot touch these articles', async () => {
  const item = (await call('/api/feeder/snapshot')).body.items.find(i => !i.read);
  const snap = (await call('/api/feeder/snapshot', { auth: otherToken })).body;
  assert.deepEqual([snap.subs.length, snap.items.length], [0, 0]);
  await post('/api/feeder/state', { changes: [{ id: item.id, field: 'read', value: true }] }, otherToken);
  assert.equal((await call('/api/feeder/snapshot')).body.items.find(i => i.id === item.id).read, false);
});

test('a failing or looping feed is marked, and its address stays out of the log', async () => {
  for (const name of ['rotto', 'giro']) {
    await post('/api/feeder/subscriptions', { url: `${siteUrl}/${name}?chiave=segreta-finta`, group: 'Prove' });
  }
  assert.equal((await post('/api/feeder/subscriptions', { url: 'javascript:alert(1)' })).status, 400);
  await post('/api/feeder/refresh', {});
  const subs = (await call('/api/feeder/snapshot')).body.subs;
  assert.deepEqual(subs.filter(s => s.error).map(s => s.error), ['fetch', 'fetch']);
  assert.ok(!log.includes('segreta-finta'));
});

test('removing a feed keeps its saved articles', async () => {
  const snap = (await call('/api/feeder/snapshot')).body;
  const alfa = snap.subs.find(s => s.title === 'Alfa');
  assert.equal((await call(`/api/feeder/subscriptions/${alfa.id}`, { method: 'DELETE', auth: otherToken })).status, 404);
  assert.equal((await call(`/api/feeder/subscriptions/${alfa.id}`, { method: 'DELETE' })).status, 204);
  const left = (await call('/api/feeder/snapshot')).body.items.filter(i => i.url === alfa.url);
  assert.deepEqual(left.map(i => i.saved), [true]);
});

test('pictures are found wherever a feed puts them, without trackers or other schemes', () => {
  const item = (inner) => parseFeed(`<rss version="2.0"><channel><title>f</title><item><guid>1</guid><title>t</title>
    <link>http://es.invalid/n/1</link>${inner}</item></channel></rss>`, 'http://es.invalid/feed').items[0];
  const lead = [{ url: 'http://es.invalid/a.jpg', at: -1 }];
  for (const inner of [
    '<media:content url="/a.jpg" medium="image"/>',
    '<media:group><media:content url="/a.jpg" type="image/jpeg"/></media:group>',
    '<media:thumbnail url="/a.jpg"/>',
    '<enclosure url="/a.jpg" type="image/jpeg" length="1"/>',
    '<itunes:image href="/a.jpg"/>',
  ]) assert.deepEqual(item(inner).images, lead, inner);
  assert.deepEqual(item('<enclosure url="/a.mp3" type="audio/mpeg" length="1"/>').images, []);
  const got = item(`<description><![CDATA[<p>uno</p><img data-src="/no.jpg" src="/b.jpg?x=1&amp;y=2"><p>due</p>
    <img src="/p.gif" width="1" height="1"><img src="data:image/png;base64,AA"><img src="javascript:x()">
    <script><img src="/s.jpg"></script><!-- <img src="/c.jpg"> --><img src='c.jpg'>]]></description>`);
  assert.deepEqual(got.images, [{ url: 'http://es.invalid/b.jpg?x=1&y=2', at: 1 }, { url: 'http://es.invalid/n/c.jpg', at: 2 }]);
  assert.equal(got.content, 'uno\n\ndue');
  assert.equal(item('<description><![CDATA[' + '<img src="/a.jpg">'.repeat(3) + ']]></description>').images.length, 1);
  assert.equal(acceptedType(PNG), 'image/png');
  assert.equal(acceptedType(Buffer.from(SVG)), null);
  const huge = Buffer.from(PNG);
  huge.writeUInt32BE(100000, 16);
  huge.writeUInt32BE(100000, 20);
  assert.equal(acceptedType(huge), null);
});

test('a picture cannot be taken from this computer unless the server allows it', async () => {
  await assert.rejects(fetchImage(`${siteUrl}/foto/a.png`), { code: 'EFEEDADDR' });
});

test('pictures are served only to their account, only if they are real images', async () => {
  await post('/api/feeder/subscriptions', { url: `${siteUrl}/foto` });
  await post('/api/feeder/refresh', {});
  const snap = (await call('/api/feeder/snapshot')).body;
  const item = snap.items.find(i => i.title === 'Con foto');
  assert.deepEqual(item.images, [-1, 1]);
  assert.ok(!JSON.stringify(item).includes('a.png'));
  const get = (n, auth = token) => fetch(`${base}/api/feeder/items/${item.id}/images/${n}`,
    { headers: auth ? { Authorization: `Bearer ${auth}` } : {} });
  const good = await get(0);
  assert.deepEqual([good.status, good.headers.get('content-type')], [200, 'image/png']);
  assert.equal((await get(1)).status, 415);
  assert.equal((await get(2)).status, 404);
  assert.equal((await get(0, otherToken)).status, 404);
  assert.equal((await get(0, null)).status, 401);
});
