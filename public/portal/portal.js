// Driver portal: truck bookings, dispatch timeline, drivers & trucks, and the drivers' phone app.
// Built from Tom's truck booking design (a Claude artifact), with live shared data from /api/trucks.
//   /portal  office screens (needs the yard board sign in)
//   /driver  the drivers' phone app (name + PIN, sees only their own jobs)
(function () {
'use strict';
const DRIVER = location.pathname.replace(/\/+$/, '') === '/driver';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = n => String(n).padStart(2, '0');
const TZ = 'Australia/Sydney';
const sydIso = d => d.toLocaleDateString('en-CA', { timeZone: TZ });
const dayIso = n => sydIso(new Date(Date.now() + n * 86400000));
const today = () => dayIso(0);
const au = s => { if (!s) return ''; const [y, m, d] = s.split('-'); return d + '/' + m + '/' + y; };
const longDay = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'long' });
const nowHM = () => new Date().toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
const toMin = t => { const [h, m] = String(t).split(':'); return +h * 60 + +m; };
const fromMin = m => pad(Math.floor(m / 60) % 24) + ':' + pad(m % 60);
const toast = m => { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(t._t); t._t = setTimeout(() => t.classList.remove('on'), 2800); };

const ST = { booked: ['Booked', 's-booked', '--booked'], alloc: ['Allocated', 's-alloc', '--alloc'], acc: ['Driver accepted', 's-acc', '--acc'], prog: ['In progress', 's-prog', '--prog'], site: ['On site', 's-site', '--site'], late: ['Delayed', 's-late', '--late'], done: ['Completed', 's-done', '--done'], canc: ['Cancelled', 's-canc', '--booked'] };
const pill = s => `<span class="pill ${(ST[s] || ST.booked)[1]}">${(ST[s] || ST.booked)[0]}</span>`;
const STEPS = ['Job started', 'Departed depot', 'Arrived at site', 'Loading', 'Depart site', 'En route to delivery', 'Delivered'];
const TI = { Loading: '#3d9e4c', Unloading: '#d9a03a' };
const tag = t => `<span class="tag" style="color:${TI[t] || '#aaa'}"><svg width="18" height="14" viewBox="0 0 26 18"><rect x="0" y="1" width="16" height="12" rx="2" fill="currentColor"/><path d="M16 5h5l4 4v4h-9z" fill="currentColor" opacity=".8"/><circle cx="5" cy="15" r="2.4" fill="currentColor"/><circle cx="20" cy="15" r="2.4" fill="currentColor"/></svg>${esc(t)}</span>`;
const ini = n => String(n || '?').split(' ').filter(Boolean).map(w => w[0]).join('').slice(0, 2).toUpperCase();

// ---------- data ----------
let B = [];      // jobs
let DRV = [];    // drivers (office) {id,name,truck,trailers,phone,active,hasPin}
let L = { trucks: [], trailers: [], customers: [], locations: [], companies: [] };
let ME = null;   // office: {name}; driver: {id,name,truck,trailers}
let since = null, busy = 0;
const COS = () => (L.companies && L.companies.length ? L.companies : ["O'Brien Logistics", "O'Brien Transport"]);
const drvById = id => DRV.find(d => d.id === id);
const dname = id => (drvById(id) || {}).name || '';

function status(msg, bad) { const s = $('#stat'); s.textContent = msg || ''; s.classList.toggle('bad', !!bad); }

async function api(method, url, body) {
  let r;
  try {
    r = await fetch(url, { method, credentials: 'same-origin', cache: 'no-store', headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
  } catch (e) { status('No signal', true); throw new Error('No signal. Try again when you have reception.'); }
  if (r.status === 401 && !DRIVER) { location.href = '/?next=' + encodeURIComponent('/portal' + location.hash); throw new Error('Please sign in.'); }
  const j = await r.json().catch(() => ({}));
  if (r.status === 403 && j.error === 'no-portal' && !DRIVER) { location.href = '/dock'; throw new Error('No access to the Driver portal.'); }
  if (!r.ok) { const e = new Error(j.error || 'Server problem (' + r.status + ')'); e.status = r.status; throw e; }
  status('');
  return j;
}
async function upload(blob) {
  const r = await fetch('/api/dock/files', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || 'Upload failed');
  return j.url;
}
function putJob(j) { const i = B.findIndex(x => x.id === j.id); if (i < 0) B.push(j); else B[i] = j; }

// Office: load everything, then every few seconds only what changed.
async function load() {
  const j = await api('GET', '/api/trucks' + (since ? '?since=' + encodeURIComponent(since) : ''));
  if (j.delta) {
    const keep = new Set(j.ids);
    B = B.filter(b => keep.has(b.id));
    j.jobs.forEach(putJob);
  } else B = j.jobs;
  DRV = j.drivers || [];
  if (j.lists) L = Object.assign({ trucks: [], trailers: [], customers: [], locations: [], companies: [] }, j.lists);
  since = j.at;
  if (!ME) { ME = j.me; $('#meName').textContent = ME.name; $('#coWho').textContent = ME.name; }
  return j.delta ? j.jobs.length > 0 || true : true;
}
function redraw() {
  const v = view();
  if (v === 'bookings') drawTable();
  if (v === 'timeline') { const tl = $('#tl'), sl = tl.scrollLeft, st = tl.scrollTop; drawTL(); tl.scrollLeft = sl; tl.scrollTop = st; }
  if (v === 'driver' && scr !== 'pod') drawPhone();
  if (v === 'fleet' && !$('section[data-v=fleet]').contains(document.activeElement)) drawFleet();
}
function poll() {
  const next = () => setTimeout(poll, document.hidden ? 20000 : 5000);
  if (busy) return next();
  (DRIVER ? loadDriver() : load()).then(() => { if (!busy) DRIVER ? (scr === 'list' && drawPhone()) : redraw(); }, () => {}).then(next);
}

// ---------- routing ----------
const views = DRIVER ? ['driver'] : ['bookings', 'routing', 'timeline', 'driver', 'fleet'];
const view = () => { const v = location.hash.slice(1); return views.includes(v) ? v : views[0]; };
function route() {
  const v = view();
  document.querySelectorAll('section[data-v]').forEach(s => s.classList.toggle('on', s.dataset.v === v));
  document.querySelectorAll('nav a').forEach(a => a.toggleAttribute('aria-current', a.getAttribute('href') === '#' + v));
  if (v === 'routing' && !cur) { location.replace('#bookings'); return; }
  if (v === 'bookings') drawTable();
  if (v === 'timeline') drawTL(true);
  if (v === 'driver') drawPhone();
  if (v === 'fleet') drawFleet();
  window.scrollTo(0, 0);
}

// ---------- bookings ----------
let fil = 'all', page = 1, per = 25, sortK = 1;
const SORTS = [['Job', (a, b) => a.job - b.job], ['Start time', (a, b) => ((a.date || '9') + (a.start || '99')).localeCompare((b.date || '9') + (b.start || '99'))], ['Status', (a, b) => (ST[a.st] || ST.booked)[0].localeCompare((ST[b.st] || ST.booked)[0])]];
let company = localStorage.getItem('ob-portal-co') || '';
function drawCo() {
  const cs = COS(); if (!cs.includes(company)) company = cs[0];
  $('#co').innerHTML = cs.map(c => `<option${c === company ? ' selected' : ''}>${esc(c)}</option>`).join('');
  $('#coName').textContent = company; $('#coAv').textContent = ini(company.replace(/'/g, ''));
}
const inCo = b => !b.co || b.co === company;
function inDay(b) {
  const dd = $('#day').value;
  if (dd === 'all') return true;
  if (!b.date) return true; // not scheduled yet: always shown so it isn't forgotten
  if (dd === 'today') return b.date === today();
  if (dd === 'tomorrow') return b.date === dayIso(1);
  return b.date >= today() && b.date <= dayIso(6);
}
function drawChips(rows) {
  const c = { all: rows.length }; rows.forEach(b => c[b.st] = (c[b.st] || 0) + 1);
  $('#chips').innerHTML = ['all', ...Object.keys(ST)].filter(k => c[k] || k === fil).map(k => `<button data-f="${k}" aria-pressed="${fil === k}">${k === 'all' ? 'All' : ST[k][0]} · ${c[k] || 0}</button>`).join('');
}
function drawTable() {
  drawCo();
  const q = $('#q').value.trim().toLowerCase(), qf = $('#qf').value;
  const hay = b => ({ job: String(b.job), cust: b.cust, drv: dname(b.drv) }[qf] ?? [b.job, b.cust, b.loc, b.tr, dname(b.drv)].join(' ')).toLowerCase();
  const base = B.filter(b => inCo(b) && inDay(b) && (!q || hay(b).includes(q)));
  const rows = base.filter(b => fil === 'all' || b.st === fil).sort(SORTS[sortK][1]);
  const pages = Math.max(1, Math.ceil(rows.length / per)); page = Math.min(page, pages); const st = (page - 1) * per, vis = rows.slice(st, st + per);
  $('#bCount').textContent = base.length;
  $('#bt tbody').innerHTML = vis.length ? vis.map(b => { const d = drvById(b.drv); return `<tr data-j="${esc(b.id)}"><td><b>${b.job}</b></td><td>${pill(b.st)}</td><td class="t2">${b.start || b.date ? au(b.date) + '<br>' + esc(b.start || '') : '–'}</td><td>${d ? `<span class="drv"><span class="av">${esc(ini(d.name))}</span>${esc(d.name)}</span>` : '–'}</td><td class="t2"><b>${d && d.truck ? esc(d.truck) : '–'}</b></td><td>${tag(b.task)}</td><td class="t2">${esc(b.cust) || '–'}</td><td class="t2">${esc(b.tr) || '–'}</td><td class="t2">${esc(b.loc) || '–'}</td><td class="t2">${(b.plt || []).map(esc).join(' / ')}</td><td><span class="acts"><button class="ab" data-a="view" aria-label="Open job ${b.job}"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg></button><button class="ab" data-a="copy" aria-label="Copy job ${b.job} to a new booking" title="Copy to a new booking">⧉</button></span></td></tr>`; }).join('')
    : `<tr><td colspan="11" class="empty">${B.length ? 'No bookings match.' : 'No bookings yet. Tap New booking to add one.'}</td></tr>`;
  $('#showing').textContent = rows.length ? `Showing ${st + 1} to ${st + vis.length} of ${rows.length} bookings` : 'No bookings';
  $('#pg').innerHTML = `<button data-p="${page - 1}" ${page < 2 ? 'disabled' : ''} aria-label="Previous page">‹</button>` + Array.from({ length: pages }, (_, i) => `<button data-p="${i + 1}" aria-current="${i + 1 === page}">${i + 1}</button>`).join('') + `<button data-p="${page + 1}" ${page >= pages ? 'disabled' : ''} aria-label="Next page">›</button>`;
  drawChips(base);
}

// ---------- routing form ----------
let cur = null, isNew = false;
const opt = (arr, sel) => arr.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(sel) ? ' selected' : ''}>${esc(l)}</option>`).join('');
const withCur = (list, v) => (v && !list.includes(v) ? [...list, v] : list);
function openForm(b, copy) {
  isNew = !b || !!copy;
  const blank = { job: 'New', st: 'booked', date: today(), start: '', dur: 90, drv: '', task: 'Loading', cust: '', loc: '', plt: ['0', '0', '0'], tr: '', notes: '', docs: [], hist: [], steps: [], pod: null, co: company, created: '' };
  cur = isNew ? Object.assign({}, blank, copy ? { task: b.task, cust: b.cust, loc: b.loc, plt: (b.plt || []).slice(), dur: b.dur, notes: b.notes, co: b.co || company, drv: b.drv, tr: b.tr, start: b.start } : {}) : JSON.parse(JSON.stringify(b));
  $('#fJob').textContent = cur.job; $('#fStat').innerHTML = pill(cur.st); $('#fCreated').textContent = cur.created || 'Not saved yet';
  $('#fCo').innerHTML = opt(withCur(COS(), cur.co).map(c => [c, c]), cur.co || company);
  document.querySelectorAll('[name=task]').forEach(r => r.checked = r.value === cur.task);
  $('#fCust').innerHTML = opt([['', 'Select customer'], ...withCur(L.customers, cur.cust).map(c => [c, c])], cur.cust);
  $('#fLoc').innerHTML = opt([['', 'Select location'], ...withCur(L.locations, cur.loc).map(c => [c, c])], cur.loc);
  const ds = DRV.filter(d => d.active || d.id === cur.drv);
  $('#fDrv').innerHTML = opt([['', 'Unallocated'], ...ds.map(d => [d.id, d.name + (d.truck ? ' · ' + d.truck : '')])], cur.drv);
  $('#trList').innerHTML = L.trailers.map(t => `<option value="${esc(t)}">`).join('');
  ['p1', 'p2', 'p3'].forEach((id, i) => $('#' + id).value = (cur.plt || [])[i] || 0);
  $('#fTr').value = cur.tr || ''; $('#fDur').value = String(cur.dur || 90); if (!$('#fDur').value) $('#fDur').value = '90';
  $('#fSd').value = cur.date || ''; $('#fSt').value = cur.start || ''; $('#fNotes').value = cur.notes || '';
  endTime();
  $('#fHist').innerHTML = (cur.hist || []).slice().reverse().map(h => `<li><small>${esc(h[0])}</small><b>${esc(h[1])}</b><small>${esc(h[2])}</small></li>`).join('') || '<li><small>Nothing yet</small></li>';
  $('#rfKill').hidden = isNew || cur.st === 'done';
  $('#rfKill').textContent = cur.st === 'canc' ? 'Reopen job' : 'Cancel job';
  drawDocs(); drawPod();
  location.hash = 'routing';
}
function endTime() { const s = $('#fSt').value; $('#fEnd').value = s ? fromMin(toMin(s) + (+$('#fDur').value || 90)) : ''; }
$('#fSt').addEventListener('input', endTime); $('#fDur').addEventListener('change', endTime);
$('#fDrv').addEventListener('change', e => { const d = drvById(e.target.value); if (d && d.trailers && !$('#fTr').value) $('#fTr').value = d.trailers; });
function drawDocs() {
  const docs = cur.docs || [];
  $('#fDocs').innerHTML = docs.length ? docs.map(d => `<div class="doc"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 2h9l5 5v15H6z"/><path d="M14 2v6h6"/></svg><span><a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.name)}</a><br><small style="color:var(--mut)">${esc(d.at || '')}</small></span></div>`).join('') : '<p style="color:var(--mut);font-size:13px;margin:0">No documents yet.</p>';
}
function drawPod() {
  const p = cur.pod; $('#fPodC').hidden = !p;
  if (!p) return;
  $('#fPod').innerHTML = `<p style="margin:0">Signed by <b>${esc(p.name)}</b> <small style="color:var(--mut)">${esc(p.at || '')}</small></p>${p.noPhoto ? '<p style="margin:4px 0 0;color:var(--mut)">Driver skipped the photo</p>' : ''}<div class="podv">${p.sig ? `<a href="${esc(p.sig)}" target="_blank"><img src="${esc(p.sig)}" alt="Signature"></a>` : ''}${(p.photos || []).map(u => `<a href="${esc(u)}" target="_blank"><img src="${esc(u)}" alt="Delivery photo"></a>`).join('')}</div>`;
}
$('#fFile').addEventListener('change', async e => {
  const files = [...e.target.files]; e.target.value = '';
  for (const f of files) {
    try { toast('Uploading ' + f.name + '…'); const url = await upload(f); cur.docs = [...(cur.docs || []), { name: f.name, url, at: au(today()) }]; drawDocs(); toast('Document attached. Save to keep it.'); }
    catch (err) { toast(err.message); }
  }
});
const leave = () => { cur = null; location.hash = 'bookings'; };
$('#rfBack').onclick = leave; $('#rfCancel').onclick = leave;
async function save(patch, alloc) {
  busy++;
  try {
    const j = isNew ? await api('POST', '/api/trucks', { op: 'create', data: patch, alloc }) : await api('POST', '/api/trucks', { op: 'patch', id: cur.id, data: patch, alloc });
    putJob(j.job); return j.job;
  } finally { busy--; }
}
$('#rf').addEventListener('submit', async e => {
  e.preventDefault();
  const alloc = !!(e.submitter && e.submitter.value === 'alloc');
  if (alloc && !$('#fDrv').value) { toast('Pick a driver to allocate this job'); return; }
  const patch = { task: (document.querySelector('[name=task]:checked') || {}).value || 'Loading', cust: $('#fCust').value, loc: $('#fLoc').value, plt: ['p1', 'p2', 'p3'].map(i => $('#' + i).value || '0'), drv: $('#fDrv').value, tr: $('#fTr').value.trim(), dur: +$('#fDur').value || 90, date: $('#fSd').value, start: $('#fSt').value, notes: $('#fNotes').value, co: $('#fCo').value, docs: cur.docs || [] };
  document.querySelectorAll('#rf [type=submit]').forEach(b => b.disabled = true);
  try {
    const j = await save(patch, alloc);
    toast(alloc ? `Job ${j.job} saved and allocated to ${dname(j.drv)}` : `Job ${j.job} saved`);
    leave();
  } catch (err) { toast(err.message); }
  finally { document.querySelectorAll('#rf [type=submit]').forEach(b => b.disabled = false); }
});
$('#rfKill').onclick = async () => {
  const reopen = cur.st === 'canc';
  try { const j = await save({ st: reopen ? (cur.drv ? 'alloc' : 'booked') : 'canc' }); toast(`Job ${j.job} ${reopen ? 'reopened' : 'cancelled'}`); leave(); } catch (err) { toast(err.message); }
};
$('#newB').onclick = () => openForm(null);

$('#day').addEventListener('change', e => $('#dayL').textContent = e.target.selectedOptions[0].text);
const re = () => { page = 1; drawTable(); };
['#q', '#qf', '#day'].forEach(id => $(id).addEventListener(id === '#q' ? 'input' : 'change', re));
$('#qBtn').onclick = re;
$('#rpp').onchange = e => { per = +e.target.value; re(); };
$('#pg').addEventListener('click', e => { const b = e.target.closest('button'); if (!b || b.disabled) return; page = +b.dataset.p; drawTable(); });
$('#fBtn').onclick = e => { const c = $('#chips'); c.hidden = !c.hidden; e.currentTarget.setAttribute('aria-pressed', !c.hidden); };
$('#sBtn').onclick = () => { sortK = (sortK + 1) % SORTS.length; $('#sLbl').textContent = 'Sort: ' + SORTS[sortK][0]; re(); };
$('#rfr').onclick = () => load().then(() => { drawTable(); toast('Bookings refreshed'); }, err => toast(err.message));
$('#co').onchange = e => { company = e.target.value; localStorage.setItem('ob-portal-co', company); re(); };
$('#chips').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; fil = b.dataset.f; re(); });
$('#bt').addEventListener('click', e => {
  const r = e.target.closest('tr[data-j]'); if (!r) return; const bk = B.find(b => b.id === r.dataset.j); if (!bk) return;
  openForm(bk, !!e.target.closest('[data-a=copy]'));
});

// ---------- trucks and trailers for the day ----------
const WHAT = { truck: 'Truck', trailers: 'Trailers' };
function pick(d, f, cls) {
  const list = withCur(f === 'truck' ? L.trucks : L.trailers, d[f]);
  return `<select class="trk ${cls || ''}" data-d="${esc(d.id)}" data-f="${f}" aria-label="${WHAT[f]} for ${esc(d.name)} today"><option value="">${f === 'truck' ? 'No truck' : 'No trailers'}</option>${list.map(t => { const o = DRV.find(x => x[f] === t && x.id !== d.id); return `<option value="${esc(t)}"${d[f] === t ? ' selected' : ''}>${f === 'trailers' ? 'Trl ' : ''}${esc(t)}${o ? ' · ' + esc(o.name.split(' ')[0]) : ''}</option>`; }).join('')}</select>`;
}
async function setAsset(id, f, v) {
  const d = drvById(id); const other = v && DRV.find(x => x[f] === v && x.id !== id);
  busy++;
  try {
    const j = await api('POST', '/api/trucks', { op: 'driver', data: { id, [f]: v } });
    DRV = j.drivers;
    toast(`${d.name} has ${f === 'trailers' ? 'trailers ' : ''}${v || 'none'} today` + (other ? `. ${other.name} moved to ${d[f] || 'none'}` : ''));
  } catch (err) { toast(err.message); } finally { busy--; }
  redraw();
}
document.addEventListener('change', e => { const t = e.target.closest('.trk'); if (!t || DRIVER) return; setAsset(t.dataset.d, t.dataset.f, t.value); });

// ---------- timeline ----------
let off = 0;
function drawTL(scroll) {
  const day = dayIso(off); $('#tlDay').textContent = longDay(day); $('#tToday').setAttribute('aria-pressed', off === 0);
  const q = $('#tq').value.trim().toLowerCase(); const nm = toMin(nowHM());
  const ds = DRV.filter(d => d.active || B.some(b => b.drv === d.id && b.date === day));
  let h = `<div class="grid" id="grid"><div class="gh"><div class="nm"><small>Driver</small></div><div class="hrs">${Array.from({ length: 24 }, (_, i) => `<div>${pad(i)}:00</div>`).join('')}</div></div>`;
  if (!ds.length) h += `<p class="empty" style="position:sticky;left:0;width:min(100%,90vw)">No drivers yet. Add them in Drivers &amp; trucks.</p>`;
  ds.forEach(d => {
    h += `<div class="gr"><div class="nm"><b title="${esc(d.name)}">${esc(d.name)}</b>${pick(d, 'truck')}</div><div class="lane">`;
    B.filter(b => b.drv === d.id && b.start && b.date === day && b.st !== 'canc').forEach(b => {
      const s = toMin(b.start), w = b.dur || 90; const dim = q && !(String(b.job) + b.cust).toLowerCase().includes(q);
      h += `<button class="blk" data-j="${esc(b.id)}" style="left:calc(${s / 60}*var(--hw));width:calc(${w / 60}*var(--hw) - 3px);background:var(${(ST[b.st] || ST.booked)[2]});${dim ? 'opacity:.25' : ''}${b.st === 'acc' ? ';color:#2a1d05' : ''}"><b>${b.job}</b><span>${esc(b.cust)}</span><span>${b.start} – ${fromMin(s + w)}</span><span>${b.tr ? 'Trl ' + esc(b.tr) : ''}</span></button>`;
    });
    h += `</div></div>`;
  });
  if (off === 0) h += `<div class="now" style="left:calc(var(--nmw) + ${nm / 60}*var(--hw))"><em>${nowHM()}</em></div>`;
  h += '</div>'; const tl = $('#tl'); tl.innerHTML = h; const g = $('#grid'); g.style.setProperty('--nmw', getComputedStyle(g.querySelector('.nm')).width);
  if (scroll) {
    // Start at the day's first job (or now, or 7am), so nothing is cut off on the left.
    const hw = parseFloat(getComputedStyle(g).getPropertyValue('--hw')) || 72;
    const starts = B.filter(b => b.date === day && b.start && b.st !== 'canc').map(b => toMin(b.start));
    const from = starts.length ? Math.min(...starts) - 30 : off === 0 ? nm - 90 : 420;
    tl.scrollLeft = Math.max(0, (from / 60) * hw);
  }
}
$('#tl').addEventListener('click', e => { const b = e.target.closest('.blk'); if (b) openForm(B.find(x => x.id === b.dataset.j)); });
$('#tPrev').onclick = () => { off--; drawTL(true); }; $('#tNext').onclick = () => { off++; drawTL(true); }; $('#tToday').onclick = () => { off = 0; drawTL(true); };
$('#tq').addEventListener('input', () => drawTL());
$('#lgd').innerHTML = Object.keys(ST).filter(k => k !== 'canc').map(k => `<span><i style="background:var(${ST[k][2]})"></i>${ST[k][0]}</span>`).join('');
addEventListener('resize', () => { if (view() === 'timeline') drawTL(); });

// ---------- drivers & trucks ----------
function drawFleet() {
  const row = d => `<tr data-id="${esc(d.id || '')}"><td><input class="in" data-k="name" value="${esc(d.name || '')}" placeholder="${d.id ? '' : 'New driver name'}" aria-label="Name"></td><td><input class="in" data-k="phone" value="${esc(d.phone || '')}" inputmode="tel" aria-label="Mobile"></td>
   <td>${d.id ? pick(d, 'truck') : '–'}</td><td>${d.id ? pick(d, 'trailers') : '–'}</td>
   <td><input class="in" data-k="pin" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" placeholder="${d.hasPin ? '•••• (set)' : 'Set 4 numbers'}" aria-label="PIN" autocomplete="off"></td>
   <td class="c">${d.id ? `<input type="checkbox" data-k="active"${d.active ? ' checked' : ''} aria-label="Active">` : ''}</td>
   <td style="white-space:nowrap"><button class="btn${d.id ? '' : ' pri'}" data-a="save">${d.id ? 'Save' : 'Add driver'}</button>${d.id ? ` <button class="btn ic red" data-a="del" aria-label="Remove ${esc(d.name)}" title="Remove driver">✕</button>` : ''}</td></tr>`;
  $('#dt tbody').innerHTML = DRV.map(row).join('') + row({});
  $('#lTrucks').value = L.trucks.join('\n'); $('#lTrailers').value = L.trailers.join('\n'); $('#lCust').value = L.customers.join('\n'); $('#lLoc').value = L.locations.join('\n'); $('#lCo').value = COS().join('\n');
}
$('#dt').addEventListener('click', async e => {
  const btn = e.target.closest('[data-a]'); if (!btn) return; const tr = btn.closest('tr'); const id = tr.dataset.id;
  const val = k => { const el = tr.querySelector(`[data-k=${k}]`); return el ? (el.type === 'checkbox' ? el.checked : el.value.trim()) : undefined; };
  busy++;
  try {
    if (btn.dataset.a === 'del') {
      const d = drvById(id); if (B.some(b => b.drv === id && b.st !== 'done' && b.st !== 'canc')) { toast(`${d.name} still has jobs. Untick Active instead, or move the jobs first.`); return; }
      const j = await api('POST', '/api/trucks', { op: 'deldriver', id }); DRV = j.drivers; toast(`${d.name} removed`);
    } else {
      const pin = val('pin');
      if (pin && !/^\d{4}$/.test(pin)) { toast('The PIN must be 4 numbers'); return; }
      if (!id && !val('name')) { toast('Type the driver\'s name first'); return; }
      if (!id && !pin) { toast('Give the new driver a 4 number PIN for the phone app'); return; }
      const data = { name: val('name'), phone: val('phone'), pin };
      if (id) { data.id = id; data.active = val('active'); }
      const j = await api('POST', '/api/trucks', { op: 'driver', data }); DRV = j.drivers; toast(`${j.driver.name} saved`);
    }
    drawFleet();
  } catch (err) { toast(err.message); } finally { busy--; }
});
$('#lSave').onclick = async () => {
  const lines = id => $(id).value.split('\n').map(s => s.trim()).filter(Boolean);
  busy++;
  try { const j = await api('POST', '/api/trucks', { op: 'lists', data: { trucks: lines('#lTrucks'), trailers: lines('#lTrailers'), customers: lines('#lCust'), locations: lines('#lLoc'), companies: lines('#lCo') } }); L = j.lists; drawFleet(); toast('Lists saved'); }
  catch (err) { toast(err.message); } finally { busy--; }
};

// ---------- driver app (office preview, and the drivers' own phones) ----------
let me = '', scr = 'list', pj = null, photos = [], noPhoto = false, signed = false, drvNames = [], dSigned = false;
const back = `<button class="bk" data-go="back" aria-label="Back"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M19 12H5m6-6-6 6 6 6"/></svg></button>`;
const kv = (k, v) => `<div class="kv"><small>${k}</small><div>${v}</div></div>`;
const stepLbl = (b, k) => (k === 3 ? b.task || STEPS[3] : STEPS[k]);
function myJobs() {
  const from = dayIso(-1), to = dayIso(1);
  return B.filter(b => (DRIVER || b.drv === me) && b.start && b.st !== 'canc' && b.date >= from && b.date <= to).sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
}
function meDriver() { return DRIVER ? ME : drvById(me); }
function drawPhone() {
  $('#clk').textContent = nowHM(); const s = $('#scr'); let h = '';
  if (!DRIVER) {
    const ds = DRV.filter(d => d.active); if (!ds.some(d => d.id === me)) me = (ds[0] || {}).id || '';
    $('#asDrv').innerHTML = ds.length ? ds.map(d => `<option value="${esc(d.id)}"${d.id === me ? ' selected' : ''}>${esc(d.name)}</option>`).join('') : '<option>No drivers yet</option>';
  }
  if (DRIVER && !dSigned) {
    h = `<div class="lgn"><svg width="44" height="44"><use href="#ring"/></svg><h3>Driver sign in</h3><p>Pick your name and type your 4 number PIN.</p>
     <select class="in" id="lgName"><option value="">Your name</option>${drvNames.map(d => `<option value="${esc(d.id)}"${d.id === localStorage.getItem('ob-drv-id') ? ' selected' : ''}>${esc(d.name)}</option>`).join('')}</select>
     <input class="in pinb" id="lgPin" type="password" inputmode="numeric" maxlength="4" autocomplete="off" placeholder="PIN" aria-label="PIN">
     <button class="btn pri" data-go="login" style="min-height:52px">Sign in</button><p id="lgErr" style="color:#ff9a9a"></p></div>`;
    s.innerHTML = h; return;
  }
  const md = meDriver();
  if (!md) { s.innerHTML = '<p class="empty">Add drivers in Drivers &amp; trucks to see their phone app here.</p>'; return; }
  if (scr === 'list') {
    const js = myJobs(); const t = today();
    h = `<div class="ph brand"><svg width="26" height="26"><use href="#ring"/></svg><span class="wm" style="font-size:16px;flex:1"><b>O’Brien</b> <span>Logistics</span></span></div>
    <h3 style="margin:4px 0 0;font-size:20px">${new Date().getHours()>=5&&new Date().getHours()<12?'Good morning':new Date().getHours()>=12&&new Date().getHours()<17?'Good afternoon':'Good evening'}, ${esc(md.name.split(' ')[0])}</h3><p style="margin:0 0 10px;color:var(--mut);font-size:13px">${longDay(t)} · ${js.filter(b => b.date === t).length} jobs today</p>
    <div class="kv" style="margin-bottom:10px"><small>My truck today</small><div>${esc(md.truck || 'Not set')}${md.trailers ? ' · Trl ' + esc(md.trailers) : ''}</div></div>` +
      (js.length ? js.map(b => `<button class="job" data-open="${esc(b.id)}"><div class="top"><div><strong>${b.job}</strong><div class="c">${esc(b.cust)}</div></div>${pill(b.st)}</div><div class="g"><span>${b.date === t ? 'Today' : b.date < t ? 'Yesterday' : 'Tomorrow'} ${esc(b.start)}</span><span>${esc(b.loc)}</span><span>${esc(b.task)}</span><span>${(b.plt || []).map(esc).join(' / ')} PLT</span></div></button>`).join('') : '<p class="empty">No jobs right now.</p>');
  } else if (scr === 'detail') {
    const b = pj; const started = (b.steps || []).length > 0;
    h = `<div class="ph">${back}<h3>Job details</h3><span style="width:40px"></span></div><div style="display:flex;justify-content:space-between;align-items:center"><div><small style="color:var(--mut)">Job #</small><div style="font-size:26px;font-weight:700">${b.job}</div></div>${pill(b.st)}</div>` +
      kv('Task', esc(b.task)) + kv('Customer', esc(b.cust)) + kv('Start time', au(b.date) + ' ' + esc(b.start)) + kv('Location', esc(b.loc)) + kv('Pallets', (b.plt || []).map(esc).join(' / ')) + kv('Truck', esc(md.truck || '–')) + kv('Trailers', esc(b.tr || '–')) + (b.notes ? kv('Notes', `<span style="font-weight:400;white-space:pre-wrap">${esc(b.notes)}</span>`) : '') +
      `<div class="cta">${b.st === 'done' ? '<button class="btn" data-go="steps">View job history</button>' : started ? '<button class="btn pri" data-go="steps">Continue job</button>' : '<button class="btn pri" data-go="start">Start job</button>'}</div>`;
  } else if (scr === 'steps') {
    const b = pj; const st = b.steps || []; const n = st.length;
    h = `<div class="ph">${back}<h3>Job #${b.job}</h3><span style="width:40px"></span></div><div style="text-align:center;margin-bottom:8px">${pill(b.st)}</div><ol class="steps">` +
      STEPS.map((_, k) => `<li class="${k < n ? 'd' : k === n ? 'c' : ''}"><span class="dot">${k < n ? '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="3"><path d="m5 12 5 5 9-10"/></svg>' : ''}</span><span class="tx">${esc(stepLbl(b, k))}${k === n && b.st !== 'done' ? '<small>Next</small>' : ''}</span><time>${esc(st[k] || '')}</time></li>`).join('') + '</ol>' +
      `<div class="cta">${b.st === 'done' ? '<p style="text-align:center;color:var(--mut)">Delivered and signed for by ' + esc((b.pod && b.pod.name) || 'receiver') + '</p>' : n >= STEPS.length ? '<button class="btn pri" data-go="pod">Proof of delivery</button>' : `<button class="btn pri" data-go="step">Add update: ${esc(stepLbl(b, n))}</button>`}</div>`;
  } else if (scr === 'pod') {
    h = `<div class="ph">${back}<h3>Proof of delivery<br><small style="color:var(--mut);font-weight:400">Job #${pj.job}</small></h3><span style="width:40px"></span></div>
    <h2>Upload photos</h2><div class="pics">${photos.map(u => `<img src="${esc(u)}" alt="Delivery photo">`).join('')}${photos.length < 6 ? '<label aria-label="Add photo">+<input type="file" accept="image/*" multiple id="ph"></label>' : ''}</div>${photos.length ? '' : `<button class="btn" data-go="skipph" style="margin-top:8px"${noPhoto ? ' disabled' : ''}>${noPhoto ? 'Photo skipped' : 'Skip photo'}</button>`}
    <div style="display:flex;justify-content:space-between;margin-top:16px"><h2>Signature</h2><button class="bk" style="width:auto;color:var(--blue);font-size:14px" data-go="clear">Clear</button></div><canvas class="sig" id="sig"></canvas>
    <label class="l" for="rname">Receiver name</label><input class="in" id="rname" placeholder="e.g. John Smith">
    <div class="cta"><button class="btn" style="background:var(--prog);border-color:var(--prog);color:#fff" data-go="complete">Complete job</button></div>`;
  }
  const keep = s.scrollTop; s.innerHTML = h; s.scrollTop = scr === 'list' ? keep : 0; if (scr === 'pod') sigInit();
}
function sigInit() {
  const c = $('#sig'); const r = c.getBoundingClientRect(); const k = devicePixelRatio || 1; c.width = r.width * k; c.height = r.height * k; const x = c.getContext('2d'); x.scale(k, k); x.lineWidth = 2.4; x.lineCap = 'round'; x.strokeStyle = '#111'; signed = false; let dn = false;
  const p = e => { const b = c.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top]; };
  c.onpointerdown = e => { dn = true; c.setPointerCapture(e.pointerId); x.beginPath(); x.moveTo(...p(e)); }; c.onpointermove = e => { if (!dn) return; x.lineTo(...p(e)); x.stroke(); signed = true; }; c.onpointerup = () => dn = false;
}
async function act(action, pod) {
  busy++;
  try {
    const j = DRIVER ? await api('POST', '/api/trucks/driver', { op: 'act', id: pj.id, action, pod }) : await api('POST', '/api/trucks', { op: 'act', id: pj.id, action, pod });
    pj = Object.assign({}, pj, j.job); putJob(pj); return true;
  } catch (err) {
    if (err.status === 401 && DRIVER) { dSigned = false; drawPhone(); }
    toast(err.message); return false;
  } finally { busy--; }
}
$('#asDrv').onchange = e => { me = e.target.value; scr = 'list'; drawPhone(); };
$('#scr').addEventListener('click', async e => {
  const o = e.target.closest('[data-open]'); if (o) { pj = B.find(b => b.id === o.dataset.open); scr = 'detail'; photos = []; noPhoto = false; return drawPhone(); }
  const g = e.target.closest('[data-go]'); if (!g || g.disabled) return; const a = g.dataset.go;
  if (a === 'login') return login();
  if (a === 'back') scr = { detail: 'list', steps: 'detail', pod: 'steps' }[scr] || 'list';
  else if (a === 'start') { g.disabled = true; if (await act('start')) { scr = 'steps'; toast('Job started at ' + nowHM()); } }
  else if (a === 'steps') scr = 'steps';
  else if (a === 'step') { g.disabled = true; await act('step'); }
  else if (a === 'pod') scr = 'pod';
  else if (a === 'skipph') { noPhoto = true; g.disabled = true; g.textContent = 'Photo skipped'; return; } // no redraw: it would clear the signature
  else if (a === 'clear') return sigInit();
  else if (a === 'complete') {
    const nm = $('#rname').value.trim(); if (!signed || !nm) { toast('Add a signature and receiver name first'); return; }
    g.disabled = true; g.textContent = 'Saving…';
    try {
      const blob = await new Promise(ok => $('#sig').toBlob(ok, 'image/png'));
      const sig = await upload(blob);
      if (!(await act('complete', { name: nm, sig, photos, noPhoto: noPhoto && !photos.length }))) { g.disabled = false; g.textContent = 'Complete job'; return; }
      toast(`Job ${pj.job} completed`); scr = 'list';
    } catch (err) { toast(err.message); g.disabled = false; g.textContent = 'Complete job'; return; }
  }
  drawPhone();
});
$('#scr').addEventListener('change', async e => {
  if (e.target.id !== 'ph') return; const files = [...e.target.files].slice(0, 6 - photos.length); e.target.value = '';
  for (const f of files) { try { toast('Uploading photo…'); photos.push(await upload(f)); } catch (err) { toast(err.message); } }
  const nm = $('#rname').value; const sigUrl = signed ? $('#sig').toDataURL() : null;
  drawPhone(); $('#rname').value = nm;
  if (sigUrl) { const img = new Image(); img.onload = () => { const c = $('#sig'); c.getContext('2d').drawImage(img, 0, 0, c.width / (devicePixelRatio || 1), c.height / (devicePixelRatio || 1)); signed = true; }; img.src = sigUrl; }
});
$('#scr').addEventListener('input', e => { if (e.target.id === 'lgPin' && /^\d{4}$/.test(e.target.value)) login(); });

// Drivers' own phones
async function loadDriver() {
  const j = await api('GET', '/api/trucks/driver');
  dSigned = !!j.signedIn;
  if (!j.signedIn) { drvNames = j.drivers || []; B = []; ME = null; $('#dOut').hidden = true; $('#meName').textContent = ''; return; }
  ME = j.me; me = j.me.id; B = j.jobs;
  if (pj) pj = B.find(b => b.id === pj.id) || pj;
  $('#meName').textContent = ME.name; $('#dOut').hidden = false;
}
let logging = false;
async function login() {
  if (logging) return; const id = $('#lgName').value, pin = $('#lgPin').value;
  if (!id) { $('#lgErr').textContent = 'Pick your name first.'; return; }
  logging = true;
  try { await api('POST', '/api/trucks/driver', { op: 'login', id, pin }); localStorage.setItem('ob-drv-id', id); await loadDriver(); scr = 'list'; drawPhone(); }
  catch (err) { const el = $('#lgErr'); if (el) el.textContent = err.message; const p = $('#lgPin'); if (p) { p.value = ''; p.focus(); } }
  finally { logging = false; }
}
$('#dOut').onclick = async () => { await api('POST', '/api/trucks/driver', { op: 'logout' }).catch(() => {}); scr = 'list'; await loadDriver().catch(() => {}); drawPhone(); };

// ---------- start ----------
const link = location.origin + '/driver';
$('#drvLink').textContent = link; $('#drvLink2').textContent = link;
addEventListener('hashchange', route);
if (DRIVER) {
  document.title = "Driver app · O'Brien Logistics";
  history.replaceState(null, '', '#driver');
  $('.logo').setAttribute('href', '#driver');
}
(async function boot() {
  for (;;) {
    try { await (DRIVER ? loadDriver() : load()); break; }
    catch (err) { if (err.status === 401 && !DRIVER) return; status(err.message, true); await new Promise(ok => setTimeout(ok, 3000)); }
  }
  // /portal#job=1005 (from a dock booking) opens that job.
  const want = !DRIVER && (location.hash.match(/^#job=([A-Za-z0-9_-]+)$/) || [])[1];
  const wj = want && B.find(b => b.id === want);
  if (wj) openForm(wj); else { if (want) location.replace('#bookings'); route(); }
  setTimeout(poll, 5000);
})();
})();
