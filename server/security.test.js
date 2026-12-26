// Security regression tests: a real server process on a free local port, with a throwaway data
// folder, made-up accounts and made-up books. Run with `npm test`.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const AdmZip = require('adm-zip');

const PASSWORD = 'password-finta-1';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'libreria-test-'));
let child, port, base, token, log = '';

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const p = s.address().port;
    s.close(() => resolve(p));
  });
});
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const auth = () => ({ Authorization: `Bearer ${token}` });
const postJson = (url, body, headers = {}) => fetch(base + url, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});

// Raw request: fetch() would normalise "/../" away before sending it.
function rawRequest(options, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, ...options }, (res) => {
      const parts = [];
      res.on('data', d => parts.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(parts).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function makeEpub({ title = 'Libro finto', coverHref = 'cover.png', cover = Buffer.from('finta copertina') } = {}) {
  const zip = new AdmZip();
  zip.addFile('mimetype', Buffer.from('application/epub+zip'));
  zip.addFile('META-INF/container.xml', Buffer.from(
    '<container><rootfiles><rootfile full-path="OEBPS/c.opf"/></rootfiles></container>'));
  zip.addFile('OEBPS/c.opf', Buffer.from(`<package><metadata><dc:title>${title}</dc:title>
    <dc:creator>Autrice Finta</dc:creator></metadata><manifest>
    <item id="c" href="${coverHref}" properties="cover-image" media-type="image/png"/></manifest></package>`));
  zip.addFile(`OEBPS/${coverHref}`, cover);
  return zip.toBuffer();
}

async function upload(url, field, buf, filename) {
  const form = new FormData();
  form.append(field, new Blob([buf]), filename);
  const res = await fetch(base + url, { method: 'POST', headers: auth(), body: form });
  return { status: res.status, body: await res.json() };
}

before(async () => {
  port = await freePort();
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(__dirname, 'index.js')], {
    cwd: dataDir, // no .env here, so no real configuration can leak in
    env: { PATH: process.env.PATH, PORT: port, HOST: '127.0.0.1', DATA_DIR: dataDir,
      JWT_SECRET: crypto.randomBytes(48).toString('hex') },
  });
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  for (let i = 0; !log.includes('running on'); i++) {
    if (i > 100 || child.exitCode !== null) throw new Error(`server did not start:\n${log}`);
    await sleep(100);
  }
  const res = await postJson('/api/auth/register', { username: 'utente_finto', password: PASSWORD });
  token = (await res.json()).token;
  assert.ok(token);
});

after(async () => {
  if (child && child.exitCode === null) {
    const gone = new Promise(r => child.once('exit', r));
    child.kill('SIGTERM');
    await gone;
  }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('a book can be uploaded, listed, read back and downloaded', async () => {
  const epub = makeEpub();
  const up = await upload('/api/books', 'epub', epub, 'finto.epub');
  assert.equal(up.status, 201);
  assert.equal(up.body.title, 'Libro finto');
  assert.match(up.body.cover_path, /^[0-9a-f]{40}\.png$/);
  const list = await (await fetch(`${base}/api/books`, { headers: auth() })).json();
  assert.ok(list.some(b => b.id === up.body.id));
  const file = await fetch(`${base}/api/books/${up.body.id}/file?download=1`, { headers: auth() });
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), epub);
  assert.equal((await fetch(`${base}/api/books/${up.body.id}/file`)).status, 401);
  assert.equal((await fetch(`${base}/covers/${up.body.cover_path}`)).status, 200);
});

test('body-parser: bytes after a compressed body do not raise an uncaught exception', async () => {
  // Zeros right after the block end the decoder; what arrives later hits a finished stream.
  const body = zlib.gzipSync('{"username":"x","password":"y"}');
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write('POST /api/nessuna-rotta HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\n' +
    `Content-Encoding: gzip\r\nContent-Length: ${body.length + 1010}\r\n\r\n`);
  socket.write(Buffer.concat([body, Buffer.alloc(10)]));
  await sleep(150);
  socket.write(Buffer.alloc(1000, 65));
  await sleep(150);
  socket.destroy();
  assert.doesNotMatch(log, /uncaughtException/);
});

test('an upload cut off midway leaves no temporary file and the server keeps working', async () => {
  const logStart = log.length;
  const tmp = path.join(dataDir, 'tmp');
  const files = () => fs.readdirSync(tmp, { withFileTypes: true }).filter(e => e.isFile()).length;
  const socket = net.connect(port, '127.0.0.1');
  socket.on('error', () => {});
  socket.write(`POST /api/books HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\n` +
    'Content-Type: multipart/form-data; boundary=B\r\nContent-Length: 9000000\r\n\r\n' +
    '--B\r\nContent-Disposition: form-data; name="epub"; filename="a.epub"\r\n\r\n' + 'A'.repeat(200000));
  for (let i = 0; i < 50 && files() === 0; i++) await sleep(50);
  assert.equal(files(), 1, 'the partial upload should have started');
  socket.destroy();
  for (let i = 0; i < 50 && files() > 0; i++) await sleep(50);
  assert.equal(files(), 0);
  assert.equal((await fetch(`${base}/api/version`)).status, 200);
  assert.doesNotMatch(log.slice(logStart), /uncaughtException/);
});

test('an EPUB cannot publish a web page in place of its cover', async () => {
  const up = await upload('/api/books', 'epub',
    makeEpub({ title: 'Copertina ostile', coverHref: 'x.html', cover: Buffer.from('<script>1</script>') }), 'x.epub');
  assert.equal(up.status, 201);
  assert.match(up.body.cover_path, /^[0-9a-f]{40}\.jpg$/);
  const res = await fetch(`${base}/covers/${up.body.cover_path}`);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
});

test('SVG covers are served without the right to run scripts', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  const up = await upload('/api/books', 'epub', makeEpub({ title: 'Svg', coverHref: 'c.svg', cover: svg }), 's.epub');
  const res = await fetch(`${base}/covers/${up.body.cover_path}`);
  assert.match(res.headers.get('content-type'), /svg/);
  assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'.*sandbox/);
});

test('an OPDS cover from another server cannot run scripts in this site', async () => {
  const remote = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'image/svg+xml');
    res.end('<svg xmlns="http://www.w3.org/2000/svg"><script>1</script></svg>');
  });
  await new Promise(r => remote.listen(0, '127.0.0.1', r));
  try {
    const url = encodeURIComponent(`http://127.0.0.1:${remote.address().port}/c.svg`);
    const res = await fetch(`${base}/api/opds/cover?token=${token}&url=${url}`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-security-policy') || '', /default-src 'none'.*sandbox/);
  } finally { remote.close(); }
});

test('a dictionary archive cannot write outside its own folder', async () => {
  const zip = new AdmZip();
  zip.addFile('d.ifo', Buffer.from('bookname=Finto\nwordcount=0\n'));
  zip.addFile('covers/piantato.html', Buffer.from('fuori posto'));
  for (const name of ['...zip', '..zip']) {
    const up = await upload('/api/dictionary', 'dict', zip.toBuffer(), name);
    assert.ok(up.body.results[0].error, `${name} should be refused`);
  }
  assert.ok(!fs.existsSync(path.join(dataDir, 'covers', 'piantato.html')));
  assert.ok(!fs.existsSync(path.join(dataDir, 'd.ifo')));
  const good = await upload('/api/dictionary', 'dict', zip.toBuffer(), 'buono.zip');
  assert.equal(good.body.results[0].id, 'buono');
  assert.ok(fs.existsSync(path.join(dataDir, 'dictionaries', 'buono', 'd.ifo')));
});

test('server source files cannot be read through the /js/ fallback', async () => {
  for (const p of ['/js/flow/../../../server/db', '/js/utils/../../../../server/db']) {
    const res = await rawRequest({ path: p });
    assert.doesNotMatch(res.body, /better-sqlite3/, p);
  }
});

test('the token of a deleted account no longer works on the OPDS routes', async () => {
  const reg = await (await postJson('/api/auth/register', { username: 'da_cancellare', password: PASSWORD })).json();
  const del = await fetch(`${base}/api/auth/admin/users/${reg.user.id}`, { method: 'DELETE', headers: auth() });
  assert.equal(del.status, 204);
  for (const p of ['cover?url=http://127.0.0.1:9/x&', 'sync-sse?']) {
    assert.equal((await fetch(`${base}/api/opds/${p}token=${reg.token}`)).status, 401, p);
  }
});

test('KOReader endpoints: wrong passwords are limited, correct ones are not', async () => {
  const get = (pass) => fetch(`${base}/users/auth`, {
    headers: { Authorization: `Basic ${Buffer.from(`utente_finto:${pass}`).toString('base64')}` } });
  for (let i = 0; i < 6; i++) {
    const good = await Promise.all(Array.from({ length: 5 }, () => get(PASSWORD)));
    assert.ok(good.every(r => r.status === 200), 'valid devices must never be limited');
  }
  const bad = [];
  for (let i = 0; i < 25; i++) bad.push((await get(`sbagliata${i}`)).status);
  assert.equal(bad[0], 401);
  assert.equal(bad.at(-1), 429);
});
