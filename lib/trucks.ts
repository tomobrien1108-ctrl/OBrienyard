import 'server-only';
import bcrypt from 'bcryptjs';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { supabaseServiceKey, supabaseUrl } from './env';

// Storage for the Driver portal (truck bookings, dispatch timeline and the drivers' phone app).
// It shares the dock_docs table with Dock bookings, in its own collections:
//   'tjob'    one document per job (booking)
//   'tdriver' one document per driver: name, today's truck and trailers, and a hashed PIN for the phone app
//   'tfleet'  one document, 'lists': trucks, trailers, customers and locations

export type TCol = 'tjob' | 'tdriver' | 'tfleet';
export type Doc = Record<string, unknown> & { id: string };
type Row = { col: string; id: string; data: unknown; updated_at?: string };

type Store = {
  list(col: TCol, since?: string): Promise<Doc[]>;
  ids(col: TCol): Promise<string[]>;
  get(col: TCol, id: string): Promise<Doc | null>;
  put(col: TCol, id: string, data: Doc): Promise<void>;
  del(col: TCol, id: string): Promise<void>;
};

const asDoc = (r: { id: string; data: unknown }) => ({ ...(r.data as object), id: r.id }) as Doc;

class SupabaseTrucks implements Store {
  constructor(private db: SupabaseClient) {}
  async list(col: TCol, since?: string) {
    const out: Doc[] = [];
    for (let from = 0; ; from += 1000) {
      let q = this.db.from('dock_docs').select('id,data').eq('col', col);
      if (since) q = q.gt('updated_at', since);
      const { data, error } = await q.order('id').range(from, from + 999);
      if (error) throw new Error(error.message);
      out.push(...(data ?? []).map(asDoc));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
  async ids(col: TCol) {
    const out: string[] = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await this.db.from('dock_docs').select('id').eq('col', col).order('id').range(from, from + 999);
      if (error) throw new Error(error.message);
      out.push(...(data ?? []).map((r) => r.id as string));
      if (!data || data.length < 1000) break;
    }
    return out;
  }
  async get(col: TCol, id: string) {
    const { data, error } = await this.db.from('dock_docs').select('data').eq('col', col).eq('id', id).maybeSingle();
    if (error) throw new Error(error.message);
    return data ? asDoc({ id, data: data.data }) : null;
  }
  async put(col: TCol, id: string, data: Doc) {
    const { error } = await this.db.from('dock_docs').upsert({ col, id, data, updated_at: new Date().toISOString() });
    if (error) throw new Error(error.message);
  }
  async del(col: TCol, id: string) {
    const { error } = await this.db.from('dock_docs').delete().eq('col', col).eq('id', id);
    if (error) throw new Error(error.message);
  }
}

// Demo mode (no database): kept in memory until the server restarts.
class MemoryTrucks implements Store {
  private docs = new Map<string, Row>();
  async list(col: TCol, since?: string) {
    return [...this.docs.values()].filter((r) => r.col === col && (!since || (r.updated_at ?? '') > since)).map((r) => structuredClone(asDoc(r)));
  }
  async ids(col: TCol) {
    return [...this.docs.values()].filter((r) => r.col === col).map((r) => r.id);
  }
  async get(col: TCol, id: string) {
    const r = this.docs.get(col + '/' + id);
    return r ? structuredClone(asDoc(r)) : null;
  }
  async put(col: TCol, id: string, data: Doc) {
    this.docs.set(col + '/' + id, { col, id, data: structuredClone(data), updated_at: new Date().toISOString() });
  }
  async del(col: TCol, id: string) {
    this.docs.delete(col + '/' + id);
  }
}

const g = globalThis as unknown as { __truckStore?: Store };
export function truckStore(): Store {
  if (g.__truckStore) return g.__truckStore;
  const url = supabaseUrl();
  const key = supabaseServiceKey();
  g.__truckStore = url && key ? new SupabaseTrucks(createClient(url, key, { auth: { persistSession: false } })) : new MemoryTrucks();
  return g.__truckStore;
}

// ---- Helpers shared by the office and driver routes ----

export const isId = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id);
export const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '');
export const sydDate = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
export const sydTime = (d = new Date()) => d.toLocaleTimeString('en-GB', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hour12: false });
// "16/12 14:05": how the history list shows a time
export const stamp = (d = new Date()) => {
  const [y, m, day] = sydDate(d).split('-');
  void y;
  return `${day}/${m} ${sydTime(d)}`;
};

export const STATUSES = ['booked', 'alloc', 'acc', 'prog', 'site', 'late', 'done', 'canc'] as const;
export const STEPS = ['Job started', 'Departed depot', 'Arrived at site', 'Loading', 'Depart site', 'En route to delivery', 'Delivered'];

// A driver as the office sees it: never the PIN.
export function publicDriver(d: Doc) {
  return { id: d.id, name: str(d.name, 80), truck: str(d.truck, 20), trailers: str(d.trailers, 40), phone: str(d.phone, 30), active: d.active !== false, hasPin: typeof d.pinHash === 'string' };
}

// Office fields a booking may hold. Anything else sent is ignored.
const TEXT_FIELDS: Record<string, number> = { task: 20, cust: 80, loc: 80, tr: 40, date: 10, start: 5, notes: 2000, drv: 64, co: 40, st: 10 };
export function cleanJobPatch(p: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  for (const [k, max] of Object.entries(TEXT_FIELDS)) if (typeof p[k] === 'string') out[k] = (p[k] as string).slice(0, max);
  if (out.st !== undefined && !(STATUSES as readonly string[]).includes(out.st as string)) delete out.st;
  if (out.date !== undefined && out.date !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(out.date as string)) delete out.date;
  if (out.start !== undefined && out.start !== '' && !/^\d{2}:\d{2}$/.test(out.start as string)) delete out.start;
  if (typeof p.dur === 'number' && p.dur > 0 && p.dur <= 24 * 60) out.dur = Math.round(p.dur);
  if (Array.isArray(p.plt)) out.plt = p.plt.slice(0, 3).map((x) => str(String(x ?? ''), 8));
  if (Array.isArray(p.docs))
    out.docs = p.docs
      .filter((d) => d && typeof d === 'object' && typeof (d as { url?: unknown }).url === 'string' && /^\/api\/dock\/files\/[0-9a-f-]{36}$/.test((d as { url: string }).url))
      .slice(0, 30)
      .map((d) => ({ name: str((d as { name?: unknown }).name, 120) || 'Document', url: (d as { url: string }).url, at: str((d as { at?: unknown }).at, 20) }));
  return out;
}

// The next job number (1001 upwards), skipping any already taken.
export async function nextJobNo() {
  const st = truckStore();
  const all = await st.list('tjob');
  let job = Math.max(1000, ...all.map((j) => Number(j.job) || 0)) + 1;
  while (await st.get('tjob', String(job))) job++;
  return job;
}

// A Dock bookings booking as Driver portal job fields: date, time, customer, pallets and notes.
// bay and site say where the truck picks up (or drops off), so the driver knows which bay to go to.
export function jobFieldsFromDock(a: Doc, bay: string, site: string) {
  const notes = str(a.notes, 1600);
  const deliver = (notes.match(/^Deliver to:\s*(.+)$/im) ?? [])[1]?.trim() ?? '';
  const isUnload = ['Unload', 'Container unload', 'Cross-dock unload'].includes(String(a.task));
  const where = [site, bay].filter(Boolean).join(', ');
  const head = [
    `Dock booking #${str(String(a.no ?? ''), 12)}${a.ref ? ' · ref ' + str(a.ref, 60) : ''}`,
    where ? (isUnload ? 'Drop off at ' : 'Pick up from ') + where : '',
    a.container ? 'Container: ' + str(a.container, 20) : '',
    a.carrier ? 'Carrier: ' + str(a.carrier, 80) : '',
  ].filter(Boolean);
  const pallets = Number(a.pallets);
  return cleanJobPatch({
    task: isUnload ? 'Unloading' : 'Loading',
    cust: str(a.supplier, 80),
    loc: isUnload ? where : deliver || where,
    date: typeof a.date === 'string' ? a.date : '',
    start: typeof a.start === 'string' ? a.start : '',
    dur: Number(a.duration) || 90,
    plt: [Number.isFinite(pallets) && pallets > 0 ? String(pallets) : '0', '0', '0'],
    tr: str(a.trailer, 40),
    notes: [...head, notes].filter(Boolean).join('\n'),
  });
}

export function addHist(job: Doc, what: string, who: string) {
  const h = Array.isArray(job.hist) ? (job.hist as unknown[]) : [];
  job.hist = [...h, [stamp(), what, who]].slice(-200);
}

// ---- Driver PINs ----
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;

export async function setDriverPin(d: Doc, pin: string) {
  d.pinHash = await bcrypt.hash(pin, 10);
  d.fails = 0;
  d.lockedUntil = 0;
  d.locks = 0;
}

export async function checkDriverPin(d: Doc, pin: string): Promise<'ok' | 'wrong' | 'locked' | 'nopin'> {
  if (typeof d.pinHash !== 'string' || d.active === false) return 'nopin';
  if (Number(d.lockedUntil) > Date.now()) return 'locked';
  const good = await bcrypt.compare(pin, d.pinHash).catch(() => false);
  if (good) {
    if (d.fails || d.lockedUntil || d.locks) await truckStore().put('tdriver', d.id, { ...d, fails: 0, locks: 0, lockedUntil: 0 });
    return 'ok';
  }
  const fails = (Number(d.fails) || 0) + 1;
  const locked = fails >= MAX_FAILS;
  // Each lock in a row lasts twice as long (15 min, 30, an hour… up to a day), so nobody can guess
  // a 4-number PIN by trying all day. A right PIN resets it.
  const locks = (Number(d.locks) || 0) + (locked ? 1 : 0);
  const mins = Math.min(LOCK_MINUTES * 2 ** Math.max(0, locks - 1), 24 * 60);
  await truckStore().put('tdriver', d.id, { ...d, fails: locked ? 0 : fails, locks, lockedUntil: locked ? Date.now() + mins * 60e3 : 0 });
  return locked ? 'locked' : 'wrong';
}

// What a driver's phone gets for one job: no office history or documents.
export function jobForDriver(j: Doc) {
  const keep = ['id', 'job', 'st', 'date', 'start', 'dur', 'task', 'cust', 'loc', 'plt', 'tr', 'notes', 'steps', 'pod'];
  const out: Record<string, unknown> = {};
  for (const k of keep) if (j[k] !== undefined) out[k] = j[k];
  return out;
}

const FILE_URL = /^\/api\/dock\/files\/[0-9a-f-]{36}$/;
const stepLabel = (j: Doc, k: number) => (k === 3 ? str(j.task, 20) || STEPS[3] : STEPS[k]);

// A driver (or the office, from the phone preview) moving a job along. Returns an error message, or null when done.
export function applyDriverAction(j: Doc, action: string, pod: unknown, who: string): string | null {
  if (j.st === 'done' || j.st === 'canc') return 'This job is already ' + (j.st === 'done' ? 'completed.' : 'cancelled.');
  const steps = Array.isArray(j.steps) ? (j.steps as string[]).slice() : [];
  const t = sydTime();
  if (action === 'start') {
    if (steps.length) return null;
    j.steps = [t];
    j.st = 'prog';
    addHist(j, 'Job started', who);
    return null;
  }
  if (action === 'step') {
    if (!steps.length) return 'Start the job first.';
    if (steps.length >= STEPS.length) return null;
    steps.push(t);
    j.steps = steps;
    if (steps.length === 3) j.st = 'site';
    else if (steps.length === 5) j.st = 'prog';
    addHist(j, stepLabel(j, steps.length - 1), who);
    return null;
  }
  if (action === 'complete') {
    if (steps.length < STEPS.length) return 'Finish the job steps first.';
    const p = (pod && typeof pod === 'object' ? pod : {}) as { name?: unknown; sig?: unknown; photos?: unknown; noPhoto?: unknown };
    const name = str(p.name, 80).trim();
    const sig = typeof p.sig === 'string' && FILE_URL.test(p.sig) ? p.sig : '';
    if (!name || !sig) return 'Add a signature and receiver name first.';
    const photos = Array.isArray(p.photos) ? p.photos.filter((u): u is string => typeof u === 'string' && FILE_URL.test(u)).slice(0, 6) : [];
    j.pod = { name, sig, photos, at: stamp(), ...(p.noPhoto === true && !photos.length ? { noPhoto: true } : {}) };
    j.st = 'done';
    addHist(j, 'Job completed, signed by ' + name, who);
    return null;
  }
  return 'Unknown action.';
}

// Jobs a driver's phone shows: theirs, from yesterday to tomorrow, not cancelled.
export function driverJobs(jobs: Doc[], driverId: string) {
  const day = (n: number) => sydDate(new Date(Date.now() + n * 86400000));
  const from = day(-1), to = day(1);
  return jobs.filter((j) => j.drv === driverId && j.st !== 'canc' && typeof j.date === 'string' && j.date >= from && j.date <= to && !!j.start);
}
