'use strict';
// Downloads a feed chosen by a user. Feed addresses come from OPML files and redirects, so
// they must not reach the server's own network: every address the name resolves to is checked
// at connection time (no DNS rebinding), and so is every redirect. FEEDER_ALLOW_PRIVATE=1
// (server configuration only) allows feeds hosted on the home network.
const dns = require('dns');
const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const MAX_REDIRECTS = 5;

const blocked = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(ip, bits, 'ipv4');
// Only global unicast IPv6 is accepted, minus the ranges that tunnel to IPv4.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
const tunnelV6 = new net.BlockList();
tunnelV6.addSubnet('2001::', 32, 'ipv6');
tunnelV6.addSubnet('2002::', 16, 'ipv6');

function isPublicAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) return globalV6.check(address, 'ipv6') && !tunnelV6.check(address, 'ipv6');
  return false;
}

const allowPrivate = () => process.env.FEEDER_ALLOW_PRIVATE === '1';
const refused = () => Object.assign(new Error('address not allowed'), { code: 'EFEEDADDR' });

function guardedLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!allowPrivate() && addresses.some(a => !isPublicAddress(a.address))) return callback(refused());
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0].address, addresses[0].family);
  });
}

function request(url, headers, max = MAX_BYTES) {
  return new Promise((resolve, reject) => {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return reject(refused());
    if (url.username || url.password) return reject(new Error('credentials in the address are not supported'));
    // A literal IP never goes through lookup(), so check it here.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !allowPrivate() && !isPublicAddress(host)) return reject(refused());

    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.get(url, {
      headers, lookup: guardedLookup, agent: false, signal: AbortSignal.timeout(TIMEOUT_MS),
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > max) req.destroy(new Error('too large'));
        else chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
  });
}

function decodeText(buffer, contentType) {
  const declared = /charset=["']?([\w-]+)/i.exec(contentType || '')?.[1]
    || /^<\?xml[^>]*encoding=["']([\w-]+)["']/i.exec(buffer.subarray(0, 200).toString('latin1'))?.[1];
  try {
    return new TextDecoder(declared || 'utf-8').decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

// Every redirect is checked like the first address.
async function follow(address, headers, max) {
  let url = new URL(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await request(url, headers, max);
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.location) {
      url = new URL(res.headers.location, url);
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

/** Returns { notModified } or { text, etag, lastModified }. */
async function fetchFeed(address, { etag, lastModified } = {}) {
  const headers = {
    'User-Agent': 'OrtixLibreria-Feeder',
    Accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.8',
    'Accept-Encoding': 'gzip',
  };
  if (etag) headers['If-None-Match'] = etag;
  if (lastModified) headers['If-Modified-Since'] = lastModified;
  const res = await follow(address, headers);
  if (res.status === 304) return { notModified: true };
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  const body = res.headers['content-encoding'] === 'gzip'
    ? zlib.gunzipSync(res.body, { maxOutputLength: MAX_BYTES })
    : res.body;
  return {
    text: decodeText(body, res.headers['content-type']),
    etag: res.headers.etag || '',
    lastModified: res.headers['last-modified'] || '',
  };
}

/** The bytes of a picture, under the same address rules. The caller checks what they are. */
async function fetchImage(address) {
  const res = await follow(address, {
    'User-Agent': 'OrtixLibreria-Feeder', Accept: 'image/webp,image/jpeg,image/png,image/gif',
  }, MAX_IMAGE_BYTES);
  if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
  return res.body;
}

module.exports = { fetchFeed, fetchImage, isPublicAddress };
