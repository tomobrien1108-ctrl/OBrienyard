// Connects the Dock bookings page to the yard board's server and database.
// The page was first built as a Claude artifact that saves through window.claude ('db' and 'assets').
// This file provides those same calls, backed by /api/dock, so the page itself barely changes.
//   /dock     office, forklift and timeline screens (needs the yard board sign in)
//   /checkin  the driver's phone page (no sign in; can only find a booking and check in)
//   /checkin/tablet  the same page on the check-in office tablet: bigger, and it forgets each driver when they're done
(function () {
  'use strict';
  var PATH = location.pathname.replace(/\/+$/, '');
  var KIOSK = PATH === '/checkin/tablet'; // the shared tablet in the check-in office
  var DRIVER = PATH === '/checkin' || KIOSK;
  var BASE = DRIVER ? '/api/dock/public' : '/api/dock';
  var QKEY = 'ob-dock-queue';
  var POLL_MS = 4000;

  // The page opens straight into the dock app (it used to offer a choice with the yard board).
  try { sessionStorage.setItem('ob-app', 'dock'); } catch (e) {}
  if (DRIVER) {
    document.documentElement.classList.add('ob-driver');
    if (location.hash !== '#driver') history.replaceState(null, '', '#driver');
    addEventListener('hashchange', function () { if (location.hash !== '#driver') location.replace('#driver'); }, true);
    // A swipe down at the top of the page must not reload it (that used to lose the driver's place).
    // Browsers that ignore the overscroll-behavior CSS still honour this. Boxes that scroll on their own still scroll.
    var y0 = 0;
    addEventListener('touchstart', function (e) { if (e.touches.length === 1) y0 = e.touches[0].clientY; }, { passive: true });
    addEventListener('touchmove', function (e) {
      if (e.touches.length !== 1 || e.touches[0].clientY <= y0) return;
      var se = document.scrollingElement || document.documentElement;
      if (se.scrollTop > 0) return;
      for (var el = e.target; el && el !== document.body && el.nodeType === 1; el = el.parentNode) {
        if (el.scrollTop > 0 && el.scrollHeight > el.clientHeight) return;
      }
      if (e.cancelable) e.preventDefault();
    }, { passive: false });
  }
  if (KIOSK) {
    document.documentElement.classList.add('ob-kiosk');
    // Start every visit fresh: don't pick up the last driver who used this tablet.
    try { var dk = JSON.parse(localStorage.getItem('ob-dk') || '{}') || {}; dk.dv = null; dk.dvl = ''; localStorage.setItem('ob-dk', JSON.stringify(dk)); } catch (e) {}
    // Add to Home Screen opens straight back to this page, full screen.
    var lm = document.createElement('link'); lm.rel = 'manifest'; lm.href = '/checkin-tablet.webmanifest'; document.head.appendChild(lm);
    [['apple-mobile-web-app-capable', 'yes'], ['mobile-web-app-capable', 'yes'], ['apple-mobile-web-app-title', 'Check-in']].forEach(function (m) {
      var el = document.createElement('meta'); el.name = m[0]; el.content = m[1]; document.head.appendChild(el);
    });
    // Keep the screen on while the page is open (where the browser allows it).
    var wake = null;
    var lock = function () {
      if (wake || document.hidden || !navigator.wakeLock) return;
      navigator.wakeLock.request('screen').then(function (l) { wake = l; l.addEventListener('release', function () { wake = null; }); }, function () {});
    };
    document.addEventListener('visibilitychange', lock);
    addEventListener('pointerdown', lock, true);
    lock();
  }

  var cache = { appts: [], docks: [], lists: null };
  var known = {}; // drivers this phone has looked up or inducted (driver page only)
  var subs = { appts: [], docks: [], lists: [] };
  var sent = { appts: '', docks: '', lists: '' };
  var queue = [];
  try { queue = JSON.parse(localStorage.getItem(QKEY) || '[]') || []; } catch (e) { queue = []; }
  var writeGen = 0, flushing = false, firstLoad = null, me = null;

  function saveQueue() { try { localStorage.setItem(QKEY, JSON.stringify(queue)); } catch (e) {} }
  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function listsOut() {
    if (!DRIVER) return cache.lists;
    var l = Object.assign({ carriers: [], suppliers: [] }, cache.lists || {});
    var ds = (l.drivers || []).slice();
    Object.keys(known).forEach(function (lic) { if (!ds.some(function (d) { return d.lic === lic; })) ds.push(known[lic]); });
    l.drivers = ds;
    return l;
  }
  // Archived bookings the page has asked for (an old day, or a search). Shown with the live ones, never saved from here.
  var arch = [], archKey = '', archBefore = '', archTimer = null, archGen = 0;
  function listOf(col) {
    if (col !== 'appts' || !arch.length) return cache[col];
    var live = {}; cache.appts.forEach(function (d) { live[d.id] = 1; });
    return cache.appts.concat(arch.filter(function (d) { return !live[d.id]; }));
  }
  function snapCol(col) {
    return { docs: listOf(col).map(function (d) { var x = clone(d); return { id: d.id, data: function () { return x; } }; }) };
  }
  function snapLists() { var l = listsOut(); return { exists: !!l, data: function () { return l ? clone(l) : null; } }; }
  function emit(force) {
    ['appts', 'docks'].forEach(function (c) {
      var s = JSON.stringify(listOf(c));
      if (force || s !== sent[c]) { sent[c] = s; subs[c].forEach(function (cb) { cb(snapCol(c)); }); }
    });
    var ls = JSON.stringify(listsOut());
    if (force || ls !== sent.lists) { sent.lists = ls; subs.lists.forEach(function (cb) { cb(snapLists()); }); }
  }
  function applyLocal(op) {
    if (op.col === 'settings') { if (op.op === 'put') cache.lists = clone(op.data); return; }
    if (op.col === 'appts') arch = arch.filter(function (x) { return x.id !== op.id; });
    var a = cache[op.col], i = a.findIndex(function (x) { return x.id === op.id; });
    if (op.op === 'del') { if (i >= 0) a.splice(i, 1); return; }
    var d = Object.assign(clone(op.data), { id: op.id });
    if (i < 0) a.push(d); else a[i] = d;
  }

  // ---- status line in the side bar ----
  var state = 'ok';
  function status(s) {
    state = s;
    var el = document.getElementById('obstat');
    if (!el) return;
    el.textContent = s === 'offline' ? 'No signal. Changes will save when it comes back.' : s === 'error' ? 'Could not save. Trying again…' : '';
    el.hidden = !el.textContent;
  }

  function api(method, url, body) {
    return fetch(url, {
      method: method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    }).then(function (r) {
      if (r.status === 401 && !DRIVER) { location.href = '/?next=' + encodeURIComponent('/dock' + location.hash); throw new Error('Please sign in.'); }
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || 'Server problem (' + r.status + ')'); e.status = r.status; throw e; }
        return j;
      });
    });
  }

  function flush() {
    if (flushing || !queue.length) return Promise.resolve();
    flushing = true;
    var op = queue[0];
    var body = DRIVER ? { col: op.col, id: op.id, data: op.data } : op;
    return api('POST', BASE, body).then(function () {
      queue.shift(); saveQueue(); writeGen++; flushing = false; status('ok');
      return flush();
    }, function (e) {
      flushing = false;
      if (e.status && e.status >= 400 && e.status < 500) {
        // The server said no (e.g. a driver changing a finished booking). Drop it and show the server's copy.
        queue.shift(); saveQueue(); writeGen++;
        alertMsg(e.message);
        return flush().then(poll);
      }
      status(navigator.onLine === false ? 'offline' : 'error');
    });
  }
  function alertMsg(m) {
    var el = document.getElementById('obstat');
    if (el) { el.textContent = m; el.hidden = false; setTimeout(function () { if (state === 'ok') status('ok'); }, 6000); }
  }
  function write(op) {
    applyLocal(op);
    queue.push(op); saveQueue(); writeGen++;
    emit();
    return flush();
  }

  var since = null; // office page: after the first full load, ask only for what changed
  function merge(list, changed, ids) {
    var keep = {}; ids.forEach(function (id) { keep[id] = 1; });
    var byId = {}; changed.forEach(function (d) { byId[d.id] = d; });
    var out = list.filter(function (d) { return keep[d.id]; }).map(function (d) { return byId[d.id] || d; });
    changed.forEach(function (d) { if (!out.some(function (x) { return x.id === d.id; })) out.push(d); });
    return out;
  }
  function poll() {
    var gen = writeGen;
    var url = DRIVER ? driverUrl() : BASE + (since ? '?since=' + encodeURIComponent(since) : '');
    return api('GET', url).then(function (j) {
      if (state !== 'ok' && !queue.length) status('ok'); // the server answered, so there is signal again
      if (j.me) setMe(j.me);
      if (j.staff) window.obStaff = j.staff;
      // Who is signed in on the yard tablets now: [{ name, at, job, jobAt }]
      if (j.on && JSON.stringify(j.on) !== JSON.stringify(window.obOn)) { window.obOn = j.on; setTimeout(function () { dispatchEvent(new Event('obon')); }, 0); }
      // Ignore an answer that started before our own latest save, or while saves are waiting.
      if (gen !== writeGen || queue.length) return;
      if (j.delta) {
        cache.appts = merge(cache.appts, j.appts || [], j.ids.appts);
        cache.docks = merge(cache.docks, j.docks || [], j.ids.docks);
        if (j.listsChanged) cache.lists = j.lists || null;
      } else {
        cache.appts = j.appts || []; cache.docks = j.docks || []; cache.lists = j.lists || null;
      }
      if (j.moved && window.obMoved) window.obMoved(j.moved);
      if (j.at) since = j.at;
      if (j.archive && j.archive.before) archBefore = window.obArchiveBefore = j.archive.before;
      emit();
    }, function (e) { if (!e.status) status('offline'); throw e; });
  }
  // A check-in the page was part way through when it reloaded (saved by app.html as ob-dvs, for 150 seconds).
  function midCheckin() {
    try { var m = JSON.parse(sessionStorage.getItem('ob-dvs') || 'null'); if (m && m.dv && Date.now() - m.t < 150e3) return m.dv; } catch (e) {}
    return {};
  }
  // Driver page: the server only sends the bookings this phone has open, plus what the driver searched for.
  var find = { q: '', lic: '' }, findTimer = null;
  function driverUrl() {
    var ids = {};
    cache.appts.forEach(function (d) { ids[d.id] = 1; });
    try { var dv = (JSON.parse(localStorage.getItem('ob-dk') || '{}') || {}).dv; if (dv) ids[dv] = 1; } catch (e) {}
    var mid = midCheckin(); if (mid.id) ids[mid.id] = 1;
    var p = ['ids=' + encodeURIComponent(Object.keys(ids).slice(-10).join(','))];
    if (find.q.replace(/[^A-Za-z0-9]/g, '').length >= 3 && find.lic) p.push('q=' + encodeURIComponent(find.q), 'lic=' + encodeURIComponent(find.lic));
    return BASE + '?' + p.join('&');
  }
  // Check-in tablet: a driver with no booking asks for one (a request a supervisor approves). The new booking shows straight away.
  window.obWalkin = DRIVER ? function (body) {
    return api('POST', BASE + '/walkin', body).then(function (j) {
      var b = j.booking;
      if (b && !cache.appts.some(function (x) { return x.id === b.id; })) { cache.appts.push(b); emit(); }
      return b;
    });
  } : null;

  window.obFind = DRIVER ? function (q, lic) {
    q = String(q || '').trim(); lic = String(lic || '');
    if (q === find.q && lic === find.lic) return;
    find = { q: q, lic: lic };
    clearTimeout(findTimer);
    findTimer = setTimeout(function () { if (firstLoad) poll().catch(function () {}); }, 400);
  } : null;

  function tick() {
    flush().then(function () { return queue.length ? null : poll(); }).catch(function () {}).then(function () { setTimeout(tick, document.hidden ? POLL_MS * 4 : POLL_MS); });
  }

  function setMe(m) {
    var roleChanged = !window.obMe || window.obMe.name !== m.name || window.obMe.role !== m.role || window.obMe.isAdmin !== m.isAdmin || window.obMe.yard !== m.yard;
    window.obMe = m; // { name, isAdmin, role: 'forklift' | 'supervisor' | 'super' }: decides which screens show
    if (roleChanged) setTimeout(function () { dispatchEvent(new Event('obme')); }, 0);
    if (me && me.name === m.name) return;
    me = m;
    function put() {
      var box = document.getElementById('me');
      if (!box) return setTimeout(put, 50);
      if (box.value !== m.name) { box.value = m.name; box.dispatchEvent(new Event('change', { bubbles: true })); }
      var who = document.getElementById('obme');
      if (who) who.innerHTML = '<span class="note">Signed in as</span><b style="display:block;margin-top:2px"></b>', who.querySelector('b').textContent = m.name;
    }
    put();
  }

  // Driver page: ask the server about one licence at a time (the driver list isn't sent to phones).
  window.obDriver = DRIVER ? function (lic) {
    return api('GET', BASE + '/driver?lic=' + encodeURIComponent(lic)).then(function (j) {
      if (!j.driver) return null;
      known[j.driver.lic] = j.driver; emit();
      return j.driver;
    }, function () { return null; });
  } : null;

  // Undo (office page): everything waiting goes to the server first, then the server works out what can be put back.
  function settled(n) {
    return flush().then(function () {
      if (!queue.length) return null;
      if (n > 0 && state === 'ok') return new Promise(function (ok) { setTimeout(ok, 250); }).then(function () { return settled(n - 1); });
      throw new Error('No signal. Try again when it comes back.');
    });
  }
  function undoCall(body) {
    return settled(20).then(function () { return api('POST', BASE + '/undo', body); }).then(function (j) {
      applyLocal({ op: 'put', col: 'appts', id: j.booking.id, data: j.booking }); writeGen++; emit();
      return j;
    });
  }
  // Reset a job started by mistake: the server clears it and keeps a copy for Undo.
  window.obReset = DRIVER ? null : function (id) {
    return settled(20).then(function () { return api('POST', BASE + '/reset', { id: id }); }).then(function (j) {
      applyLocal({ op: 'put', col: 'appts', id: j.booking.id, data: j.booking }); writeGen++; emit();
      return j;
    });
  };
  // Join two bookings made for the same job. check: only say what would be brought across.
  window.obMerge = DRIVER ? null : function (keep, drop, check) {
    return settled(20).then(function () { return api('POST', BASE + '/merge', { keep: keep, drop: drop, check: !!check }); }).then(function (j) {
      if (j.booking) { applyLocal({ op: 'put', col: 'appts', id: keep, data: j.booking }); applyLocal({ op: 'del', col: 'appts', id: drop }); writeGen++; emit(); }
      return j;
    });
  };
  // Move a driver's check-in from the request they made at the tablet onto a booking. check: only say what would change.
  window.obMoveIn = DRIVER ? null : function (from, to, check, redo) {
    return settled(20).then(function () { return api('POST', BASE + '/checkin-move', { from: from, to: to, check: !!check, redo: !!redo }); }).then(function (j) {
      if (j.booking) { applyLocal({ op: 'put', col: 'appts', id: to, data: j.booking }); applyLocal({ op: 'del', col: 'appts', id: from }); writeGen++; emit(); }
      return j;
    });
  };
  window.obUndo = DRIVER ? null : {
    last: function (id) { return settled(20).then(function () { return api('GET', BASE + '/undo?id=' + encodeURIComponent(id)); }); },
    change: function (id, k) { return undoCall({ id: id, k: k }); },
    del: function (id) { return undoCall({ id: id, deleted: true }); },
  };

  function start() {
    if (firstLoad) return firstLoad;
    var pre = Promise.resolve();
    if (DRIVER) {
      try {
        var lic = (JSON.parse(localStorage.getItem('ob-dk') || '{}') || {}).dvl;
        // The page reloaded part way through a check-in (see ob-dvs in app.html): look that driver up again.
        var mid = midCheckin();
        if (!lic && mid.lic) lic = mid.lic;
        if (lic) pre = window.obDriver(lic);
      } catch (e) {}
    }
    firstLoad = pre.then(function () {
      function first() {
        return flush().then(poll).catch(function (e) {
          if (e && e.status === 401) return new Promise(function () {});
          return new Promise(function (ok) { setTimeout(ok, 3000); }).then(first);
        });
      }
      return first();
    }).then(function () { setTimeout(tick, POLL_MS); });
    return firstLoad;
  }

  var db = {
    collection: function (col) {
      return {
        onSnapshot: function (cb) {
          subs[col].push(cb);
          start().then(function () { cb(snapCol(col)); });
          return function () { subs[col] = subs[col].filter(function (x) { return x !== cb; }); };
        },
      };
    },
    doc: function (path) {
      var p = String(path).split('/'), col = p[0], id = p[1];
      return {
        set: function (o) {
          if (col === 'settings' && DRIVER) (o.drivers || []).forEach(function (d) { if (d && d.lic) known[d.lic] = d; });
          return write({ op: 'put', col: col, id: id, data: clone(o) });
        },
        delete: function () { return write({ op: 'del', col: col, id: id }); },
        onSnapshot: function (cb) {
          if (col === 'settings') { subs.lists.push(cb); start().then(function () { cb(snapLists()); }); }
          return function () {};
        },
      };
    },
  };

  var assets = {
    upload: function (blob) {
      return fetch('/api/dock/files', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob })
        .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) { var e = new Error(j.error || 'Upload failed'); e.status = r.status; throw e; } return { url: j.url }; }); });
    },
  };

  window.claude = {
    use: function (name) {
      if (name === 'db') return Promise.resolve(db);
      if (name === 'assets') return Promise.resolve(assets);
      return Promise.resolve(null); // downloads: the page falls back to a normal browser download
    },
  };

  // The page calls this on every render with the day it shows, whether "All dates" is on, and the search.
  // Old days (before the archive cut-off) and searches on All dates also show archived bookings.
  window.obArchive = DRIVER ? null : function (v) {
    var key = '';
    if (archBefore && v) {
      var q = String(v.q || '').trim();
      if (v.all && q.length >= 2) key = 'q=' + encodeURIComponent(q);
      else if (!v.all && v.date && v.date < archBefore) key = 'date=' + encodeURIComponent(v.date);
    }
    if (key === archKey) return;
    archKey = key;
    clearTimeout(archTimer);
    var gen = ++archGen;
    if (!key) { if (arch.length) { arch = []; emit(); } return; }
    archTimer = setTimeout(function () {
      api('GET', '/api/dock/archive?' + key).then(function (j) {
        if (gen !== archGen) return;
        arch = j.appts || [];
        emit();
      }, function () {});
    }, key.charAt(0) === 'q' ? 400 : 0);
  };

  addEventListener('online', function () { flush(); });
})();
