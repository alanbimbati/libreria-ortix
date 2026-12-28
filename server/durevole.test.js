const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '../public/js/durevole.js'), 'utf8');

// The app's native copy: always on disk when a call returns.
function nativeCopy() {
  const entries = new Map();
  let seq = 0;
  return {
    durableAll: () => JSON.stringify({ seq, entries: [...entries].map(([k, e]) => ({ k, ...e })) }),
    durablePut: (_key, k, v) => { entries.set(k, { v, s: ++seq }); return seq; },
  };
}

// Starts a page over what localStorage had on disk; returns its localStorage.
function start(app, flushed = {}) {
  class Storage {
    getItem(k) { return Object.prototype.hasOwnProperty.call(this, k) ? this[k] : null; }
    setItem(k, v) { this[k] = String(v); }
    removeItem(k) { delete this[k]; }
  }
  const localStorage = Object.assign(new Storage(), flushed);
  vm.runInNewContext(SOURCE, { window: { AndroidCodexa: app, OrtixDurevole: 'k' }, Storage, localStorage, console });
  return localStorage;
}
const disk = ls => ({ ...ls });

test('a kill before the flush gives back the queued changes', () => {
  const app = nativeCopy();
  const first = start(app);
  const flushed = disk(first);
  first.setItem('br_bm_q_1', '[1]');
  first.setItem('br_progress_outbox', '{"1":2}');
  const next = start(app, flushed);
  assert.strictEqual(next.getItem('br_bm_q_1'), '[1]');
  assert.strictEqual(next.getItem('br_progress_outbox'), '{"1":2}');
});

test('a change already sent does not come back', () => {
  const app = nativeCopy();
  const first = start(app);
  first.setItem('br_bm_q_1', '[1]');
  const flushed = disk(first);
  first.removeItem('br_bm_q_1');
  assert.strictEqual(start(app, flushed).getItem('br_bm_q_1'), null);
});

test('data from the previous version is kept and then protected', () => {
  const app = nativeCopy();
  const old = { br_ann_q_3: '["note"]', br_token: 'secret' };
  start(app, old);
  assert.strictEqual(start(app, {}).getItem('br_ann_q_3'), '["note"]');
  assert.ok(!app.durableAll().includes('secret'));
});

test('writes made without the copy are not overwritten by an older copy', () => {
  const app = nativeCopy();
  const first = start(app);
  first.setItem('br_progress_abc', 'old');
  // Server rolled back to the previous web page: it writes localStorage only.
  const flushed = { ...disk(first), br_progress_abc: 'newer' };
  assert.strictEqual(start(app, flushed).getItem('br_progress_abc'), 'newer');
});
