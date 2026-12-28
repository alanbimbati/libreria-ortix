/*
 * Android app only. The WebView writes localStorage to disk some time later, so killing the app
 * loses the latest offline changes. Keeps a copy in the app (DurableStore.kt), written before the
 * call returns, and puts it back at the next start. Classic script: it must run before any module.
 */
(function () {
  var app = window.AndroidCodexa;
  var key = window.OrtixDurevole;
  if (!app || !app.durablePut || !key) return;

  // Reading positions, bookmarks, annotations, queues to send, details of downloaded books.
  var WANTED = /^br_(progress_|bm_|ann_|session_q$|offline_meta_)/;
  var SEQ = 'br_dur_seq';
  var proto = Storage.prototype;
  var set = proto.setItem;
  var remove = proto.removeItem;

  function keep(name, value) {
    var seq = app.durablePut(key, name, value);
    if (seq) set.call(localStorage, SEQ, String(seq));
  }

  try {
    var copy = JSON.parse(app.durableAll(key));
    // localStorage is as old as its last flush: take from the copy only what is newer than that.
    var have = Number(localStorage.getItem(SEQ)) || 0;
    var saved = {};
    copy.entries.forEach(function (e) {
      saved[e.k] = e.v;
      if (e.s <= have) return;
      if (e.v === null) remove.call(localStorage, e.k);
      else set.call(localStorage, e.k, e.v);
    });
    if (copy.seq > have) set.call(localStorage, SEQ, String(copy.seq));
    // Data written without the copy (older app or older server) is added to it now.
    Object.keys(localStorage).forEach(function (name) {
      var value = localStorage.getItem(name);
      if (WANTED.test(name) && saved[name] !== value) keep(name, value);
    });
  } catch (e) {
    console.warn('[durevole] restore failed', e);
  }

  proto.setItem = function (name, value) {
    if (this === localStorage && WANTED.test(name)) keep(String(name), String(value));
    set.call(this, name, value);
  };
  proto.removeItem = function (name) {
    if (this === localStorage && WANTED.test(name)) keep(String(name), null);
    remove.call(this, name);
  };
  window.OrtixDurevoleAttiva = true;
})();
