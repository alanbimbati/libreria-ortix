// Name and icon tests: what people see must say "Ortix Libreria" and use the Ortix icon.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');
const NAME = 'Ortix Libreria';
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
const textFiles = fs.readdirSync(PUBLIC, { recursive: true })
  .filter(f => /\.(html|js|json|css|svg)$/.test(f));

test('the old name is gone from every page, script and translation', () => {
  assert.deepEqual(textFiles.filter(f => read(f).includes('Libreria Ortix')), []);
});

test('pages, manifest and translations show the new name', () => {
  for (const f of ['index.html', 'login.html', 'oidc-callback.html']) {
    assert.match(read(f), new RegExp(`<title>${NAME}</title>`), f);
  }
  const manifest = JSON.parse(read('manifest.json').replace(/^\uFEFF/, ''));
  assert.equal(manifest.name, NAME);
  assert.equal(manifest.short_name, NAME);
  assert.equal(manifest.start_url, '/', 'installed copies are recognised by start_url');
  for (const f of fs.readdirSync(path.join(PUBLIC, 'locales'))) {
    assert.ok(JSON.parse(read(`locales/${f}`).replace(/^\uFEFF/, ''))['bookorbit.sync_title'].includes(NAME), f);
  }
});

test('manifest icons exist with the declared size', () => {
  for (const icon of JSON.parse(read('manifest.json').replace(/^\uFEFF/, '')).icons) {
    const png = fs.readFileSync(path.join(PUBLIC, icon.src));
    assert.equal(`${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`, icon.sizes, icon.src);
  }
});

test('the offline cache of books keeps its name, and the credit to Codexa stays', () => {
  assert.match(read('sw.js'), /BOOKS_CACHE\s*=\s*'codexa-books-v2'/);
  assert.match(JSON.parse(read('locales/it.json').replace(/^\uFEFF/, ''))['sidebar.github'], /Codexa/);
});
