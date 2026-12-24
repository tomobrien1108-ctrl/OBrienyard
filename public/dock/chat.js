// Live chat in the dock app. Forklift operators (tablets) write to the supervisors; supervisors get every
// operator's conversation in one box. Runs beside the page: it only adds its own button and box to the body.
//   Messages typed with no signal wait on the device, marked "Not sent yet", and go out by themselves later.
(() => {
  'use strict';
  const PATH = location.pathname.replace(/\/+$/, '');
  if (PATH.startsWith('/checkin')) return; // drivers' check-in pages have no chat
  const API = '/api/dock/chat';
  const WARN = '#c0352d';
  const C = { me: null, side: null, msgs: new Map(), reads: {}, people: [], out: [], open: false, op: null, offline: false, loaded: false, err: '', last: 0, seen: 0 };

  const css = document.createElement('style');
  css.textContent = `
#chb{position:fixed;bottom:18px;z-index:45;min-height:56px;padding:0 20px;border-radius:999px;border:0;background:#0f2a44;color:#fff;font-weight:700;font-size:17px;display:flex;align-items:center;gap:10px;box-shadow:0 6px 20px rgba(0,0,0,.3)}
#chb svg,#chp .chx svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
#chb i{font-style:normal;background:#fff;color:${WARN};border-radius:999px;min-width:26px;padding:1px 7px;text-align:center}#chb.new{background:${WARN}}
#chb[hidden],#chp[hidden],#cht[hidden]{display:none}
.ch-r{right:18px}.ch-l{left:18px}
#cht{position:fixed;bottom:86px;z-index:45;max-width:min(380px,calc(100vw - 36px));text-align:left;background:#fff;color:#16191d;border:2px solid ${WARN};border-radius:14px;padding:12px 16px;box-shadow:0 10px 30px rgba(0,0,0,.28);font-size:17px}
#cht b{display:block;font-size:14px}#cht span{display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
#chp{position:fixed;bottom:18px;z-index:46;width:min(400px,calc(100vw - 24px));height:min(560px,calc(var(--chh,100vh) - 36px));display:flex;flex-direction:column;background:#fff;color:#16191d;border-radius:14px;box-shadow:0 14px 44px rgba(0,0,0,.36);overflow:hidden}
@media(max-width:480px){#chp.ch-r{right:12px}#chp.ch-l{left:12px}}
#chp .chh{display:flex;align-items:center;gap:8px;background:#0f2a44;color:#fff;padding:8px 8px 8px 16px;min-height:58px}#chp .chh div{flex:1}#chp .chh b{display:block;font-size:18px}#chp .chh small{color:#c3d3e2}
#chp .chx{width:46px;height:46px;border:0;background:none;color:#fff;display:grid;place-items:center;border-radius:8px}
#chl{flex:1;overflow-y:auto;overscroll-behavior:contain;padding:14px;display:flex;flex-direction:column;gap:10px;background:#f4f6f8}
#chl .chd{align-self:center;color:#5d6670;font-size:13px}#chl .che{margin:auto;text-align:center;color:#5d6670;max-width:280px}
.chm{max-width:85%;align-self:flex-start}.chm p{margin:0;padding:10px 13px;border-radius:14px 14px 14px 4px;background:#fff;border:1px solid #d9dee3;font-size:17px;white-space:pre-wrap;overflow-wrap:anywhere}.chm small{display:block;color:#5d6670;font-size:12.5px;margin:3px 4px 0}
.chm.me{align-self:flex-end;text-align:right}.chm.me p{text-align:left;background:#d9f1ff;border-color:#a9dcf8;border-radius:14px 14px 4px 14px}.chm.wait p{background:#fff4e0;border-color:#e6b566;border-style:dashed}.chm.wait small{color:#8a4b00;font-weight:700}
.cho{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 10px;width:100%;text-align:left;background:#fff;color:inherit;border:1px solid #d9dee3;border-radius:10px;padding:11px 13px;min-height:54px;align-items:center}.cho b{font-size:16px}.cho small{color:#5d6670}.cho span{grid-column:1/-1;color:#5d6670;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cho.new{border-color:${WARN}}.cho i{font-style:normal;background:${WARN};color:#fff;border-radius:999px;padding:1px 9px;font-weight:700;font-size:13px}
#chw{background:#fff4e0;color:#8a4b00;padding:9px 14px;font-size:14.5px;font-weight:700}#chw[hidden]{display:none}
#chf{display:flex;gap:8px;padding:10px;border-top:1px solid #d9dee3;background:#fff}#chf[hidden]{display:none}#chf textarea{flex:1;min-height:52px;max-height:120px;resize:none;font-size:17px;padding:13px 12px;background:#fff;color:#16191d;border:1px solid #b9c1c9;border-radius:10px}
#chf button{min-height:52px;padding:0 18px;border:0;border-radius:10px;background:#66ccff;color:#0b1f2e;font-weight:700;font-size:17px}
/* room under the last button on a tablet, so the chat button never has to sit on top of "Finish loading" */
body.ch-op main{padding-bottom:110px}
/* On a phone a floating button always sits on top of a booking, so it becomes a bar along the bottom and the page ends above it. */
@media(max-width:640px),(max-width:932px) and (max-height:480px){
#chb{left:0;right:0;bottom:0;width:100%;min-height:52px;border-radius:0;justify-content:center;box-shadow:0 -1px 0 #ffffff33,0 60px 0 60px #0f2a44;clip-path:inset(-1px 0 -120px 0)}
#chb.new{box-shadow:0 60px 0 60px ${WARN}}
#cht{bottom:64px}
body.ch-on main{padding-bottom:76px}
body.ch-on #reqb,body.ch-on #ncb{margin-bottom:52px}
}
/* Supervisors on a computer: the button sits in the top bar beside their name, and the box drops down below it. */
#chb.ch-top{position:relative;left:auto;right:auto;bottom:auto;order:2;flex:none;min-height:40px;padding:0 14px;border-radius:7px;border:1px solid #ffffff55;background:transparent;font-size:15px;gap:8px;box-shadow:none;white-space:nowrap}
#chb.ch-top svg{width:18px;height:18px}#chb.ch-top:hover,#chb.ch-top[aria-expanded=true]{border-color:#66ccff;color:#66ccff}#chb.ch-top.new{background:${WARN};border-color:${WARN};color:#fff}
#chp.ch-top,#cht.ch-top{left:auto;right:18px;bottom:auto;top:calc(var(--hdr,60px) + 8px);z-index:51}
#chp.ch-top{height:min(560px,calc(100vh - var(--hdr,60px) - 26px))}
@media(max-width:1200px){#chb.ch-top>span{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}}`;
  document.head.appendChild(css);

  const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };
  const svg = (d) => { const s = document.createElement('span'); s.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${d}"/></svg>`; return s.firstChild; };
  const btn = el('button', { id: 'chb', type: 'button', hidden: true });
  const toast = el('button', { id: 'cht', type: 'button', hidden: true });
  const title = el('b'), sub = el('small');
  const back = el('button', { className: 'chx', type: 'button', ariaLabel: 'All conversations' }, svg('M15 5l-7 7 7 7'));
  const shut = el('button', { className: 'chx', type: 'button', ariaLabel: 'Close chat' }, svg('M6 6l12 12M18 6L6 18'));
  const list = el('div', { id: 'chl' });
  const warn = el('div', { id: 'chw', hidden: true });
  warn.setAttribute('role', 'status');
  const box = el('textarea', { rows: 1, maxLength: 1000, placeholder: 'Type a message', ariaLabel: 'Message' });
  const form = el('form', { id: 'chf' }, box, el('button', { type: 'submit', textContent: 'Send' }));
  const panel = el('section', { id: 'chp', hidden: true, ariaLabel: 'Chat' }, el('div', { className: 'chh' }, back, el('div', {}, title, sub), shut), list, warn, form);
  document.body.append(btn, toast, panel);

  // Where the button goes. The top bar has no room on a phone or a narrow window, so there it stays at the bottom.
  const wide = matchMedia('(min-width:1001px) and (min-height:481px)');
  const aside = document.querySelector('aside');
  const inBar = () => C.side === 'sup' && wide.matches && !!aside;
  function place() {
    const bar = inBar(), home = bar ? aside : document.body;
    if (btn.parentNode !== home) { if (bar) aside.insertBefore(btn, document.getElementById('mebox')); else document.body.append(btn); }
    for (const e of [btn, toast, panel]) e.classList.toggle('ch-top', bar);
    fit();
  }
  wide.addEventListener('change', () => draw());

  const time = (t) => new Date(t).toLocaleTimeString('en-AU', { hour: 'numeric', minute: '2-digit' });
  const day = (t) => { const d = new Date(t).toDateString(); return d === new Date().toDateString() ? 'Today' : new Date(t).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }); };
  const qkey = () => 'ob-chat-out-' + C.me; // per person: several operators share a tablet
  const saveOut = () => { try { localStorage.setItem(qkey(), JSON.stringify(C.out)); } catch (e) {} };
  const uuid = () => crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (+c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> +c / 4).toString(16));

  const convo = (op) => [...C.msgs.values()].filter((m) => m.op_id === op).sort((a, b) => a.seq - b.seq);
  const readTo = (op, side) => (C.reads[op + '/' + side] || {}).seq || 0;
  const theirs = (m) => m.from_op !== (C.side === 'op');
  const unread = (op) => convo(op).filter((m) => theirs(m) && m.seq > readTo(op, C.side)).length;
  const ops = () => [...new Set([...C.msgs.values()].map((m) => m.op_id))];
  const nameOf = (op) => (C.people.find((p) => p.id === op) || {}).name || (convo(op).at(-1) || {}).op_name || 'Forklift operator';

  // ---- drawing ----
  function bubble(m, waiting) {
    const mine = waiting || !theirs(m);
    let foot;
    if (waiting) foot = m.fail || (C.offline ? 'Not sent yet. It will send when signal is back' : 'Sending…');
    else {
      foot = time(m.written_at);
      // It sat waiting for signal: say so, or the supervisor would answer it as if it was just written.
      if (Date.parse(m.at) - Date.parse(m.written_at) > 120000) foot += ', arrived ' + time(m.at);
      if (!mine || m.by_id !== C.me) foot = m.by_name + ' · ' + foot;
      if (m.about && C.side === 'sup') foot += ' · ' + m.about;
      if (mine) foot += m.seq <= readTo(m.op_id, C.side === 'op' ? 'sup' : 'op') ? ' · Seen' : ' · Sent';
    }
    return el('div', { className: 'chm' + (mine ? ' me' : '') + (waiting ? ' wait' : '') }, el('p', { textContent: m.text }), el('small', { textContent: foot }));
  }
  function draw() {
    if (!C.side) { btn.hidden = panel.hidden = toast.hidden = true; document.body.classList.remove('ch-op', 'ch-on'); return; }
    const isOp = C.side === 'op';
    // Supervisors already have "requests to approve" and "to sign off" buttons on the right.
    for (const e of [btn, toast, panel]) { e.classList.toggle('ch-r', isOp); e.classList.toggle('ch-l', !isOp); }
    place();
    document.body.classList.toggle('ch-op', isOp);
    document.body.classList.add('ch-on');
    const n = ops().reduce((t, o) => t + unread(o), 0);
    btn.hidden = C.open && !inBar(); panel.hidden = !C.open;
    btn.setAttribute('aria-expanded', C.open);
    btn.classList.toggle('new', n > 0);
    btn.replaceChildren(svg('M4 5h16v11H9l-5 4z'), el('span', { textContent: isOp ? 'Chat to supervisor' : 'Forklift chat' }), ...(n ? [el('i', { textContent: n, ariaLabel: n + ' new' })] : []));
    if (C.open || !n) toast.hidden = true;
    if (!C.open) return;

    const op = isOp ? C.me : C.op;
    back.hidden = isOp || !op; back.style.display = back.hidden ? 'none' : '';
    form.hidden = !op;
    title.textContent = isOp ? 'Supervisor' : op ? nameOf(op) : 'Forklift chat';
    sub.textContent = isOp ? 'All supervisors see your messages' : op ? 'Forklift operator' : 'Pick an operator';
    const stuck = C.out.some((m) => !m.fail);
    warn.hidden = !C.offline && !C.err;
    warn.textContent = C.err || (stuck ? 'No signal. Your message is saved here and will send by itself.' : 'No signal. New messages can’t come through right now.');

    const kids = [];
    if (op) {
      let d = '';
      for (const m of convo(op)) { const x = day(m.written_at); if (x !== d) { d = x; kids.push(el('div', { className: 'chd', textContent: x })); } kids.push(bubble(m)); }
      for (const m of C.out.filter((x) => x.op === op)) kids.push(bubble(m, true));
      if (!kids.length) kids.push(el('p', { className: 'che', textContent: isOp ? 'Need a hand? Type a message and a supervisor will answer here.' : 'No messages yet. Type one and it shows on their tablet.' }));
    } else {
      const talk = ops().sort((a, b) => convo(b).at(-1).seq - convo(a).at(-1).seq);
      const quiet = C.people.filter((p) => !talk.includes(p.id));
      for (const id of [...talk, ...quiet.map((p) => p.id)]) {
        const m = convo(id).at(-1), u = unread(id);
        const b = el('button', { type: 'button', className: 'cho' + (u ? ' new' : '') }, el('b', { textContent: nameOf(id) }),
          u ? el('i', { textContent: u + ' new' }) : el('small', { textContent: m ? (day(m.at) === 'Today' ? time(m.at) : day(m.at)) : '' }),
          el('span', { textContent: m ? (m.from_op ? '' : m.by_name + ': ') + m.text : 'No messages yet' }));
        b.onclick = () => { C.op = id; box.value = ''; draw(); bottom(); markRead(); };
        kids.push(b);
      }
      if (!kids.length) kids.push(el('p', { className: 'che', textContent: 'No forklift operators set up yet.' }));
    }
    const low = list.scrollHeight - list.scrollTop - list.clientHeight < 60, top = list.scrollTop;
    list.replaceChildren(...kids);
    list.scrollTop = op && low ? list.scrollHeight : top;
  }
  const bottom = () => { list.scrollTop = C.side === 'sup' && !C.op ? 0 : list.scrollHeight; };

  // ---- a new message arrives while the box is closed ----
  let audio = null;
  addEventListener('pointerdown', () => { try { audio = audio || new AudioContext(); if (audio.state === 'suspended') audio.resume(); } catch (e) {} }, true);
  function beep() {
    if (!audio || audio.state !== 'running') return;
    [0, 0.22].forEach((s, i) => {
      const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + s;
      o.frequency.value = i ? 1040 : 780; g.gain.setValueAtTime(0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + 0.2);
      o.connect(g).connect(audio.destination); o.start(t); o.stop(t + 0.2);
    });
  }
  function announce(m) {
    beep();
    const viewing = C.open && (C.side === 'op' || C.op === m.op_id);
    if (!C.open) {
      toast.replaceChildren(el('b', { textContent: (C.side === 'op' ? 'Supervisor · ' : 'Forklift · ') + m.by_name }), el('span', { textContent: m.text }));
      toast.onclick = () => open(m.op_id);
      toast.hidden = false;
    }
    // A desktop notice, so a supervisor working in another window still sees it (the page asks permission for these already).
    if (C.side === 'sup' && (document.hidden || !viewing) && 'Notification' in window && Notification.permission === 'granted') {
      try { const n = new Notification(m.by_name + ' (forklift)', { body: m.text.slice(0, 160), tag: 'chat-' + m.op_id }); n.onclick = () => { focus(); open(m.op_id); n.close(); }; } catch (e) {}
    }
  }

  // ---- talking to the server ----
  async function call(method, query, body) {
    const r = await fetch(API + query, { method, credentials: 'same-origin', cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body && JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || 'Server problem'), { status: r.status });
    return j;
  }
  let sending = false;
  async function send() {
    if (sending || !C.me) return;
    sending = true;
    try {
      for (let m; (m = C.out.find((x) => !x.fail));) {
        try {
          await call('POST', '', { me: C.me, id: m.id, text: m.text, written: m.written_at, about: m.about, to: m.op });
          m.done = true;
          await poll(); // fetch the saved copy before dropping ours, so the message never blinks out
          C.out = C.out.filter((x) => x !== m); saveOut();
        } catch (e) {
          if (m.done) { C.out = C.out.filter((x) => x !== m); saveOut(); return; }
          // 400 and 403: the server will never take it. Anything else (no signal, server down, signed out) is tried again.
          if (e.status === 400 || e.status === 403) { m.fail = 'Not sent: ' + e.message; saveOut(); } else { fail(e); return; }
        }
        draw();
      }
    } finally { sending = false; draw(); }
  }
  function fail(e) {
    C.offline = !e.status;
    C.err = e.status && e.status !== 401 && e.status !== 409 ? 'Chat can’t reach the server. Trying again…' : '';
  }
  let peopleAt = 0;
  async function poll() {
    const people = Date.now() - peopleAt > 60000;
    // Ask again for the last few too: two messages saved at the same moment can land out of order.
    const j = await call('GET', '?after=' + Math.max(0, C.last - 10) + (people ? '&people=1' : ''));
    C.offline = false; C.err = '';
    if (j.me && j.me !== C.me) {
      C.me = j.me; C.msgs.clear(); C.reads = {}; C.last = 0; C.loaded = false;
      try { C.out = JSON.parse(localStorage.getItem(qkey()) || '[]') || []; } catch (e) { C.out = []; }
    }
    if (C.side !== j.side) { C.side = j.side; C.op = null; }
    if (!j.side) return draw();
    if (j.people) { C.people = j.people; peopleAt = Date.now(); }
    const fresh = [];
    for (const m of j.messages) { if (!C.msgs.has(m.id)) fresh.push(m); C.msgs.set(m.id, m); C.last = Math.max(C.last, m.seq); }
    for (const r of j.reads) { const k = r.op_id + '/' + r.side; if (!(C.reads[k] && C.reads[k].seq > r.seq)) C.reads[k] = r; }
    const news = fresh.filter((m) => theirs(m) && m.seq > readTo(m.op_id, C.side));
    if (news.length) announce(news.at(-1));
    draw();
    markRead();
  }
  function markRead() {
    const op = C.side === 'op' ? C.me : C.op;
    if (!C.open || !op || document.hidden) return;
    const last = convo(op).filter(theirs).at(-1);
    if (!last || last.seq <= readTo(op, C.side)) return;
    C.reads[op + '/' + C.side] = { seq: last.seq };
    draw();
    call('POST', '', { me: C.me, read: last.seq, to: op }).catch(() => { delete C.reads[op + '/' + C.side]; });
  }
  let timer = null;
  async function tick() {
    clearTimeout(timer);
    try { await poll(); await send(); } catch (e) { fail(e); draw(); }
    clearTimeout(timer);
    timer = setTimeout(tick, C.side === null && !C.offline && !C.err ? 60000 : document.hidden ? 15000 : C.open ? 3000 : 6000);
  }

  // ---- buttons ----
  function open(op) {
    C.open = true; C.op = C.side === 'sup' ? op || null : null;
    fit(); draw(); bottom(); markRead(); tick();
  }
  btn.onclick = () => { if (C.open) { C.open = false; draw(); return; } const w = C.side === 'sup' ? ops().filter(unread) : []; open(w.length === 1 ? w[0] : null); };
  shut.onclick = () => { C.open = false; draw(); };
  back.onclick = () => { C.op = null; box.value = ''; draw(); bottom(); };
  form.onsubmit = (e) => {
    e.preventDefault();
    const text = box.value.trim(), op = C.side === 'op' ? C.me : C.op;
    if (!text || !op) return;
    let about = '';
    try { about = C.side === 'op' && window.obChatAbout ? window.obChatAbout() : ''; } catch (x) {}
    C.out.push({ id: uuid(), op, text, about, written_at: Date.now() });
    saveOut(); box.value = ''; draw(); bottom(); send();
  };
  // Enter sends on a computer. On a tablet keyboard it makes a new line and the Send button sends.
  box.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && matchMedia('(pointer:fine)').matches) { e.preventDefault(); form.requestSubmit(); } });
  // Keep the box above the tablet's on-screen keyboard.
  function fit() {
    if (inBar()) { panel.style.bottom = ''; return; }
    const v = window.visualViewport; if (!v) return;
    panel.style.setProperty('--chh', v.height + 'px');
    panel.style.bottom = Math.max(0, innerHeight - v.height - v.offsetTop) + 18 + 'px';
  }
  if (window.visualViewport) { visualViewport.addEventListener('resize', () => { fit(); if (C.open) bottom(); }); visualViewport.addEventListener('scroll', fit); }
  addEventListener('online', tick);
  addEventListener('offline', () => { C.offline = true; draw(); });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(); });
  addEventListener('obme', tick); // someone else signed in, or their role changed
  window.obChatBusy = () => !!box.value.trim(); // don't reload for an update while a message is half typed
  tick();
})();
