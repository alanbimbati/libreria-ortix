const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AdmZip = require('adm-zip');
const { extractEpubMetadata, extractCbzMetadata } = require('./epub');

// Compresses to a few hundred KB, unpacks to 60 MB: more than any real metadata file or cover.
const HUGE = Buffer.alloc(60 * 1024 * 1024, 32);

function withZip(entries, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'libreria-epub-'));
  try {
    const zip = new AdmZip();
    for (const [name, data] of Object.entries(entries)) zip.addFile(name, Buffer.from(data));
    const file = path.join(dir, 'book.zip');
    fs.writeFileSync(file, zip.toBuffer());
    return fn(file, dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const CONTAINER = '<container><rootfiles><rootfile full-path="c.opf"/></rootfiles></container>';
const OPF = '<package><metadata><dc:title>T</dc:title></metadata><manifest>' +
  '<item id="c" href="c.png" properties="cover-image" media-type="image/png"/></manifest></package>';

test('a metadata file that unpacks to an absurd size is not read', () => {
  withZip({ 'META-INF/container.xml': CONTAINER, 'c.opf': Buffer.concat([Buffer.from(OPF), HUGE]) }, (f, dir) => {
    assert.equal(extractEpubMetadata(f, dir, 'h').title, '');
  });
});

test('an oversized cover is skipped but the rest of the metadata is kept', () => {
  withZip({ 'META-INF/container.xml': CONTAINER, 'c.opf': OPF, 'c.png': HUGE }, (f, dir) => {
    const m = extractEpubMetadata(f, dir, 'h');
    assert.equal(m.title, 'T');
    assert.equal(m.cover_path, '');
  });
  withZip({ 'ComicInfo.xml': '<ComicInfo><Title>C</Title></ComicInfo>', '1.png': HUGE }, (f, dir) => {
    const m = extractCbzMetadata(f, dir, 'h');
    assert.equal(m.title, 'C');
    assert.equal(m.cover_path, '');
  });
});
