'use strict';
// Pictures of a feed item. The article body stays plain text: what is kept is only a short list
// of http(s) addresses, with the paragraph each picture follows. The server downloads them on
// request (never the browser), and only what really is a JPEG, PNG, GIF or WebP of a sane size.

const MAX_PICTURES = 8;
const MAX_PIXELS = 40 * 1000 * 1000;
const IMAGE_PATH = /\.(jpe?g|png|gif|webp)$/i;

const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const tiny = (value) => /^\s*[012](px)?\s*$/i.test(String(value ?? ''));

const isImage = (address, type, medium) => medium === 'image' || /^image\//i.test(type || '')
  || (!medium && !type && IMAGE_PATH.test(String(address).split(/[?#]/)[0]));

/** The pictures declared next to the text, best first. */
function declared(node) {
  const groups = [node, ...asArray(node['media:group'])].filter(n => n && typeof n === 'object');
  const media = [];
  const thumbs = [];
  for (const g of groups) {
    for (const m of asArray(g['media:content'])) {
      if (isImage(m?.['@_url'], m?.['@_type'], m?.['@_medium'])) media.push(m);
      thumbs.push(...asArray(m?.['media:thumbnail']));
    }
    thumbs.push(...asArray(g['media:thumbnail']));
  }
  media.sort((a, b) => (Number(b['@_width']) || 0) - (Number(a['@_width']) || 0));
  const enclosures = [
    ...asArray(node.enclosure).filter(e => isImage(e?.['@_url'], e?.['@_type'])).map(e => e['@_url']),
    ...asArray(node.link).filter(l => l?.['@_rel'] === 'enclosure' && isImage(l['@_href'], l['@_type'])).map(l => l['@_href']),
  ];
  return [
    ...media.map(m => m['@_url']), ...enclosures,
    ...asArray(node['itunes:image']).map(i => i?.['@_href']),
    ...thumbs.map(t => t?.['@_url']),
  ].filter(Boolean);
}

/** The <img> of the body, with the number of paragraphs of plain text before each one. */
function inline(html, toText) {
  const clean = String(html || '').slice(0, 200000)
    .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
    .replace(/<(script|style|noscript|template|iframe|svg)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ');
  const found = [];
  const tags = /<img\b[^<>]*>/gi;
  for (let tag; found.length < MAX_PICTURES * 2 && (tag = tags.exec(clean));) {
    const attr = {};
    for (const m of tag[0].matchAll(/\s(src|width|height)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)) {
      attr[m[1].toLowerCase()] ??= m[2] ?? m[3] ?? m[4];
    }
    // One-pixel pictures only count who reads.
    if (!attr.src || tiny(attr.width) || tiny(attr.height)) continue;
    found.push({ src: attr.src, at: toText(clean.slice(0, tag.index)).split(/\n+/).filter(Boolean).length });
  }
  return found;
}

/**
 * Returns [{ url, at }]: the first is the one shown in lists; `at` is -1 for the top of the
 * article, else the number of paragraphs that come before.
 */
function pictures(node, html, { toText, toUrl, decode }) {
  const body = inline(html, toText)
    .map(p => ({ url: toUrl(decode(p.src)), at: p.at })).filter(p => p.url);
  const lead = declared(node).map(toUrl).find(Boolean);
  const list = lead ? [body.find(p => p.url === lead) || { url: lead, at: -1 }] : [];
  for (const p of body) if (!list.some(q => q.url === p.url)) list.push(p);
  return list.slice(0, MAX_PICTURES);
}

/** { type, width, height } from the first bytes, or null. SVG and anything else is refused. */
function sniff(b) {
  if (b.length < 30) return null;
  const tag = (from, to) => b.toString('latin1', from, to);
  if (tag(0, 8) === '\x89PNG\r\n\x1a\n') return { type: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (tag(0, 4) === 'GIF8') return { type: 'image/gif', width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (tag(0, 4) === 'RIFF' && tag(8, 12) === 'WEBP') {
    const kind = tag(12, 16);
    if (kind === 'VP8 ') return { type: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (kind === 'VP8L') {
      const bits = b.readUInt32LE(21);
      return { type: 'image/webp', width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (kind === 'VP8X') return { type: 'image/webp', width: b.readUIntLE(24, 3) + 1, height: b.readUIntLE(27, 3) + 1 };
    return null;
  }
  if (b[0] !== 0xff || b[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < b.length;) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xff) { i++; continue; }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { i += 2; continue; }
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { type: 'image/jpeg', width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    }
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

/** The type to answer with, or null when the file must not be passed on. */
function acceptedType(buffer) {
  const seen = sniff(buffer);
  return seen && seen.width > 2 && seen.height > 2 && seen.width * seen.height <= MAX_PIXELS ? seen.type : null;
}

module.exports = { pictures, acceptedType, MAX_PICTURES };
