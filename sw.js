// New Day, the household expense app: keeps a copy of the app on the phone so it opens without a connection, takes pictures shared from
// other apps, and sends what is waiting when the connection comes back.
var VERSION = '1.0-51e266cf', PREFIX = 'expenses-', CACHE = PREFIX + VERSION;
var FILES = ['./index.html', './manifest.webmanifest', './icon-sunrise-192.png', './icon-sunrise-512.png', './icon-sunrise-maskable-512.png', './apple-touch-icon.png',
  './fonts/hanken-grotesk.woff2', './fonts/jetbrains-mono.woff2'];
var HOME = new URL('./', self.location.href), SHARE = new URL('./share', self.location.href).pathname, INDEX = new URL('./index.html', self.location.href).href;

// ===== Shared by the page and the background worker: what is kept on this device, and sending it when there is a connection =====
var XC = { DB: 'expenses-capture', LOCK: 'expenses-flush', TAG: 'expenses-flush', SEND_MS: 45000, READ_MS: 150000,
  // A picture that saves itself and got no answer is tried again by itself: this long after each try, and no more often.
  AUTO_WAITS: [20000, 120000, 600000, 1800000] };
// Problems with reading pictures that waiting will not fix: the sheet has to be set up first.
var XC_SETUP = { no_reading_key: 1, reading_key: 1, reading_credit: 1, reading_setup: 1 };

function xcOpen() {
  return new Promise(function (res, rej) {
    var r;
    try { r = indexedDB.open(XC.DB, 1); } catch (e) { rej(e); return; }
    r.onupgradeneeded = function () {
      var db = r.result;
      if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('inbox')) db.createObjectStore('inbox', { keyPath: 'id' });
    };
    r.onsuccess = function () { var db = r.result; db.onversionchange = function () { db.close(); }; res(db); };
    r.onerror = function () { rej(r.error || new Error('storage')); };
    r.onblocked = function () { rej(new Error('storage is busy')); };
  });
}
function xcTx(db, store, mode, fn) {
  return new Promise(function (res, rej) {
    var tx, req;
    try { tx = db.transaction(store, mode); req = fn(tx.objectStore(store)); } catch (e) { rej(e); return; }
    tx.oncomplete = function () { res(req ? req.result : undefined); };
    tx.onerror = tx.onabort = function () { rej(tx.error || new Error('storage')); };
  });
}
function xcGet(db, store, key) { return xcTx(db, store, 'readonly', function (s) { return s.get(key); }); }
function xcAll(db, store) { return xcTx(db, store, 'readonly', function (s) { return s.getAll(); }); }
function xcPut(db, store, value, key) { return xcTx(db, store, 'readwrite', function (s) { return key === undefined ? s.put(value) : s.put(value, key); }); }
function xcDel(db, store, key) { return xcTx(db, store, 'readwrite', function (s) { return s.delete(key); }); }
// The name this device's entries start with: the person chosen for it, else the first name on the sheet's People list.
function xcUsual(owner, people) {
  people = people || [];
  return (owner && people.indexOf(owner) >= 0) ? owner : (people[0] || '');
}
function xcUsualWho(db) {
  return Promise.all([xcGet(db, 'kv', 'owner'), xcGet(db, 'kv', 'state')]).then(function (got) {
    return xcUsual(got[0], got[1] && got[1].data && got[1].data.people);
  });
}
// Changes one waiting item, if it is still there. fn returns false to leave it as it is.
function xcUpdate(db, id, fn) {
  return xcGet(db, 'queue', id).then(function (cur) {
    if (!cur || fn(cur) === false) return null;
    return xcPut(db, 'queue', cur);
  });
}

function xcFail(kind, message) { var e = new Error(message); e.xc = kind; return e; }
// One request to the sheet's web address. Fails with .xc = 'net' (not reached, or no answer in time), 'http' or 'shape'.
function xcPost(conn, body, ms) {
  var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
  var timer = ctl ? setTimeout(function () { ctl.abort(); }, ms) : 0;
  var send = {}, k;
  for (k in body) send[k] = body[k];
  send.key = conn.key;
  return fetch(conn.url, { method: 'POST', body: JSON.stringify(send), headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow', signal: ctl ? ctl.signal : undefined })
    .then(function (r) {
      if (!r.ok) throw xcFail('http', 'The ledger answered with an error (' + r.status + ').');
      return r.text();
    })
    .then(function (t) {
      var j = null;
      try { j = JSON.parse(t); } catch (e) { j = null; }
      if (!j || typeof j !== 'object') throw xcFail('shape', 'The ledger answered with something unexpected.');
      clearTimeout(timer);
      return j;
    })
    .catch(function (e) {
      clearTimeout(timer);
      throw (e && e.xc) ? e : xcFail('net', 'The ledger could not be reached.');
    });
}
function xcB64(blob) {
  return blob.arrayBuffer().then(function (buf) {
    var b = new Uint8Array(buf), s = '', step = 0x8000;
    for (var i = 0; i < b.length; i += step) s += String.fromCharCode.apply(null, b.subarray(i, i + step));
    return btoa(s);
  });
}
// The day on this device, as YYYY-MM-DD: today, or the day of a moment given in milliseconds.
function xcToday(ms) {
  var d = ms ? new Date(ms) : new Date(), p = function (n) { return (n < 10 ? '0' : '') + n; };
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
// Only one pass at a time, whether the page or the background worker starts it.
function xcLocked(fn) {
  var nav = (typeof navigator !== 'undefined') ? navigator : null;
  if (nav && nav.locks && nav.locks.request) return nav.locks.request(XC.LOCK, fn);
  return Promise.resolve().then(fn);
}

// The pictures an entry was made from go along when it is saved, so that the sheet can keep them with the entry. Only
// when the sheet's script says that it keeps pictures (keeps, in what it last told this device): an older script
// would not know what to do with them. Something that cannot be worked out here sends the entry without them.
function xcPics(db, it) {
  var blobs = it.blobs || [];
  if (!blobs.length) return Promise.resolve([]);
  return xcGet(db, 'kv', 'state').then(function (s) {
    if (!(s && s.data && s.data.keeps === true)) return [];
    return Promise.all(blobs.slice(0, 6).map(function (b) {
      return xcB64(b).then(function (d) { return { type: b.type || 'image/jpeg', data: d }; });
    }));
  }).catch(function () { return []; });
}
// An entry that is ready goes to the ledger. Whatever the answer, the item on this device is left in a state a person can act on.
function xcSend(db, conn, it, out) {
  it.tries = (it.tries || 0) + 1;
  return xcPut(db, 'queue', it).then(function () { return xcPics(db, it); }).then(function (imgs) {
    var ask = { action: 'add', entry: it.entry, decision: it.decision || null };
    if (imgs.length) ask.images = imgs;
    // With pictures in it the request is as large as one that sends a picture to be read, and gets as long.
    return xcPost(conn, ask, imgs.length ? XC.READ_MS : XC.SEND_MS);
  }).then(function (res) {
    var msg = String(res.message || '');
    if (res.ok && (res.result === 'saved' || res.result === 'updated' || res.result === 'already')) {
      out.sent++; out.done[it.id] = { result: res.result, message: msg };
      return xcDel(db, 'queue', it.id).then(function () {
        return res.state ? xcPut(db, 'kv', { at: Date.now(), data: res.state }, 'state') : null;
      });
    }
    if (res.ok && res.result === 'choose') {
      out.choose++; out.done[it.id] = { result: 'choose', message: msg };
      return xcUpdate(db, it.id, function (cur) {
        cur.state = 'choose'; cur.candidates = res.candidates || []; cur.preselect = typeof res.preselect === 'number' ? res.preselect : -1;
        cur.decision = null; cur.tries = 0; cur.error = ''; cur.hint = msg;
      });
    }
    // Refused before anything was written: it can be sent again, or changed, without any risk of a double entry.
    if (res.error === 'key' || res.error === 'not_set_up' || res.error === 'busy') {
      out.stop = res.error === 'busy' ? 'busy' : 'key'; out.message = msg;
      return xcUpdate(db, it.id, function (cur) { cur.tries = Math.max(0, (cur.tries || 1) - 1); });
    }
    if (res.error === 'server') { out.stop = 'server'; out.message = msg; return null; }
    out.failed++; out.done[it.id] = { result: 'failed', message: msg };
    return xcUpdate(db, it.id, function (cur) { cur.state = 'failed'; cur.error = msg || 'The ledger did not accept this entry.'; cur.tries = 0; });
  }, function (e) { out.stop = (e && e.xc) || 'net'; out.message = (e && e.message) || ''; });
}
// An id for something made here, in the form the ledger takes: E, then capitals and digits.
function xcNewId() {
  var r = '';
  for (var i = 0; i < 5; i++) r += Math.floor(Math.random() * 36).toString(36);
  return ('E' + Date.now().toString(36) + r).toUpperCase();
}
// One purchase a picture showed, as the form a person checks it in.
function xcDraft(r, who, created) {
  return { kind: 'receipt', merchant: String(r.merchant || ''), date: String(r.date || xcToday(created)), total: Number(r.total) || 0, extra: Number(r.extra) || 0,
    items: r.items || [], account: String(r.account || ''), who: who || '', note: String(r.note || ''), cash: r.cash === true,
    pay: (r.pay && typeof r.pay === 'object') ? r.pay : null,
    hint: String(r.hint || '').slice(0, 400) };          // what the sheet has to say about the reading, shown above the form
}
// A picture that is waiting gets read. Returns true when no more pictures should be tried in this pass.
// A picture marked auto is read and saved by the sheet in one go, with nobody checking it in between: every purchase it
// shows goes into the ledger marked as not checked, and the picture leaves this device. The others are read and wait
// here to be checked, one item for each purchase the picture showed.
function xcRead(db, conn, it, out) {
  var blobs = it.blobs || [], auto = it.auto === true;
  // Not yet time for its next try: it waits, and the pictures after it go ahead.
  if (auto && it.wait && it.wait > Date.now() && it.wait < Date.now() + 7200000) {
    out.retry = true; if (!out.retryAt || it.wait < out.retryAt) out.retryAt = it.wait;
    return Promise.resolve(false);
  }
  if (!blobs.length) {
    out.failed++; out.done[it.id] = { result: 'failed', message: '' };
    return xcUpdate(db, it.id, function (cur) { cur.state = 'failed'; cur.error = 'The picture is no longer on this device. Enter it by hand.'; }).then(function () { return false; });
  }
  return Promise.all(blobs.map(function (b) {
    return xcB64(b).then(function (d) { return { type: b.type || 'image/jpeg', data: d }; });
  })).then(function (imgs) {
    if (!auto) return xcPost(conn, { action: 'scan', images: imgs, pictures: it.pics || 1, today: xcToday(it.created) }, XC.READ_MS);
    return xcUsualWho(db).then(function (who) {
      var ask = { action: 'snap', id: it.id, images: imgs, pictures: it.pics || 1, today: xcToday(it.created), who: it.who || who || '', at: it.created || 0 };
      if (it.zoom === true) ask.zoom = true;          // the whole photo first, then enlarged parts of it
      return xcPost(conn, ask, XC.READ_MS);
    });
  }).then(function (res) {
    var msg = String(res.message || '');
    if (auto && res.ok && (res.result === 'snapped' || res.result === 'already')) {
      var count = (res.saved && res.saved.length) || 0;
      out.snapped += count; out.done[it.id] = { result: 'snapped', message: msg };
      if (msg && out.said.length < 6) out.said.push(msg);
      return xcDel(db, 'queue', it.id).then(function () {
        return res.state ? xcPut(db, 'kv', { at: Date.now(), data: res.state }, 'state') : null;
      }).then(function () { return false; });
    }
    // The script in the sheet is older and cannot do that yet: the picture is read the usual way and waits to be checked.
    // The enlarged parts of the photo are of no use to it either: the whole photo goes alone.
    if (auto && res.error === 'bad_request') {
      return xcUpdate(db, it.id, function (cur) { cur.auto = false; if (cur.zoom === true) { cur.zoom = false; cur.blobs = (cur.blobs || []).slice(0, 1); } })
        .then(function () { it.auto = false; if (it.zoom === true) { it.zoom = false; it.blobs = (it.blobs || []).slice(0, 1); } return xcRead(db, conn, it, out); });
    }
    if (res.ok && res.receipt) {
      var extra = (res.more && res.more.length) ? res.more.slice(0, 11) : [];
      out.read += 1 + extra.length; out.done[it.id] = { result: 'read', message: '' };
      if (res.unread && res.unread.length && out.said.length < 6) out.said.push('No amount could be read for: ' + res.unread.slice(0, 6).join('; ') + '.');
      return xcUsualWho(db).then(function (who) {
        return xcUpdate(db, it.id, function (cur) {
          if (cur.state !== 'read') return false;
          cur.draft = xcDraft(res.receipt, who, cur.created);
          cur.state = 'check'; cur.error = '';
        }).then(function (kept) {
          // The other purchases the same picture showed wait beside the first, each to be checked by itself.
          if (!kept) return null;
          var chain = Promise.resolve();
          extra.forEach(function (r, k) {
            chain = chain.then(function () {
              // Each carries the picture it was read from, so that the picture can be kept with whichever of them is saved.
              return xcPut(db, 'queue', { id: xcNewId(), created: (it.created || Date.now()) + k + 1, kind: 'receipt', state: 'check', draft: xcDraft(r, who, it.created), blobs: blobs, tries: 0, error: '' });
            });
          });
          return chain;
        });
      }).then(function () { return false; });
    }
    if (res.error === 'key' || res.error === 'not_set_up') { out.stop = 'key'; out.message = msg; return true; }
    if (res.error === 'busy' || res.error === 'server' || XC_SETUP[res.error]) {
      out.photoNote = msg || 'Receipts cannot be read right now.'; out.photoKind = res.error;
      var again = 0;
      return xcUpdate(db, it.id, function (cur) {
        if (XC_SETUP[res.error]) { cur.error = msg; return; }
        // A picture is not sent over and over: after three tries that got no answer it is left for the person. One that
        // saves itself has nobody waiting for it, so it gets more tries, further and further apart.
        cur.reads = (cur.reads || 0) + 1; cur.error = '';
        if (cur.reads >= (auto ? XC.AUTO_WAITS.length + 1 : 3) && cur.state === 'read') {
          cur.state = 'failed'; cur.wait = 0; out.failed++;
          // Some of what it showed went into the ledger and some did not: the sheet's own words say which.
          cur.error = (res.partial === true && msg) ? msg + ' Try again, or enter what is missing by hand.'
            : auto ? 'This picture could not be read after several tries. Try again later, or enter it by hand.'
            : 'This picture could not be read after three tries. Try again later, or enter it by hand.';
        } else if (auto && cur.state === 'read') { cur.wait = Date.now() + XC.AUTO_WAITS[cur.reads - 1]; again = cur.wait; cur.error = msg; }
      }).then(function () {
        if (again) { out.retry = true; if (!out.retryAt || again < out.retryAt) out.retryAt = again; }
        return true;
      });
    }
    out.failed++; out.done[it.id] = { result: 'failed', message: msg };
    return xcUpdate(db, it.id, function (cur) {
      if (cur.state !== 'read') return false;
      cur.state = 'failed'; cur.error = msg || 'That could not be read as a receipt.';
    }).then(function () { return false; });
  }, function (e) { out.stop = (e && e.xc) || 'net'; out.message = (e && e.message) || ''; return true; });
}
// One pass over what is waiting: entries first (quick), then pictures (slow).
// Returns { sent, read, snapped, said, choose, failed, left, stop, message, photoNote, photoKind, done: { id: { result, message } } }.
// snapped: purchases that went into the ledger from pictures with nobody checking them; said: what the sheet said about each such picture;
// retry: such a picture got no answer and is to be tried again without anyone asking, at the time retryAt at the earliest.
function xcFlush(db, onStep) {
  var out = { sent: 0, read: 0, snapped: 0, said: [], choose: 0, failed: 0, left: 0, stop: '', message: '', photoNote: '', photoKind: '', retry: false, retryAt: 0, done: {} };
  var conn = null;
  function step() { if (onStep) { try { onStep(); } catch (e) {} } }
  function pass(ids, i, state) {
    if (i >= ids.length || out.stop) return Promise.resolve();
    return xcGet(db, 'queue', ids[i]).then(function (it) {
      if (!it || it.state !== state) return false;
      return state === 'send' ? xcSend(db, conn, it, out) : xcRead(db, conn, it, out);
    }).then(function (stopPhotos) {
      step();
      if (state === 'read' && stopPhotos === true) return null;
      return pass(ids, i + 1, state);
    });
  }
  return xcGet(db, 'kv', 'conn').then(function (c) {
    conn = c;
    if (!conn || !conn.url || !conn.key) { out.stop = 'setup'; return null; }
    return xcAll(db, 'queue').then(function (items) {
      items.sort(function (a, b) { return (a.created || 0) - (b.created || 0); });
      var ids = items.map(function (x) { return x.id; });
      return pass(ids, 0, 'send').then(function () { return pass(ids, 0, 'read'); });
    });
  }).then(function () { return xcAll(db, 'queue'); }).then(function (items) {
    for (var i = 0; i < items.length; i++) if (items[i].state === 'send' || items[i].state === 'read') out.left++;
    return out;
  });
}
// What one pass did, in a sentence or two for the person. Empty when nothing happened.
function xcSummary(out) {
  var got = [];
  if (out.sent) got.push(out.sent === 1 ? '1 entry from this phone went to the ledger.' : out.sent + ' entries from this phone went to the ledger.');
  if (out.read) got.push(out.read === 1 ? '1 receipt was read and is ready to check.' : out.read + ' receipts were read and are ready to check.');
  if (out.said && out.said.length) got.push(out.said.join(' ').slice(0, 400));
  if (out.choose) got.push(out.choose === 1 ? '1 entry needs your choice below.' : out.choose + ' entries need your choice below.');
  if (out.failed) got.push(out.failed === 1 ? '1 could not be saved or read: see below.' : out.failed + ' could not be saved or read: see below.');
  return got.join(' ');
}
// ===== end of the shared part =====


function fill() {
  return caches.open(CACHE).then(function (c) {
    return c.addAll(FILES.map(function (f) { return new Request(f, { cache: 'reload' }); }));
  });
}
// Another app on this address can clear the copy kept here. Whenever there is a connection, what is missing is fetched again.
function heal() {
  return caches.open(CACHE).then(function (c) {
    return c.keys().then(function (keys) { return keys.length >= FILES.length ? null : fill(); });
  }).catch(function () {});
}
function tell(msg) {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    list.forEach(function (c) { try { c.postMessage(msg); } catch (e) {} });
  }).catch(function () {});
}

self.addEventListener('install', function (e) { e.waitUntil(fill().then(function () { return self.skipWaiting(); })); });
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    // Only this app's own older copies are removed. Copies kept by other apps on the same address are left alone.
    var old = keys.filter(function (k) { return k.indexOf(PREFIX) === 0 && k !== CACHE; });
    return Promise.all(old.map(function (k) { return caches.delete(k); })).then(function () { return self.clients.claim(); })
      .then(function () { return old.length ? tell({ type: 'expenses-update', version: VERSION }) : null; });
  }));
});

// A picture shared to this app from another app arrives as a form post. It is put aside for the page, which opens next.
function takeShare(req) {
  return req.formData().then(function (form) {
    var files = form.getAll('pictures').filter(function (f) { return f && typeof f === 'object' && f.size > 0; });
    if (!files.length) return null;
    return xcOpen().then(function (db) {
      var stamp = Date.now(), chain = Promise.resolve();
      files.slice(0, 8).forEach(function (f, i) {
        chain = chain.then(function () { return xcPut(db, 'inbox', { id: 'S' + stamp.toString(36) + i, file: f, name: f.name || '', at: stamp }); });
      });
      return chain.then(function () { db.close(); });
    });
  }).catch(function () {}).then(function () { return Response.redirect(new URL('./?shared=1', self.location.href).href, 303); });
}
// The saved copy answers at once; a fresh copy is fetched behind it for next time.
function serve(req, e) {
  var page = req.mode === 'navigate';
  return caches.open(CACHE).then(function (cache) {
    var key = page ? INDEX : req;
    return cache.match(key, { ignoreSearch: true }).then(function (hit) {
      var fresh = fetch(page ? new Request(INDEX, { cache: 'no-cache' }) : req).then(function (res) {
        if (res && res.ok && res.type === 'basic') return cache.put(page ? INDEX : req.url.split('?')[0], res.clone()).then(function () { return res; });
        return res;
      });
      if (hit) { e.waitUntil(fresh.then(heal, function () {})); return hit; }
      return fresh.then(function (res) { e.waitUntil(heal()); return res; });
    });
  });
}
self.addEventListener('fetch', function (e) {
  var req = e.request, url = new URL(req.url);
  if (url.origin !== HOME.origin || url.pathname.indexOf(HOME.pathname) !== 0) return;
  if (req.method === 'POST' && url.pathname === SHARE) { e.respondWith(takeShare(req)); return; }
  if (req.method !== 'GET' || /\/sw\.js$/.test(url.pathname)) return;
  e.respondWith(serve(req, e).catch(function () { return Response.error(); }));
});

// Fired by the browser when the connection is back, even if the app is closed.
self.addEventListener('sync', function (e) {
  if (e.tag !== XC.TAG) return;
  e.waitUntil(xcOpen().then(function (db) {
    return xcLocked(function () { return xcFlush(db); }).then(function (out) {
      db.close();
      // An open page shows what happened, the same way as when it sends things itself.
      return tell({ type: 'expenses-flushed', text: xcSummary(out), plain: !(out.failed || out.choose), stop: out.stop, message: out.message,
        photoNote: (XC_SETUP[out.photoKind] || out.retry) ? out.photoNote : '', soft: !XC_SETUP[out.photoKind] && out.retry === true })
        .then(function () { if (out.left && (out.stop === 'net' || out.stop === 'busy' || out.retry)) throw new Error('not yet'); });
    });
  }));
});
