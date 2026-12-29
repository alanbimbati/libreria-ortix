'use strict';
// OPML and RSS/Atom parsing. Everything here is untrusted input: size and count limits, no
// custom XML entities, and article bodies are reduced to plain text (the client only ever
// inserts them with textContent, so no remote markup or script survives). Of the pictures only
// the addresses are kept, for the server to download: see feederImages.js.
const crypto = require('crypto');
const { pictures } = require('./feederImages');
const { XMLParser } = require('fast-xml-parser');

const MAX_OPML_CHARS = 1024 * 1024;
const MAX_OPML_FEEDS = 2000;
const MAX_DEPTH = 12;
const MAX_ENTRIES = 200;
const MAX_CONTENT = 20000;

const asArray = (v) => (v === undefined || v === null ? [] : Array.isArray(v) ? v : [v]);
const clip = (s, n) => String(s || '').slice(0, n);

function badInput(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

function parser(extra = {}) {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    parseTagValue: false,
    parseAttributeValue: false,
    maxNestedTags: 64,
    ...extra,
  });
}

function httpUrl(value, baseUrl) {
  try {
    const text = String(value || '').trim();
    if (!text) return '';
    const url = new URL(text, baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.href.length <= 2048 ? url.href : '';
  } catch {
    return '';
  }
}

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  agrave: 'à', egrave: 'è', eacute: 'é', igrave: 'ì', ograve: 'ò', ugrave: 'ù',
  Agrave: 'À', Egrave: 'È', Eacute: 'É', Igrave: 'Ì', Ograve: 'Ò', Ugrave: 'Ù',
  rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»',
  hellip: '…', ndash: '–', mdash: '—', euro: '€', deg: '°', copy: '©',
};

function decodeEntities(text) {
  return String(text).replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, name) => {
    if (name[0] !== '#') return Object.hasOwn(ENTITIES, name) ? ENTITIES[name] : match;
    const hex = name[1] === 'x' || name[1] === 'X';
    const code = parseInt(name.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
  });
}

function htmlToText(html) {
  return decodeEntities(
    String(html || '')
      .slice(0, MAX_CONTENT * 10)
      .replace(/<!--[\s\S]*?(-->|$)/g, ' ')
      .replace(/<(script|style|noscript|template|iframe|svg)\b[\s\S]*?(<\/\1\s*>|$)/gi, ' ')
      .replace(/<\/?(p|div|br|li|ul|ol|h[1-6]|tr|table|blockquote|article|section|figure|pre)\b[^<>]*>/gi, '\n')
      .replace(/<\/?[a-z!][^<>]*>/gi, '')
  )
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, MAX_CONTENT);
}

// ── OPML ─────────────────────────────────────────────────────────────────────

/**
 * Returns { folders: [{ id, path }], feeds: [{ id, url, title, siteUrl, folder }] } in file
 * order. `path` / `folder` are arrays of group names, so the structure is kept as written.
 * Ids are positions in that order: the same file always yields the same ids.
 */
function parseOpml(xml) {
  if (typeof xml !== 'string' || !xml.trim()) throw badInput('feeder.error_opml');
  if (xml.length > MAX_OPML_CHARS) throw badInput('feeder.error_opml_too_big');
  if (/<!(DOCTYPE|ENTITY)/i.test(xml)) throw badInput('feeder.error_opml');

  let body;
  try {
    const doc = parser().parse(xml.replace(/^\uFEFF/, ''), true);
    if (doc.opml === undefined) throw new Error('not opml');
    body = doc.opml.body || {};
  } catch {
    throw badInput('feeder.error_opml');
  }

  const folders = [];
  const feeds = [];
  const seenFolders = new Set();
  const seenFeeds = new Set();
  let skipped = 0;

  (function walk(nodes, path) {
    for (const node of asArray(nodes)) {
      if (typeof node !== 'object') continue;
      const title = clip(node['@_title'] || node['@_text'], 200).trim();
      if (node['@_xmlUrl'] !== undefined) {
        const url = httpUrl(node['@_xmlUrl']);
        const key = `${url}\n${JSON.stringify(path)}`;
        if (!url) { skipped++; continue; }
        if (seenFeeds.has(key)) continue;
        if (feeds.length >= MAX_OPML_FEEDS) throw badInput('feeder.error_opml_too_big');
        seenFeeds.add(key);
        feeds.push({ id: feeds.length, url, title: title || url, siteUrl: httpUrl(node['@_htmlUrl']), folder: path });
        continue;
      }
      const next = title && path.length < MAX_DEPTH ? [...path, title] : path;
      const key = JSON.stringify(next);
      if (next !== path && !seenFolders.has(key)) {
        if (folders.length >= MAX_OPML_FEEDS) throw badInput('feeder.error_opml_too_big');
        seenFolders.add(key);
        folders.push({ id: folders.length, path: next });
      }
      walk(node.outline, next);
    }
  })(body.outline, []);

  return { folders, feeds, skipped };
}

// ── RSS 2.0 / RSS 1.0 (RDF) / Atom ───────────────────────────────────────────

// Text of an element kept raw by stopNodes: CDATA as is, inline XHTML as is, otherwise one
// level of XML escaping removed. The result is HTML (or plain text).
function rawBody(value) {
  const first = asArray(value)[0];
  const raw = String((first && typeof first === 'object' ? first['#text'] : first) || '').trim();
  if (raw.includes('<![CDATA[')) return raw.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  return /<[a-z]/i.test(raw) ? raw : decodeEntities(raw);
}

function textOf(value) {
  const first = asArray(value)[0];
  if (first && typeof first === 'object') return textOf(first['#text']);
  return first === undefined ? '' : String(first);
}

function atomLink(links) {
  const list = asArray(links);
  const pick = list.find(l => l?.['@_href'] && (l['@_rel'] || 'alternate') === 'alternate') || list.find(l => l?.['@_href']);
  return pick ? pick['@_href'] : textOf(list);
}

function parseFeed(xml, feedUrl) {
  if (/<!ENTITY/i.test(xml)) throw new Error('entity declarations are not accepted');
  const doc = parser({
    stopNodes: ['*.description', '*.content:encoded', '*.summary', '*.content'],
  }).parse(xml.replace(/^\uFEFF/, ''));

  const channel = doc.rss?.channel || doc['rdf:RDF']?.channel;
  const atom = doc.feed;
  if (channel === undefined && atom === undefined) throw new Error('not a feed');
  const head = asArray(channel ?? atom)[0] || {};
  const nodes = asArray(atom !== undefined ? atom.entry : (head.item ?? doc['rdf:RDF']?.item));

  const items = [];
  for (const node of nodes.slice(0, MAX_ENTRIES)) {
    if (!node || typeof node !== 'object') continue;
    const link = httpUrl(atom !== undefined ? atomLink(node.link) : textOf(node.link) || node['@_rdf:about'], feedUrl);
    const title = htmlToText(decodeEntities(textOf(node.title))).replace(/\n/g, ' ').slice(0, 500);
    const date = textOf(node.pubDate) || textOf(node.published) || textOf(node.updated) || textOf(node['dc:date']);
    const html = rawBody(node['content:encoded'] ?? node.content ?? node.description ?? node.summary);
    const content = htmlToText(html);
    const images = pictures(node, html, { toText: htmlToText, toUrl: v => httpUrl(v, link || feedUrl), decode: decodeEntities });
    const stamp = Date.parse(date);
    const identity = textOf(node.guid) || textOf(node.id) || link || `${title}\n${date}`;
    if (!identity.trim()) continue;
    items.push({
      guid: identity.length <= 512 ? identity : crypto.createHash('sha256').update(identity).digest('hex'),
      title,
      link,
      author: clip(textOf(node['dc:creator']) || textOf(node.author?.name) || textOf(node.author), 200),
      publishedAt: Number.isFinite(stamp) ? stamp : null,
      content,
      images,
    });
  }
  return {
    title: htmlToText(decodeEntities(textOf(head.title))).replace(/\n/g, ' ').slice(0, 200),
    items,
  };
}

module.exports = { parseOpml, parseFeed, htmlToText, httpUrl, MAX_ENTRIES };
