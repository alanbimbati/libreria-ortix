// Limits for content that comes from outside: uploaded books, catalogs, other servers.
const path = require('path');

// Images from outside are served from this site's own address, and an SVG opened as a page can run
// scripts there (and read the login token). This header takes that ability away; an <img> showing
// the same file is not affected.
const UNTRUSTED_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

const COVER_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.gif', '.avif', '.svg', '.bmp']);

// The extension decides the type a cover is served with, so the name found inside the book cannot
// be trusted with it: anything that isn't an image extension (.html, .js...) becomes .jpg.
function safeCoverExt(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return COVER_EXT.has(ext) ? ext : '.jpg';
}

const MB = 1024 * 1024;
const MAX_METADATA_BYTES   = 20 * MB;   // container.xml, OPF, ComicInfo.xml
const MAX_COVER_BYTES      = 50 * MB;
const MAX_DICTIONARY_BYTES = 1024 * MB; // a whole dictionary archive, unpacked

// Reads one ZIP entry, refusing it when its declared size is over the limit. adm-zip itself stops
// an entry that unpacks to more than it declares.
function readZipEntry(entry, maxBytes) {
  if (entry.header.size > maxBytes) {
    throw new Error(`"${entry.entryName}" is too large (${entry.header.size} bytes unpacked)`);
  }
  return entry.getData();
}

module.exports = { UNTRUSTED_CSP, safeCoverExt, readZipEntry, MAX_METADATA_BYTES, MAX_COVER_BYTES, MAX_DICTIONARY_BYTES };
