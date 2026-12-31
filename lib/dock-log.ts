import 'server-only';
import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { opNumbers, type Doc, type DockCol } from './dock';
import { FIELDS, dmy, norm, obj, read, same, show, showTimes } from './dock-fields';
import { supabaseServiceKey, supabaseUrl } from './env';

// The change log: every change made in the dock app, newest first (#log). Super users see all of it, Supervisors only the bookings.
// lib/dock.ts calls logSave on every save and delete. Each new history line on a booking becomes an entry, along with
// what the save changed (was and now). Bays and the Settings lists have no history of their own, so there it's the changes alone.
// Users, tablets, TVs, booking links and email settings come in through logAdmin.
// Entries are kept for good. History from before the log existed is brought in by scripts/migrate.mjs, using the same keys.

export type LogKind = 'booking' | 'operator' | 'list' | 'admin';
export const LOG_KINDS: LogKind[] = ['booking', 'operator', 'list', 'admin'];
export type Change = { label: string; was?: string; now?: string };
export type Entry = { key: string; at: string; kind: LogKind; doc: string; no: string; title: string; who: string; what: string; changes: Change[] };
export type LogQuery = { kinds: LogKind[]; who?: string; q?: string; from?: string; to?: string; offset: number; limit: number };

interface Log {
  add(rows: Entry[]): Promise<void>;
  list(f: LogQuery): Promise<Entry[]>;
}

const searchText = (e: Entry) => [e.no && `#${e.no}`, e.title, e.who, e.what, ...e.changes.flatMap((c) => [c.label, c.was, c.now])].filter(Boolean).join(' ').slice(0, 4000);

class DbLog implements Log {
  constructor(private db: SupabaseClient) {}
  async add(rows: Entry[]) {
    const { error } = await this.db.from('dock_log').upsert(rows.map((e) => ({ ...e, search: searchText(e) })), { onConflict: 'key', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }
  async list(f: LogQuery) {
    let q = this.db.from('dock_log').select('key,at,kind,doc,no,title,who,what,changes').in('kind', f.kinds);
    if (f.who) q = q.eq('who', f.who);
    if (f.from) q = q.gte('at', f.from);
    if (f.to) q = q.lt('at', f.to);
    for (const w of words(f.q)) q = q.ilike('search', `%${w.replace(/[\\%_]/g, '\\$&')}%`);
    const { data, error } = await q.order('at', { ascending: false }).order('key', { ascending: false }).range(f.offset, f.offset + f.limit - 1);
    if (error) throw new Error(error.message);
    return (data ?? []) as Entry[];
  }
}
const words = (q?: string) => (q ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 6);

// Demo mode (no database): kept in memory until the server restarts.
class MemoryLog implements Log {
  private rows = new Map<string, Entry>();
  async add(rows: Entry[]) {
    for (const e of rows) if (!this.rows.has(e.key)) this.rows.set(e.key, e);
  }
  async list(f: LogQuery) {
    const ws = words(f.q).map((w) => w.toLowerCase());
    return [...this.rows.values()]
      .filter((e) => f.kinds.includes(e.kind) && (!f.who || e.who === f.who) && (!f.from || e.at >= f.from) && (!f.to || e.at < f.to))
      .filter((e) => { const t = searchText(e).toLowerCase(); return ws.every((w) => t.includes(w)); })
      .sort((a, b) => (a.at === b.at ? (a.key < b.key ? 1 : -1) : a.at < b.at ? 1 : -1))
      .slice(f.offset, f.offset + f.limit);
  }
}

const g = globalThis as unknown as { __dockLog?: Log };
export function dockLog(): Log {
  if (g.__dockLog) return g.__dockLog;
  const url = supabaseUrl();
  const key = supabaseServiceKey();
  g.__dockLog = url && key ? new DbLog(createClient(url, key, { auth: { persistSession: false } })) : new MemoryLog();
  return g.__dockLog;
}

// ---------- Bookings ----------

type Hist = { t?: unknown; what?: unknown; by?: unknown };
const lines = (a: Doc | null) => (Array.isArray(a?.history) ? (a.history as Hist[]) : []).filter((h) => h && typeof h.t === 'number' && Number.isFinite(h.t) && h.what);
const lineId = (h: Hist) => `${h.t}|${h.what}`;
// The same key scripts/migrate.mjs gives a line it brings in, so no line is ever listed twice.
const lineKey = (id: string, h: Hist) => `h/${id}/${h.t}/${crypto.createHash('md5').update(String(h.what)).digest('hex').slice(0, 8)}`;
const clip = (v: unknown, n: number) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 3) + '...' : s; };

// What isn't a change anyone made: the history itself, and bookkeeping.
const SKIP = new Set(['id', 'history', 'alloc', 'ack', 'resetAt', 'recEdited', 'recDate', 'created', 'req', 'xd', 'delayed', 'movedIn', 'fin', 'carrierBy', 'forklift', 'wmsref', 'wmsalso', 'fkHand', 'notdup']);
// Sheets, photos and signatures: the log says they changed, not what's in them.
const PARTS: Record<string, string> = {
  fk: 'Forklift job details', tcd: 'Check sheet', ild: 'Inbound load declaration', vci: 'Vehicle inspection', decl: 'Driver declaration', declWas: 'Driver declaration', pod: 'Driver sign-off', nesck: 'Nestle sign-off',
  docs: 'Documents', tcdPhotos: 'Photos', issuePhotos: 'Photos', shipPhotos: 'Photos', loadPhotos: 'Photos', photoSkip: 'Photos', picked: 'Pick', pickStarted: 'Pick', portal: 'Driver portal job',
  rec: 'Recurring booking', xdLoad: 'Cross-dock link', xdFrom: 'Cross-dock link', contact: 'Contact', lic: 'Driver licence',
};

// Copies of what's already listed (the CHEP docket, seals and finish time), and the saved PDF of a sheet, which is made again when needed.
const gist = (k: string, v: unknown) => {
  if (k === 'fk') { const { chep: _c, seal: _s, end: _e, was: _w, ...rest } = obj(v); return rest; }
  if (k === 'tcd' || k === 'ild') { const { pdf: _p, ...rest } = obj(v); return rest; }
  return v;
};

function bookingChanges(old: Doc, next: Doc, ops: Map<string, number>): Change[] {
  const out: Change[] = [];
  for (const [f, label] of Object.entries(FIELDS)) {
    if (!label || same(read(old, f), read(next, f))) continue;
    out.push(f === 'steps' ? { label, was: showTimes(old[f]), now: showTimes(next[f]) } : { label, was: show(f, read(old, f), ops), now: show(f, read(next, f), ops) });
  }
  const parts = new Set<string>();
  for (const k of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (!(k in FIELDS) && !SKIP.has(k) && !same(gist(k, old[k]), gist(k, next[k]))) parts.add(PARTS[k] ?? 'Other details');
  }
  return [...out, ...[...parts].map((label) => ({ label }))];
}

const nameOf = (a: Doc) => clip((a.task === 'Task' ? a.title : a.supplier) || a.carrier || a.title, 80);

async function bookingEntries(store: { window(from: string, to: string): Promise<{ docks: Doc[] }> }, id: string, old: Doc | null, next: Doc | null, by: string): Promise<Entry[]> {
  const a = (next ?? old)!;
  const now = new Date().toISOString();
  const base = { kind: 'booking' as const, doc: id, no: String(a.no ?? ''), title: nameOf(a) };
  if (!next) {
    const was = [a.date && dmy(a.date), a.start, a.carrier, a.ref && `PO ${a.ref}`].filter(Boolean).join(', ');
    return [{ ...base, key: `d/${crypto.randomUUID()}`, at: now, who: by, what: clip(`Booking deleted${was ? ` (${was})` : ''}`, 1000), changes: [] }];
  }
  const had = new Set(lines(old).map(lineId));
  // "#325: ..." is a line copied from a booking that was joined to this one. It's already in the log under its own number.
  const fresh = lines(next).filter((h) => !had.has(lineId(h)) && !/^#\d+: /.test(String(h.what))).sort((x, y) => Number(x.t) - Number(y.t));
  const ops = old && !same(old.door, next.door) ? opNumbers((await store.window('9999-12-31', '9999-12-31')).docks) : new Map<string, number>();
  const changes = old ? bookingChanges(old, next, ops) : [];
  if (!fresh.length) {
    if (old && !changes.length) return [];
    // Sheets save as they're filled in, one tick at a time: that's one entry per 10 minutes, not one per tick.
    const ticks = changes.length > 0 && changes.every((c) => c.was === undefined);
    const key = ticks ? `p/${id}/${by}/${changes.map((c) => c.label).join()}/${Math.floor(Date.now() / 600e3)}` : `c/${crypto.randomUUID()}`;
    return [{ ...base, key, at: now, who: by, what: old ? 'Booking changed' : 'Booking created', changes }];
  }
  // The changes go with the newest line. The lines before it were part of the same save.
  return fresh.map((h, i) => ({
    ...base, key: lineKey(id, h), at: new Date(Number(h.t)).toISOString(), who: clip(h.by || by, 80), what: clip(h.what, 1000), changes: i === fresh.length - 1 ? changes : [],
  }));
}

// ---------- Bays and the Settings lists ----------

const LABELS: Record<string, string> = {
  carriers: 'Carriers', carrierAlt: 'Other spellings of carriers', suppliers: 'Suppliers & customers', contacts: 'Contacts', fleet: 'Drivers, trucks & trailers', drivers: 'Inducted drivers', trucks: 'Trucks', trailers: 'Trailers', recurring: 'Recurring bookings',
  hours: 'Timeline hours', docks: 'Docks', staging: 'Staging bays', site: 'Site name', siteAddress: 'Site address', carrierInfo: 'Instructions for carriers', induct: 'Site rules', users: 'Users',
  name: 'Name', contact: 'Contact', email: 'Email', phone: 'Phone', lic: 'Licence', carrier: 'Carrier', rego: 'Rego', ttype: 'Truck type', type: 'Type', ind: 'Induction number', inducted: 'Inducted', from: 'From', to: 'To',
  active: 'In use', ops: 'Forklift operators', days: 'Days', skip: 'Days skipped', until: 'Until', every: 'Repeats',
};
const HIDE = new Set(['id', 'indSets', 'agreed', 'op', 'opno', 'pin', 'sig', 'password']);
const label = (k: string) => LABELS[k] ?? FIELDS[k] ?? clip(k, 40);
const say = (k: string, v: unknown): string => {
  if (typeof v === 'boolean') return v ? 'Yes' : 'No';
  if (norm(v) === '') return 'blank';
  if (Array.isArray(v)) return clip(v.map((x) => (x && typeof x === 'object' ? itemName(x) : dmy(x))).join(', '), 200);
  if (typeof v === 'object') return 'details';
  if (k === 'inducted' && Number(v) > 1e12) return new Date(Number(v)).toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney' });
  return clip(dmy(v), 200);
};
const itemId = (x: unknown) => { const o = obj(x); return String(o.id || o.lic || o.name || norm(x)); };
const itemName = (x: unknown) => { const o = obj(x); return clip(o.name || o.rego || o.lic || 'no name yet', 80); };

// Everything that differs between two values, in words. path: where we are, e.g. ['Contacts', 'Carriers', 'Redgum Haulage'].
function differences(k: string, was: unknown, now: unknown, path: string[], out: Change[]) {
  if (HIDE.has(k) || (typeof was !== 'boolean' && typeof now !== 'boolean' ? same(was, now) : was === now)) return;
  const at = path.join(' › ');
  if (Array.isArray(was) || Array.isArray(now)) {
    const a = Array.isArray(was) ? was : [], b = Array.isArray(now) ? now : [];
    if ([...a, ...b].some((x) => x && typeof x === 'object')) {
      const olds = new Map(a.map((x) => [itemId(x), x])), news = new Map(b.map((x) => [itemId(x), x]));
      for (const [i, x] of news) if (!olds.has(i)) out.push({ label: at, now: `${itemName(x)} added` });
      for (const [i, x] of olds) if (!news.has(i)) out.push({ label: at, was: itemName(x), now: 'removed' });
      for (const [i, x] of news) if (olds.has(i)) fields(olds.get(i), x, [...path, itemName(x)], out);
      return;
    }
    const added = b.filter((x) => !a.includes(x)), gone = a.filter((x) => !b.includes(x));
    if (added.length === 1 && gone.length === 1) out.push({ label: at, was: say(k, gone[0]), now: say(k, added[0]) });
    else {
      if (added.length) out.push({ label: at, now: `${say(k, added)} added` });
      if (gone.length) out.push({ label: at, was: say(k, gone), now: 'removed' });
      if (!added.length && !gone.length) out.push({ label: at, now: 'order changed' });
    }
    return;
  }
  if ((was && typeof was === 'object') || (now && typeof now === 'object')) return fields(was, now, path, out);
  out.push({ label: at, was: say(k, was), now: say(k, now) });
}
function fields(was: unknown, now: unknown, path: string[], out: Change[]) {
  const a = obj(was), b = obj(now);
  // The regular drivers sit under fleet; the inducted ones are a list of their own.
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) differences(k, a[k], b[k], [...path, k === 'drivers' && path.length ? 'Drivers' : label(k)], out);
}

function otherEntries(col: 'docks' | 'settings', id: string, old: Doc | null, next: Doc | null, by: string): Entry[] {
  const a = (next ?? old)!;
  const out: Change[] = [];
  if (old && next) fields(old, next, [], out);
  if (old && next && !out.length) return [];
  const dock = col === 'docks';
  // Settings holds many lists: name the ones this save changed.
  const title = dock ? clip(a.name, 80) : [...new Set(out.map((c) => c.label.split(' › ')[0]))].join(', ');
  const what = !next ? (dock ? 'Operator removed' : 'Settings removed') : !old ? (dock ? 'Operator added' : 'Settings saved for the first time') : dock ? 'Operator changed' : 'Settings changed';
  const more = out.length - 30;
  const changes = more > 0 ? [...out.slice(0, 30), { label: `and ${more} more` }] : out;
  return [{ key: `c/${crypto.randomUUID()}`, at: new Date().toISOString(), kind: dock ? 'operator' : 'list', doc: id, no: '', title, who: by, what, changes }];
}

// ---------- Saving ----------

export async function logSave(store: { window(from: string, to: string): Promise<{ docks: Doc[] }> }, col: DockCol, id: string, old: Doc | null, next: Doc | null, by = '') {
  try {
    const rows = col === 'appts' ? await bookingEntries(store, id, old, next, by) : otherEntries(col, id, old, next, by);
    if (rows.length) await dockLog().add(rows);
  } catch (e) {
    console.error('[dock log]', e);
  }
}

// Users, tablets, TVs, booking links and email settings.
export async function logAdmin(who: string | null | undefined, what: string, { key = `c/${crypto.randomUUID()}`, at = new Date(), changes = [] }: { key?: string; at?: Date; changes?: Change[] } = {}) {
  try {
    await dockLog().add([{ key, at: at.toISOString(), kind: 'admin', doc: '', no: '', title: '', who: clip(who, 80), what: clip(what, 1000), changes }]);
  } catch (e) {
    console.error('[dock log]', e);
  }
}
