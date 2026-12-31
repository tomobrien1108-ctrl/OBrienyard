import 'server-only';
import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { eventRules } from './dock-exports';
import { noteChange } from './dock-notify';
import { supabaseServiceKey, supabaseUrl } from './env';
import { isNestleLoad } from './nestle';
import { logSave } from './dock-log';

// Storage for the Dock bookings app. It keeps its data as JSON documents in three collections:
// 'appts' (bookings), 'docks' (bays) and 'settings' (one document, 'docklists': carriers, suppliers, drivers…).
// Photos, signatures-as-images and attached documents go to a private Supabase Storage bucket.

export const DOCK_COLS = ['appts', 'docks', 'settings'] as const;
export type DockCol = (typeof DOCK_COLS)[number];
// Kept beside them for undo (see lib/dock-undo.ts) and never sent to the page with the bookings.
export type UndoCol = 'undo' | 'deleted';
export type Doc = Record<string, unknown> & { id: string };
export type DockData = { appts: Doc[]; docks: Doc[]; lists: Record<string, unknown> | null };
// Only what changed since a time, plus every id (so a phone can drop deleted ones). listsChanged: lists is new.
export type DockDelta = DockData & { listsChanged: boolean; ids: { appts: string[]; docks: string[] } };

export const isCol = (c: unknown): c is DockCol => typeof c === 'string' && (DOCK_COLS as readonly string[]).includes(c);
// The forklift operators on a bay. A bay can have several (ops); older bays only have one name in op.
export const bayOps = (d: Doc | null | undefined): string[] =>
  !d ? [] : Array.isArray(d.ops) ? d.ops.filter((n): n is string => typeof n === 'string' && !!n) : typeof d.op === 'string' && d.op ? [d.op] : [];
// Each bay in use gets a number, in the order of the timeline's rows: the dock app shows it as "Operator 1", "Operator 2"…
// Same order as doors() in public/dock/app.html, which numbers them itself when it has every bay.
export const opNumbers = (docks: Doc[]): Map<string, number> =>
  new Map(
    docks
      .filter((d) => d.active !== false)
      .sort((a, b) => String(a.name).localeCompare(String(b.name), undefined, { numeric: true }))
      .map((d, i) => [d.id, i + 1]),
  );
// An Unload whose goods go straight out again: see lib/cross-dock.ts.
export const XD_UNLOAD = 'Cross-dock unload';
export const isDocId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);

const BUCKET = 'dock-files';
// What the archive search looks in.
const ARCHIVE_SEARCH = ['no', 'ref', 'jobref', 'chep', 'dk', 'carrier', 'supplier', 'title', 'dest', 'rego', 'trailer', 'container', 'seal', 'line', 'driver'];
export const MAX_FILE = 8 * 1024 * 1024;

type Store = {
  all(): Promise<DockData>;
  since(t: string): Promise<DockDelta>;
  get(col: DockCol | UndoCol, id: string): Promise<Doc | null>;
  // by: who is making the change, for the change log. Bookings usually say so themselves, in their newest history line.
  put(col: DockCol | UndoCol, id: string, data: Doc, by?: string): Promise<void>;
  del(col: DockCol | UndoCol, id: string, by?: string): Promise<void>;
  // Clear out undo records last saved before a time.
  purge(col: UndoCol, before: string): Promise<void>;
  saveFile(bytes: Uint8Array, mime: string): Promise<string>;
  // Archive: old bookings move out of the live list so the app stays quick as the years go by.
  archiveBefore(date: string): Promise<number>;
  archived(q: { date?: string; q?: string }): Promise<Doc[]>;
  restore(id: string): Promise<boolean>;
  // Only the bookings dated from..to, plus bays and lists (the driver check-in pages poll this).
  window(from: string, to: string): Promise<DockData>;
  getFile(id: string): Promise<{ bytes: Uint8Array; mime: string } | null>;
};

type Row = { col: string; id: string; data: unknown; updated_at?: string };

function delta(changed: Row[], ids: { col: string; id: string }[]): DockDelta {
  const d = split(changed);
  return {
    ...d,
    listsChanged: changed.some((r) => r.col === 'settings' && r.id === 'docklists'),
    ids: { appts: ids.filter((r) => r.col === 'appts').map((r) => r.id), docks: ids.filter((r) => r.col === 'docks').map((r) => r.id) },
  };
}

function split(rows: { col: string; id: string; data: unknown }[]): DockData {
  const out: DockData = { appts: [], docks: [], lists: null };
  for (const r of rows) {
    const d = { ...(r.data as object), id: r.id } as Doc;
    if (r.col === 'appts') out.appts.push(d);
    else if (r.col === 'docks') out.docks.push(d);
    else if (r.col === 'settings' && r.id === 'docklists') out.lists = r.data as Record<string, unknown>;
  }
  return out;
}

class SupabaseDock implements Store {
  private bucketReady = false;
  constructor(private db: SupabaseClient) {}

  async all() {
    const rows: { col: string; id: string; data: unknown }[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await this.db.from('dock_docs').select('col,id,data').in('col', DOCK_COLS).order('col').order('id').range(from, from + 999);
      if (error) throw new Error(error.message);
      rows.push(...(data ?? []));
      if (!data || data.length < 1000) break;
    }
    return split(rows);
  }
  async window(from: string, to: string) {
    const [a, rest] = await Promise.all([
      this.db.from('dock_docs').select('col,id,data').eq('col', 'appts').gte('data->>date', from).lte('data->>date', to).limit(5000),
      this.db.from('dock_docs').select('col,id,data').in('col', ['docks', 'settings']).limit(1000),
    ]);
    if (a.error) throw new Error(a.error.message);
    if (rest.error) throw new Error(rest.error.message);
    return split([...(a.data ?? []), ...(rest.data ?? [])]);
  }
  async since(t: string) {
    const { data: changed, error } = await this.db.from('dock_docs').select('col,id,data').in('col', DOCK_COLS).gt('updated_at', t).limit(1000);
    if (error) throw new Error(error.message);
    const ids: { col: string; id: string }[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error: e2 } = await this.db.from('dock_docs').select('col,id').in('col', ['appts', 'docks']).order('col').order('id').range(from, from + 999);
      if (e2) throw new Error(e2.message);
      ids.push(...(data ?? []));
      if (!data || data.length < 1000) break;
    }
    return delta(changed ?? [], ids);
  }
  async get(col: DockCol | UndoCol, id: string) {
    const { data, error } = await this.db.from('dock_docs').select('data').eq('col', col).eq('id', id).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? ({ ...(data.data as object), id } as Doc) : null;
  }
  async put(col: DockCol | UndoCol, id: string, data: Doc) {
    const { error } = await this.db.from('dock_docs').upsert({ col, id, data, updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
  }
  async del(col: DockCol | UndoCol, id: string) {
    const { error } = await this.db.from('dock_docs').delete().eq('col', col).eq('id', id);
    if (error) throw new Error(error.message);
  }
  async purge(col: UndoCol, before: string) {
    const { error } = await this.db.from('dock_docs').delete().eq('col', col).lt('updated_at', before);
    if (error) throw new Error(error.message);
  }
  async archiveBefore(date: string) {
    // Never archive the booking with the highest number: new booking numbers carry on from it.
    // Nor one with no date, which is still waiting for one: '' sorts before every date, so the search starts from '0'.
    const top = await this.topNo();
    let moved = 0;
    for (let round = 0; round < 20; round++) {
      const { data, error } = await this.db.from('dock_docs').select('id,data,updated_at').eq('col', 'appts').gte('data->>date', '0').lt('data->>date', date).order('id').limit(200);
      if (error) throw new Error(error.message);
      const rows = (data ?? []).filter((r) => !(top && r.id === top));
      if (!rows.length) break;
      const now = new Date().toISOString();
      const ins = await this.db.from('dock_archive').upsert(rows.map((r) => ({ id: r.id, date: String((r.data as Doc).date ?? ''), data: r.data, updated_at: r.updated_at, archived_at: now })));
      if (ins.error) throw new Error(ins.error.message);
      const del = await this.db.from('dock_docs').delete().eq('col', 'appts').in('id', rows.map((r) => r.id));
      if (del.error) throw new Error(del.error.message);
      moved += rows.length;
      if ((data ?? []).length < 200) break;
    }
    return moved;
  }
  private async topNo() {
    let best: { id: string; no: number } | null = null;
    for (let from = 0; ; from += 1000) {
      const { data, error } = await this.db.from('dock_docs').select('id,no:data->no').eq('col', 'appts').order('id').range(from, from + 999);
      if (error) throw new Error(error.message);
      for (const r of (data ?? []) as { id: string; no: unknown }[]) {
        const n = Number(r.no) || 0;
        if (!best || n > best.no) best = { id: r.id, no: n };
      }
      if (!data || data.length < 1000) break;
    }
    return best?.id ?? null;
  }
  async archived(q: { date?: string; q?: string }) {
    let query = this.db.from('dock_archive').select('id,data');
    if (q.date) query = query.eq('date', q.date);
    else if (q.q) {
      const t = `*${q.q}*`;
      query = query.or(ARCHIVE_SEARCH.map((k) => `data->>${k}.ilike.${t}`).join(','));
    } else return [];
    const { data, error } = await query.order('date', { ascending: false }).limit(200);
    if (error) throw new Error(error.message);
    return (data ?? []).map((r) => ({ ...(r.data as object), id: r.id }) as Doc);
  }
  async restore(id: string) {
    const { data, error } = await this.db.from('dock_archive').select('data').eq('id', id).maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) return false;
    const up = await this.db.from('dock_docs').upsert({ col: 'appts', id, data: data.data, updated_at: new Date().toISOString() });
    if (up.error) throw new Error(up.error.message);
    const del = await this.db.from('dock_archive').delete().eq('id', id);
    if (del.error) throw new Error(del.error.message);
    return true;
  }
  private async bucket() {
    if (this.bucketReady) return;
    const { data } = await this.db.storage.getBucket(BUCKET);
    if (!data) {
      const { error } = await this.db.storage.createBucket(BUCKET, { public: false });
      if (error && !/exist/i.test(error.message)) throw new Error(error.message);
    }
    this.bucketReady = true;
  }
  async saveFile(bytes: Uint8Array, mime: string) {
    await this.bucket();
    const id = crypto.randomUUID();
    const { error } = await this.db.storage.from(BUCKET).upload(id, bytes, { contentType: mime, upsert: false });
    if (error) throw new Error(error.message);
    return id;
  }
  async getFile(id: string) {
    const { data, error } = await this.db.storage.from(BUCKET).download(id);
    if (error || !data) return null;
    return { bytes: new Uint8Array(await data.arrayBuffer()), mime: data.type || 'application/octet-stream' };
  }
}

// Demo mode (no database): kept in memory until the server restarts.
class MemoryDock implements Store {
  private docs = new Map<string, Row>();
  private files = new Map<string, { bytes: Uint8Array; mime: string }>();
  async all() {
    return split([...this.docs.values()]);
  }
  async since(t: string) {
    const rows = [...this.docs.values()];
    return delta(rows.filter((r) => (r.updated_at ?? '') > t), rows);
  }
  async get(col: DockCol | UndoCol, id: string) {
    const r = this.docs.get(col + '/' + id);
    return r ? ({ ...(r.data as object), id } as Doc) : null;
  }
  async put(col: DockCol | UndoCol, id: string, data: Doc) {
    this.docs.set(col + '/' + id, { col, id, data: structuredClone(data), updated_at: new Date().toISOString() });
  }
  async del(col: DockCol | UndoCol, id: string) {
    this.docs.delete(col + '/' + id);
  }
  async purge(col: UndoCol, before: string) {
    for (const [k, r] of this.docs) if (r.col === col && (r.updated_at ?? '') < before) this.docs.delete(k);
  }
  private arch = new Map<string, Doc>();
  async window(from: string, to: string) {
    return split([...this.docs.values()].filter((r) => r.col !== 'appts' || (String((r.data as Doc).date ?? '') >= from && String((r.data as Doc).date ?? '') <= to)));
  }
  async archiveBefore(date: string) {
    const appts = [...this.docs.values()].filter((r) => r.col === 'appts');
    const top = appts.reduce<Row | null>((b, r) => (!b || (Number((r.data as Doc).no) || 0) > (Number((b.data as Doc).no) || 0) ? r : b), null);
    let moved = 0;
    for (const r of appts) {
      const d = String((r.data as Doc).date ?? '');
      if (!d || d >= date || r === top) continue;
      this.arch.set(r.id, { ...(r.data as Doc), id: r.id });
      this.docs.delete('appts/' + r.id);
      moved++;
    }
    return moved;
  }
  async archived(q: { date?: string; q?: string }) {
    const all = [...this.arch.values()];
    if (q.date) return all.filter((a) => a.date === q.date);
    if (q.q) { const t = q.q.toLowerCase(); return all.filter((a) => ARCHIVE_SEARCH.some((k) => String(a[k] ?? '').toLowerCase().includes(t))).slice(0, 200); }
    return [];
  }
  async restore(id: string) {
    const a = this.arch.get(id);
    if (!a) return false;
    this.arch.delete(id);
    this.docs.set('appts/' + id, { col: 'appts', id, data: a, updated_at: new Date().toISOString() });
    return true;
  }
  async saveFile(bytes: Uint8Array, mime: string) {
    const id = crypto.randomUUID();
    this.files.set(id, { bytes, mime });
    return id;
  }
  async getFile(id: string) {
    return this.files.get(id) ?? null;
  }
}

// Every save and delete of a booking, bay or list goes through here, whoever makes it (office, tablets, drivers, emails),
// so the change log (lib/dock-log.ts) can't miss one. A problem with the log never stops the save.
function logged(store: Store): Store {
  const { put, del } = store;
  store.put = async (col, id, data, by) => {
    if (!isCol(col)) return put.call(store, col, id, data);
    const old = await store.get(col, id);
    await put.call(store, col, id, data);
    await logSave(store, col, id, old, data, by);
  };
  store.del = async (col, id, by) => {
    if (!isCol(col)) return del.call(store, col, id);
    const old = await store.get(col, id);
    await del.call(store, col, id);
    if (old) await logSave(store, col, id, old, null, by);
  };
  return store;
}

// Every booking save, from any screen, tablet or warehouse email, is checked against the file exports.
// A problem there never stops the booking being saved.
function withNotify(store: Store): Store {
  const put = store.put.bind(store);
  const quiet = (e: unknown) => (console.error('[dock notify]', e), null);
  store.put = async (col, id, data) => {
    const rules = col === 'appts' ? ((await eventRules().catch(quiet)) ?? []).filter((r) => r.on) : [];
    if (!rules.length) return put(col, id, data);
    // A deleted booking being put back (see undoDelete) is compared with how it was, so it isn't emailed as a new one.
    const before = async () => (await store.get(col, id)) ?? ((await store.get('deleted', id))?.booking as Doc | undefined) ?? null;
    const prev = await before().then((d) => ({ d }), quiet);
    await put(col, id, data);
    if (prev) await noteChange(rules, prev.d, { ...data, id }).catch(quiet);
  };
  return store;
}

const g = globalThis as unknown as { __dockStore?: Store };
export function dockStore(): Store {
  if (g.__dockStore) return g.__dockStore;
  const url = supabaseUrl();
  const key = supabaseServiceKey();
  // The log goes around the outside, so a save is logged with who made it.
  g.__dockStore = logged(withNotify(url && key ? new SupabaseDock(createClient(url, key, { auth: { persistSession: false } })) : new MemoryDock()));
  return g.__dockStore;
}

// ---- What a driver's phone (no sign in) may see and change ----

const ymd = (d: Date) => d.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
const dayOffset = (n: number) => ymd(new Date(Date.now() + n * 86400000));

// Bookings a driver could be checking in for: yesterday to a week ahead, not finished.
export const driverWindow = () => ({ from: dayOffset(-1), to: dayOffset(7) });
export function driverVisible(a: Doc) {
  if (a.task === 'Task') return false; // a job for the dock team, not a truck
  const date = String(a.date ?? '');
  const w = driverWindow();
  return date >= w.from && date <= w.to;
}

// A load is Completed once the forklift check sheet is signed. A driver who declared the after-loading questions up front (decl.pre)
// can still come back and change that answer until they sign off, and nothing else on the booking.
export function driverCanReturn(a: Doc) {
  const decl = a.decl as { pre?: unknown } | null | undefined;
  const steps = a.steps as { signed?: unknown } | null | undefined;
  return a.status === 'Completed' && !!decl?.pre && !steps?.signed;
}

// A driver looking for their booking: an exact booking number, container number or PO / reference (not the rego: Tom, Dec 2026).
// Phones only ever get the bookings they search for this way (or already have open), never the whole list.
const norm = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
// A PO / reference can hold more than one number ("13791598 24-12", "PO 13791598 / 13791602"): each part of 4 or
// more characters counts on its own, with or without a "PO" in front. Still whole-number matches only.
const noPO = (v: string) => v.replace(/^PO(?=\d)/, '');
function refKeys(v: unknown) {
  const s = String(v ?? '').toUpperCase();
  const k = new Set<string>([norm(s), noPO(norm(s))]);
  for (const t of s.split(/[^A-Z0-9]+/)) if (t.length >= 4) { k.add(t); k.add(noPO(t)); }
  k.delete('');
  return k;
}
export function driverMatch(a: Doc, q: string) {
  const n = norm(q);
  if (n.length < 3) return false;
  if (String(a.no ?? '') === n || norm(a.container) === n) return true;
  const m = noPO(n);
  const ref = refKeys(a.ref), job = refKeys(a.jobref);
  return ref.has(n) || ref.has(m) || job.has(n) || job.has(m);
}

// ---- Archive ----
// Bookings dated more than this many days ago move to the archive (once a day, automatically).
// They stay searchable in the dock app, and changing one brings it back.
export const ARCHIVE_DAYS = 90;
export const archiveBefore = () => dayOffset(-ARCHIVE_DAYS);
const ARCHIVE_KEY = 'dock-archive';
const ARCHIVE_EVERY_MS = 12 * 3600e3;
type Settings = { getSetting<T>(key: string): Promise<T | null>; setSetting(key: string, value: unknown): Promise<void> };

export async function autoArchive(settings: Settings, force = false) {
  const last = await settings.getSetting<{ lastRun?: string; moved?: number; total?: number }>(ARCHIVE_KEY);
  if (!force && last?.lastRun && Date.now() - Date.parse(last.lastRun) < ARCHIVE_EVERY_MS) return null;
  // Claim the run first, so two devices polling at once don't both start one.
  await settings.setSetting(ARCHIVE_KEY, { ...last, lastRun: new Date().toISOString() });
  const before = archiveBefore();
  const moved = await dockStore().archiveBefore(before);
  // Undo records don't need keeping: a day for deleted bookings, 30 days for changes.
  await dockStore().purge('deleted', new Date(Date.now() - 24 * 3600e3).toISOString());
  await dockStore().purge('undo', new Date(Date.now() - 30 * 86400e3).toISOString());
  const total = (last?.total ?? 0) + moved;
  await settings.setSetting(ARCHIVE_KEY, { lastRun: new Date().toISOString(), before, moved, total });
  if (moved) console.log(`[dock archive] moved ${moved} bookings dated before ${before}`);
  return { before, moved };
}

// ---- Roll-over ----
// Just after midnight (Sydney), bookings from the last few days that nobody started or finished move to today:
// same booking number, time and bay, with a line in their history. They keep rolling each day until they are
// started, completed, cancelled or marked no-show. "Started" means In Progress; a truck that arrived or was
// called to its bay but never started still rolls, so it doesn't drop off today's timeline.
export const ROLL_STATUSES = ['Requested', 'Booked', 'Confirmed', 'Delayed', 'Arrived', 'On Dock', 'At Door'];
// If the app wasn't opened for a while, look back at most this many days (older ones are left where they are).
const ROLL_MAX_DAYS = 7;
const ROLL_KEY = 'dock-rollover';
const DONE = ['Cancelled', 'No-show'];

const addDays = (d: string, n: number) => {
  const t = new Date(d + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const mins = (t: unknown) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(t ?? ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const dmy = (d: string) => d.split('-').reverse().join('/');
// Another live booking on the same bay at an overlapping time that day.
function clashes(j: Doc, day: Doc[]) {
  const s = mins(j.start);
  if (!j.door || s == null) return null;
  const e = s + (Number(j.duration) || 60);
  return (
    day.find((o) => {
      const os = mins(o.start);
      return o.id !== j.id && o.door === j.door && os != null && !DONE.includes(String(o.status)) && os < e && os + (Number(o.duration) || 60) > s;
    }) ?? null
  );
}

// What a booking dated before today becomes when it rolls to today, or null if it stays where it is.
// Pure (no database), so it can be checked on its own. `day` is today's bookings, including ones already rolled this run.
export function rollOne(j: Doc, today: string, day: Doc[], now = Date.now()): Doc | null {
  const status = String(j.status ?? '');
  const steps = (j.steps ?? {}) as Record<string, unknown>;
  if (!ROLL_STATUSES.includes(status) || steps.loading || steps.signed) return null;
  if (!j.date || String(j.date) >= today) return null;
  // A recurring booking whose series already has a booking today: today's one is the next visit, so don't make two.
  if (j.rec && day.some((o) => o.rec === j.rec && !DONE.includes(String(o.status)))) return null;
  const n: Doc = { ...j, date: today, delayed: false, rolled: { from: j.rolled ? (j.rolled as { from: string }).from : j.date, t: now, times: (Number((j.rolled as { times?: number } | undefined)?.times) || 0) + 1 } };
  if (status === 'Delayed') n.status = 'Confirmed';
  // Recurring bookings: remember the day it was made for (so the series doesn't make it again) and stop the series changing it.
  if (j.rec) {
    n.recDate = j.recDate ?? j.date;
    n.recEdited = true;
  }
  const c = clashes(n, day);
  let what = `Rolled over from ${dmy(String(j.date))} (not started)`;
  if (c) {
    n.door = '';
    if (n.status === 'Confirmed') n.status = 'Booked';
    what += `. Its operator already has #${c.no} at that time, so it is waiting in Unallocated`;
  }
  n.history = [...((j.history as unknown[]) ?? []), { t: now, what, by: 'Roll-over' }];
  return n;
}

export async function autoRollover(settings: Settings, force = false) {
  const today = dayOffset(0);
  const last = await settings.getSetting<{ day?: string; rolled?: number; total?: number }>(ROLL_KEY);
  if (!force && last?.day === today) return null;
  // Claim today first, so two devices polling at once don't both roll.
  await settings.setSetting(ROLL_KEY, { ...last, day: today });
  const yesterday = addDays(today, -1);
  const oldest = addDays(today, -ROLL_MAX_DAYS);
  // From the last day it ran (those bookings were "today" then), or just yesterday the first time it runs.
  const from = last?.day && last.day < today ? (last.day > oldest ? last.day : oldest) : yesterday;
  const store = dockStore();
  const [past, cur] = await Promise.all([store.window(from, yesterday), store.window(today, today)]);
  const day = [...cur.appts];
  const todo = past.appts
    .filter((j) => ROLL_STATUSES.includes(String(j.status ?? '')))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.start ?? '99').localeCompare(String(b.start ?? '99')) || (Number(a.no) || 0) - (Number(b.no) || 0));
  let rolled = 0;
  for (const j of todo) {
    const n = rollOne(j, today, day);
    if (!n) continue;
    await store.put('appts', j.id, n);
    day.push(n);
    rolled++;
  }
  await settings.setSetting(ROLL_KEY, { day: today, from, rolled, total: (last?.total ?? 0) + rolled, at: new Date().toISOString() });
  if (rolled) console.log(`[dock rollover] moved ${rolled} unfinished bookings to ${today}`);
  return { day: today, rolled };
}

// Only what the driver screens show. No phone numbers, notes, documents or office history.
export function forDriver(a: Doc): Doc {
  // No licence numbers, and no signature images: a phone only ever needs to know it was signed.
  const keep = ['id', 'no', 'ref', 'task', 'carrier', 'pallets', 'ptype', 'date', 'start', 'duration', 'door', 'dk', 'driver', 'rego', 'trailer', 'ttype', 'container', 'status', 'steps', 'delayed'];
  const out: Record<string, unknown> = {};
  for (const k of keep) if (a[k] !== undefined) out[k] = a[k];
  if (isNestleLoad(a)) out.form = 'nestle'; // which declaration to show; the customer's name itself isn't sent
  // Trailer regos on the declaration: Asahi loads need them, Nestle and Mars loads don't, anything else does (Tom, Dec 2026).
  const sup = String(a.supplier ?? '');
  const asahi = a.task === 'Load' && /\basahi\b/i.test(sup);
  out.trl = asahi || !(isNestleLoad(a) || (a.task === 'Load' && /\bmars\b/i.test(sup))) ? 1 : 0;
  if (a.pod && typeof a.pod === 'object') {
    const { sig: _sig, ...pod } = a.pod as Record<string, unknown>;
    out.pod = pod;
  }
  // The driver declaration, without the office's own sign-off (section E).
  if (a.decl && typeof a.decl === 'object') {
    const { e: _office, ...rest } = a.decl as Record<string, unknown>;
    // The driver's own signature stays on the server too; phones only need to know it was signed.
    const d = rest.d as Record<string, unknown> | undefined;
    out.decl = d && d.sig ? { ...rest, d: { ...d, sig: undefined, signed: true } } : rest;
  }
  return out as Doc;
}

export function listsForDriver(l: Record<string, unknown> | null) {
  if (!l) return null;
  return { carriers: l.carriers ?? [], suppliers: [], induct: l.induct, site: l.site, hours: l.hours, drivers: [] };
}

const DRIVER_STEPS = ['arrived', 'signed'];
const STATUSES = ['Booked', 'Confirmed', 'Arrived', 'At Door', 'In Progress', 'Delayed', 'Completed'];
const str = (v: unknown, max = 120) => (typeof v === 'string' ? v.slice(0, max) : undefined);

// A driver saving a booking: take only the driver's own changes from what the phone sent.
export function mergeDriverChange(cur: Doc, sent: Doc, driverName: string): Doc {
  const next: Doc = { ...cur };
  const s = (sent.steps ?? {}) as Record<string, unknown>;
  const steps = { ...((cur.steps as Record<string, unknown>) ?? {}) };
  for (const k of DRIVER_STEPS) if (typeof s[k] === 'number' && !steps[k]) steps[k] = s[k];
  next.steps = steps;
  if (typeof sent.delayed === 'boolean') next.delayed = sent.delayed;
  // A request (a walk-in with no booking) stays a request until a supervisor approves it, whatever the driver does.
  if (typeof sent.status === 'string' && STATUSES.includes(sent.status) && cur.status !== 'Requested') next.status = sent.status;
  for (const k of ['lic', 'driver', 'phone'] as const) {
    const v = str(sent[k]);
    if (v !== undefined) next[k] = v;
  }
  // Phones never get the signature back (see forDriver), so keep the saved one unless a new one is sent.
  if (sent.pod && typeof sent.pod === 'object' && !Array.isArray(sent.pod)) {
    const { sig, ...rest } = sent.pod as Record<string, unknown>;
    const had = cur.pod && typeof cur.pod === 'object' ? (cur.pod as Record<string, unknown>) : {};
    const newSig = typeof sig === 'string' && sig.startsWith('data:image/') && sig.length < 400000 ? sig : had.sig;
    next.pod = { ...had, ...rest, ...(newSig ? { sig: newSig } : {}) };
  }
  if (sent.decl && typeof sent.decl === 'object') next.decl = mergeDriverDecl(cur.decl, sent.decl as Record<string, unknown>);
  // The regos the driver gave on the declaration fill in the booking's own Truck rego, Trailer and Truck type when the office left them blank.
  if (next.decl && typeof next.decl === 'object') {
    const A = ((next.decl as Record<string, unknown>).a ?? {}) as Record<string, unknown>;
    const blank = (k: string) => !String(next[k] ?? '').trim();
    for (const k of ['rego', 'trailer', 'trailer2'] as const) {
      const v = str(A[k], 20);
      if (v && blank(k)) next[k] = v.toUpperCase();
    }
    const tt = A.combo === 'B Double' ? 'B-double' : A.combo === 'Single' ? 'Single' : '';
    if (tt && blank('ttype')) next.ttype = tt;
    // The company the driver typed fills a blank carrier; the office then adds it to the carrier list or matches it (Carriers & customers).
    const co = str(A.company, 80)?.trim();
    if (co && blank('carrier')) { next.carrier = co; next.carrierBy = 'driver'; }
  }
  // History: keep the office's list and add what the phone appended (at most a few lines a save).
  const had = Array.isArray(cur.history) ? cur.history : [];
  const got = Array.isArray(sent.history) ? sent.history : [];
  const added = got.slice(-3).filter((h) => h && typeof h === 'object' && !had.some((x) => JSON.stringify(x) === JSON.stringify(h)));
  next.history = [
    ...had,
    ...added.map((h) => ({ t: Number((h as { t?: unknown }).t) || Date.now(), what: str((h as { what?: unknown }).what, 200) ?? '', by: str((h as { by?: unknown }).by, 80) || driverName || 'Driver' })),
  ];
  return next;
}

// The driver declaration: the driver fills in sections A to D. Section E is the office's sign-off, so it is never taken from a phone.
function mergeDriverDecl(cur: unknown, sent: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...(cur && typeof cur === 'object' ? (cur as Record<string, unknown>) : {}) };
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
  const clean = (o: Record<string, unknown>, max: number) => {
    const r: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o).slice(0, 20)) {
      if (typeof v === 'string') r[k.slice(0, 20)] = v.slice(0, max);
      else if (typeof v === 'number' && Number.isFinite(v)) r[k.slice(0, 20)] = v;
    }
    return r;
  };
  const a = obj(sent.a), b = obj(sent.b), c = obj(sent.c), d = obj(sent.d);
  if (a) out.a = clean(a, 120);
  if (b) out.b = clean(b, 10);
  if (typeof sent.at === 'number' && Number.isFinite(sent.at)) out.at = sent.at;
  // Section C declared Yes up front on arrival (0 once the driver comes back and answers it themselves).
  if (typeof sent.pre === 'number' && Number.isFinite(sent.pre)) out.pre = sent.pre;
  if (c) out.c = clean(c, 10);
  if (d) {
    const had = (out.d as Record<string, unknown> | undefined)?.sig;
    const sig = typeof d.sig === 'string' && d.sig.startsWith('data:image/') && d.sig.length < 400000 ? d.sig : typeof had === 'string' ? had : undefined;
    out.d = { dep: typeof d.dep === 'number' && Number.isFinite(d.dep) && d.dep >= 0 ? d.dep : Date.now(), name: str(d.name, 80) ?? '', ...(sig ? { sig } : {}) };
  }
  return out;
}

// A driver finishing the site induction: add (or replace) only their own driver record.
export function addInductedDriver(lists: Record<string, unknown> | null, rec: Record<string, unknown>) {
  const lic = str(rec.lic, 30);
  const name = str(rec.name, 80);
  if (!lic || !name) return null;
  const base = lists ?? { carriers: [], suppliers: [] };
  const drivers = Array.isArray(base.drivers) ? (base.drivers as { lic?: string; ind?: string }[]) : [];
  const had = drivers.find((d) => d.lic === lic);
  // A driver doing the induction again keeps their induction number.
  const clean = { lic, name, phone: str(rec.phone, 30) ?? '', carrier: str(rec.carrier, 80) ?? '', inducted: Date.now(), site: str(rec.site, 120) ?? '', ...(had?.ind ? { ind: had.ind } : {}) };
  // The rules the driver had on screen and the words they ticked. Each version is kept once, and the driver points to it.
  const rules = (Array.isArray(rec.rules) ? rec.rules : []).slice(0, 80).map((r) => str(r, 400)?.trim()).filter((r): r is string => !!r);
  const say = str(rec.say, 300) ?? '';
  if (rules.length && say) {
    const agreed = crypto.createHash('sha256').update(JSON.stringify([say, rules])).digest('base64url').slice(0, 12);
    const sets = (base.indSets ?? {}) as Record<string, unknown>;
    return { ...base, indSets: { ...sets, [agreed]: sets[agreed] ?? { rules, say } }, drivers: numberInductions([...drivers.filter((d) => d.lic !== lic), { ...clean, agreed }]).drivers };
  }
  return { ...base, drivers: numberInductions([...drivers.filter((d) => d.lic !== lic), clean]).drivers };
}

// Every inducted driver gets an induction number (IND-0001, IND-0002, ...), in the order they were inducted.
// Numbers are never reused or changed once given.
export function numberInductions<T extends Record<string, unknown>>(drivers: T[]) {
  let top = 0;
  for (const d of drivers) {
    const m = /^IND-(\d+)$/.exec(String(d.ind ?? ''));
    if (m) top = Math.max(top, Number(m[1]));
  }
  const missing = drivers.filter((d) => !d.ind).sort((a, b) => Number(a.inducted ?? 0) - Number(b.inducted ?? 0));
  if (!missing.length) return { drivers, changed: false };
  const give = new Map(missing.map((d) => [d, 'IND-' + String(++top).padStart(4, '0')]));
  return { drivers: drivers.map((d) => (give.has(d) ? { ...d, ind: give.get(d) } : d)), changed: true };
}

// Give numbers to drivers inducted before induction numbers existed. Saves only when something changed.
export async function ensureInductionNumbers(store: Store, lists: Record<string, unknown> | null) {
  if (!lists || !Array.isArray(lists.drivers)) return lists;
  const r = numberInductions(lists.drivers as Record<string, unknown>[]);
  if (!r.changed) return lists;
  const next = { ...lists, drivers: r.drivers };
  await store.put('settings', 'docklists', { ...next, id: 'docklists' }, 'Numbered automatically');
  return next;
}

// ---- Booking requests (Requesters, and carriers using a booking link) ----

export async function nextBookingNo() {
  const { appts } = await dockStore().all();
  return Math.max(300, ...appts.map((a) => Number(a.no) || 0)) + 1;
}

// A new request, built only from the fields a requester may fill in. The server sets the number, status and bay.
export function bookingRequest(id: string, d: Record<string, unknown>, by: string): { error: string } | { booking: Doc } {
  const str = (v: unknown, n = 200) => (typeof v === 'string' ? v.slice(0, n) : '');
  if (!str(d.carrier).trim() || !/^\d{4}-\d{2}-\d{2}$/.test(str(d.date)) || !/^\d{2}:\d{2}$/.test(str(d.start))) return { error: 'Add the carrier, date and preferred time.' };
  const t = Date.now();
  const task = ['Unload', 'Load', 'Cross-dock'].includes(str(d.task)) ? str(d.task) : 'Unload';
  const dur = [30, 45, 60, 90, 120, 150, 180, 240].includes(Number(d.duration)) ? Number(d.duration) : 60;
  const pallets = d.pallets === '' || d.pallets == null ? '' : Math.max(0, Math.min(999, Number(d.pallets) || 0));
  return {
    booking: {
      id, created: t, task, carrier: str(d.carrier).trim(), supplier: str(d.supplier).trim(), dest: task === 'Load' ? str(d.dest).trim() : '', ref: str(d.ref), jobref: str(d.jobref), pallets, ptype: str(d.ptype, 40) || 'CHEP',
      date: str(d.date), start: str(d.start), duration: dur, door: '', driver: str(d.driver), phone: str(d.phone, 40), rego: str(d.rego, 20).toUpperCase(), ttype: str(d.ttype, 40), trailer: '', notes: str(d.notes, 2000),
      status: 'Requested', reqBy: by, req: { by, t }, steps: {}, docs: [], pod: null,
      history: [{ t, what: 'Booking requested', by }, { t, what: `Time requested: ${str(d.date)} ${str(d.start)} for ${dur} mins`, by }],
    },
  };
}

// ---- When someone's name changes ----

// A booking the forklift operator has finished. It keeps the name it was signed with.
export const jobDone = (a: Doc) => {
  const steps = (a.steps ?? {}) as Record<string, unknown>;
  const fk = a.fk as Record<string, unknown> | undefined;
  return ['Completed', 'Cancelled', 'No-show'].includes(String(a.status)) || !!steps.signed || !!(steps.loaded && (!fk || fk.sheetAt));
};

// The booking with this person's new name on whatever says whose job it is, or null if nothing changes.
// History lines and signed declarations are records of what was signed at the time, so they are left alone.
export function renameInBooking(a: Doc, from: string, to: string): Doc | null {
  const next: Doc = { ...a };
  let changed = false;
  if (a.reqBy === from) {
    next.reqBy = to;
    changed = true;
  }
  // Otherwise a job they've acknowledged would pop up again under the new name.
  if (Array.isArray(a.ack) && a.ack.some((x) => x?.by === from)) {
    next.ack = a.ack.map((x) => (x?.by === from ? { ...x, by: to } : x));
    changed = true;
  }
  if (!jobDone(a)) {
    if (a.forklift === from) {
      next.forklift = to;
      changed = true;
    }
    for (const [k, f] of [['fk', 'by'], ['fkHand', 'from']] as const) {
      const v = a[k] as Record<string, unknown> | undefined;
      if (v && typeof v === 'object' && v[f] === from) {
        next[k] = { ...v, [f]: to };
        changed = true;
      }
    }
  }
  return changed ? next : null;
}

export function renameOnBay(d: Doc, from: string, to: string): Doc | null {
  const ops = bayOps(d);
  if (!ops.includes(from)) return null;
  const next = [...new Set(ops.map((n) => (n === from ? to : n)))];
  return { ...d, ops: next, op: next[0] ?? '' };
}

// Carry a changed name through to the bays, jobs in progress and booking requests.
export async function renameInDock(from: string, to: string, by?: string) {
  const st = dockStore();
  const data = await st.all();
  for (const [col, docs, fix] of [['docks', data.docks, renameOnBay], ['appts', data.appts, renameInBooking]] as const) {
    for (const d of docs) {
      if (!fix(d, from, to)) continue;
      // Read it again just before saving, so a change made on a tablet in the meantime isn't lost.
      const cur = await st.get(col, d.id);
      const next = cur && fix(cur, from, to);
      if (next) await st.put(col, d.id, next, by);
    }
  }
}
