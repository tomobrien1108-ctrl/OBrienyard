import 'server-only';
import crypto from 'node:crypto';
import { after } from 'next/server';
import { cookies, headers } from 'next/headers';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { logAdmin } from './dock-log';
import { supabaseServiceKey, supabaseUrl } from './env';

// Security log: who signed in (or tried to), from where, what they were refused, and what they deleted.
// Each event is checked against a few simple rules as it is saved; anything that looks wrong gets a
// level ('watch' or 'alert') and a plain-words reason. Super users see them at /security.
//
// Saving happens after the answer has gone back (next/server after()), and never throws, so the log
// can't slow down or break a sign-in or a save.

export type Kind =
  | 'login-ok'
  | 'login-failed'
  | 'login-locked'
  | 'device-refused' // name + PIN tried on a device that isn't a registered yard tablet
  | 'access-refused' // the server said no to something (Forklift view outside its bay, view only saving, …)
  | 'delete' // a booking, bay or list removed in the dock app
  | 'edit' // a booking changed in the dock app (only counted, to spot mass changes)
  | 'gate-out' // a container gated out on the yard board
  | 'staff-changed'
  | 'staff-removed'
  | 'tablet-registered'
  | 'tablet-removed'
  | 'tv-added' // a bookings TV connected or cut off
  | 'tv-removed'
  | 'driver-login-failed';
export type Level = 'info' | 'watch' | 'alert';

export type SecEvent = {
  id: number;
  at: string;
  kind: Kind;
  level: Level;
  flag: string | null;
  staff_id: string | null;
  staff_name: string | null;
  detail: string | null;
  ip: string | null;
  country: string | null;
  agent: string | null;
  tablet: boolean | null;
  reviewed_at: string | null;
  reviewed_by: string | null;
};

// These are changes too, so they also go in the dock app's change log.
const CHANGES: Kind[] = ['staff-changed', 'staff-removed', 'tablet-registered', 'tablet-removed', 'tv-added', 'tv-removed'];

type In = { kind: Kind; staffId?: string | null; name?: string | null; detail?: string | null; role?: string | null; admin?: boolean; tablet?: boolean };
type Ctx = { ip: string | null; country: string | null; agent: string | null; newBrowser: boolean };

// ---------- Settings (Vercel environment variables, all optional) ----------
const TZ = 'Australia/Melbourne';
// Quiet hours, yard time, as "start-end" in 24h hours. Sign-ins inside them are flagged. Default 10pm to 5am.
function quietHours(): [number, number] | null {
  const v = (process.env.SECURITY_QUIET_HOURS ?? '22-5').trim();
  if (v === '' || v === 'off') return null;
  const m = v.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  return m ? [Number(m[1]) % 24, Number(m[2]) % 24] : [22, 5];
}
// Countries sign-ins are expected from (Vercel tells us the country). Anything else is an alert.
const countries = () => (process.env.SECURITY_COUNTRIES ?? 'AU').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);

// Thresholds.
const FAIL_WINDOW = 15; // minutes
const FAILS_ONE_PERSON = 3; // wrong PIN/password for one person in the window: watch
const FAILS_ONE_PLACE = 5; // wrong tries from one IP in the window: alert
const NAMES_ONE_PLACE = 3; // different names tried from one IP in the window: alert (guessing across names)
const REFUSED_WINDOW = 10;
const REFUSED_MANY = 5; // refusals for one person in 10 minutes: alert
const BULK_WINDOW = 10;
const BULK_DELETES = 10; // deletes by one person in 10 minutes
const BULK_EDITS = 60; // booking changes by one person in 10 minutes
const BULK_GATEOUTS = 15; // gate outs by one person in 10 minutes
const KEEP_DAYS = 90;

export const yardHour = (d = new Date()) => Number(new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(d)) % 24;
export function inQuietHours(d = new Date()) {
  const q = quietHours();
  if (!q) return false;
  const h = yardHour(d);
  const [a, b] = q;
  return a === b ? false : a < b ? h >= a && h < b : h >= a || h < b;
}

// ---------- Where the request came from ----------
const BROWSER = 'yard_browser';
async function context(kind: Kind): Promise<Ctx> {
  const h = await headers();
  const ip = (h.get('x-real-ip') || h.get('x-forwarded-for')?.split(',')[0] || '').trim().slice(0, 64) || null;
  const country = (h.get('x-vercel-ip-country') || '').trim().toUpperCase().slice(0, 4) || null;
  const agent = (h.get('user-agent') || '').slice(0, 300) || null;
  // A random id kept in the browser, so a sign-in from a browser never seen before can be spotted.
  let newBrowser = false;
  if (kind === 'login-ok') {
    const jar = await cookies();
    if (!jar.get(BROWSER)?.value) {
      newBrowser = true;
      jar.set(BROWSER, crypto.randomUUID(), { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: 395 * 86400 });
    }
  }
  return { ip, country, agent, newBrowser };
}

// ---------- Storage ----------
type Row = Omit<SecEvent, 'id'>;
interface Log {
  insert(r: Row): Promise<void>;
  // How many events (and which names) match, since a time.
  recent(f: { kind: Kind | Kind[]; ip?: string; name?: string; since: string }): Promise<{ n: number; names: string[] }>;
  list(f: { since: string; onlyFlagged?: boolean; open?: boolean; name?: string; limit: number }): Promise<SecEvent[]>;
  openCount(): Promise<number>;
  review(ids: number[] | 'all', by: string): Promise<void>;
  prune(before: string): Promise<void>;
}

class DbLog implements Log {
  constructor(private db: SupabaseClient) {}
  async insert(r: Row) {
    const { error } = await this.db.from('security_events').insert(r);
    if (error) throw error;
  }
  async recent(f: { kind: Kind | Kind[]; ip?: string; name?: string; since: string }) {
    let q = this.db.from('security_events').select('staff_name').gte('at', f.since).limit(500);
    q = Array.isArray(f.kind) ? q.in('kind', f.kind) : q.eq('kind', f.kind);
    if (f.ip) q = q.eq('ip', f.ip);
    if (f.name) q = q.eq('staff_name', f.name);
    const { data, error } = await q;
    if (error) throw error;
    const rows = (data ?? []) as { staff_name: string | null }[];
    return { n: rows.length, names: [...new Set(rows.map((r) => r.staff_name).filter((x): x is string => !!x))] };
  }
  async list(f: { since: string; onlyFlagged?: boolean; open?: boolean; name?: string; limit: number }) {
    let q = this.db.from('security_events').select('*').gte('at', f.since).order('at', { ascending: false }).limit(f.limit);
    if (f.onlyFlagged || f.open) q = q.neq('level', 'info');
    if (f.open) q = q.is('reviewed_at', null);
    if (f.name) q = q.eq('staff_name', f.name);
    const { data, error } = await q;
    if (error) throw error;
    return (data ?? []) as SecEvent[];
  }
  async openCount() {
    const { count, error } = await this.db.from('security_events').select('id', { count: 'exact', head: true }).neq('level', 'info').is('reviewed_at', null);
    if (error) throw error;
    return count ?? 0;
  }
  async review(ids: number[] | 'all', by: string) {
    let q = this.db.from('security_events').update({ reviewed_at: new Date().toISOString(), reviewed_by: by }).neq('level', 'info').is('reviewed_at', null);
    if (ids !== 'all') q = q.in('id', ids);
    const { error } = await q;
    if (error) throw error;
  }
  async prune(before: string) {
    await this.db.from('security_events').delete().lt('at', before);
  }
}

// Demo mode (no database): kept in memory until the server restarts.
class MemoryLog implements Log {
  rows: SecEvent[] = [];
  next = 1;
  async insert(r: Row) {
    this.rows.unshift({ ...r, id: this.next++ });
    this.rows.length = Math.min(this.rows.length, 5000);
  }
  async recent(f: { kind: Kind | Kind[]; ip?: string; name?: string; since: string }) {
    const kinds = Array.isArray(f.kind) ? f.kind : [f.kind];
    const rows = this.rows.filter((r) => kinds.includes(r.kind) && r.at >= f.since && (!f.ip || r.ip === f.ip) && (!f.name || r.staff_name === f.name));
    return { n: rows.length, names: [...new Set(rows.map((r) => r.staff_name).filter((x): x is string => !!x))] };
  }
  async list(f: { since: string; onlyFlagged?: boolean; open?: boolean; name?: string; limit: number }) {
    return this.rows.filter((r) => r.at >= f.since && (!(f.onlyFlagged || f.open) || r.level !== 'info') && (!f.open || !r.reviewed_at) && (!f.name || r.staff_name === f.name)).slice(0, f.limit);
  }
  async openCount() {
    return this.rows.filter((r) => r.level !== 'info' && !r.reviewed_at).length;
  }
  async review(ids: number[] | 'all', by: string) {
    const now = new Date().toISOString();
    for (const r of this.rows) if (r.level !== 'info' && !r.reviewed_at && (ids === 'all' || ids.includes(r.id))) Object.assign(r, { reviewed_at: now, reviewed_by: by });
  }
  async prune(before: string) {
    this.rows = this.rows.filter((r) => r.at >= before);
  }
}

const g = globalThis as unknown as { __secLog?: Log };
export function securityLog(): Log {
  if (g.__secLog) return g.__secLog;
  const url = supabaseUrl();
  const key = supabaseServiceKey();
  g.__secLog = url && key ? new DbLog(createClient(url, key, { auth: { persistSession: false } })) : new MemoryLog();
  return g.__secLog;
}

// ---------- The rules ----------
const ago = (min: number) => new Date(Date.now() - min * 60e3).toISOString();
const who = (e: In) => e.name || 'Someone';
const hourText = (d = new Date()) => new Intl.DateTimeFormat('en-AU', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(d);

// Exported for testing: decide the level and reason for an event, given the log so far.
export async function judge(log: Log, e: In, c: Ctx, now = new Date()): Promise<{ level: Level; flag: string | null }> {
  const flags: { level: Level; why: string }[] = [];
  const add = (level: Level, why: string) => flags.push({ level, why });
  const foreign = c.country && !countries().includes(c.country);

  switch (e.kind) {
    case 'login-failed':
    case 'driver-login-failed': {
      const kinds: Kind[] = ['login-failed', 'driver-login-failed', 'login-locked', 'device-refused'];
      if (c.ip) {
        const place = await log.recent({ kind: kinds, ip: c.ip, since: ago(FAIL_WINDOW) });
        const n = place.n + 1;
        const names = new Set([...place.names, ...(e.name ? [e.name] : [])]);
        // Alert when a limit is first reached; after that each further try is still flagged, as 'watch'.
        const fresh = names.size === NAMES_ONE_PLACE && !place.names.includes(e.name ?? '') ? true : n === FAILS_ONE_PLACE;
        if (names.size >= NAMES_ONE_PLACE) add(fresh ? 'alert' : 'watch', `Wrong PINs or passwords tried on ${names.size} different names from the same place in ${FAIL_WINDOW} minutes`);
        else if (n >= FAILS_ONE_PLACE) add(fresh ? 'alert' : 'watch', `${n} wrong sign-ins from the same place in ${FAIL_WINDOW} minutes`);
      }
      if (e.detail?.startsWith('Right password')) add('watch', `Right password but wrong app code for ${who(e)}. Someone else may know their password`);
      if (e.name) {
        const mine = await log.recent({ kind: e.kind, name: e.name, since: ago(FAIL_WINDOW) });
        if (mine.n + 1 >= FAILS_ONE_PERSON) add('watch', `${mine.n + 1} wrong tries for ${e.name} in ${FAIL_WINDOW} minutes`);
      } else if (e.kind === 'login-failed') {
        add('watch', 'Sign-in tried with an email that is not set up');
      }
      break;
    }
    case 'login-locked':
      add('alert', `${who(e)} was locked out after too many wrong tries`);
      break;
    case 'device-refused':
      add('watch', `PIN sign-in for ${who(e)} tried on a device that isn't a yard tablet`);
      break;
    case 'access-refused': {
      const many = e.name ? (await log.recent({ kind: 'access-refused', name: e.name, since: ago(REFUSED_WINDOW) })).n + 1 : 1;
      if (many >= REFUSED_MANY) add(many % REFUSED_MANY === 0 ? 'alert' : 'watch', `${who(e)} was refused ${many} times in ${REFUSED_WINDOW} minutes`);
      else if (e.role === 'forklift') add('watch', `Forklift sign-in for ${who(e)} tried something outside the Forklift screen`);
      else add('watch', `${who(e)} tried something their sign-in doesn't allow`);
      break;
    }
    case 'login-ok': {
      if (inQuietHours(now)) add('watch', `${who(e)} signed in at ${hourText(now)}, outside normal hours`);
      if (e.name) {
        const fails = await log.recent({ kind: ['login-failed', 'login-locked'], name: e.name, since: ago(FAIL_WINDOW) });
        if (fails.n >= FAILS_ONE_PERSON) add('watch', `${e.name} signed in after ${fails.n} wrong tries`);
      }
      if (c.newBrowser && e.admin && !e.tablet) add('watch', `Super user ${who(e)} signed in on a new computer or browser`);
      break;
    }
    case 'delete':
    case 'edit':
    case 'gate-out': {
      const limit = e.kind === 'delete' ? BULK_DELETES : e.kind === 'edit' ? BULK_EDITS : BULK_GATEOUTS;
      const words = e.kind === 'delete' ? 'deleted' : e.kind === 'edit' ? 'changed' : 'gated out';
      const what = e.kind === 'gate-out' ? 'containers' : e.kind === 'edit' ? 'bookings' : 'items';
      const n = e.name ? (await log.recent({ kind: e.kind, name: e.name, since: ago(BULK_WINDOW) })).n + 1 : 1;
      // Flag when the count reaches the limit, then again at each further multiple, not on every row.
      if (n >= limit && n % limit === 0) add('alert', `${who(e)} ${words} ${n} ${what} in ${BULK_WINDOW} minutes`);
      else if (e.kind === 'delete' && inQuietHours(now)) add('watch', `${who(e)} deleted something at ${hourText(now)}, outside normal hours`);
      break;
    }
    case 'staff-removed':
    case 'tablet-registered':
    case 'tablet-removed':
    case 'tv-added':
    case 'tv-removed':
      add('watch', e.detail || e.kind);
      break;
    case 'staff-changed':
      if (e.detail && /Super user|password|email|code app/i.test(e.detail)) add('watch', e.detail);
      break;
  }
  if (foreign && (e.kind === 'login-ok' || e.kind.endsWith('failed'))) add('alert', `Sign-in from outside Australia (${c.country})`);

  if (!flags.length) return { level: 'info', flag: null };
  const level: Level = flags.some((f) => f.level === 'alert') ? 'alert' : 'watch';
  return { level, flag: flags.map((f) => f.why).join(' · ') };
}

// Note an event. Reads where the request came from now; checks and saves it after the answer is sent.
export async function track(e: In) {
  try {
    const c = await context(e.kind);
    const save = async () => {
      const log = securityLog();
      const now = new Date();
      const { level, flag } = await judge(log, e, c, now);
      await log.insert({
        at: now.toISOString(), kind: e.kind, level, flag,
        staff_id: e.staffId ?? null, staff_name: e.name ?? null, detail: e.detail?.slice(0, 300) ?? null,
        ip: c.ip, country: c.country, agent: c.agent, tablet: e.tablet ?? null, reviewed_at: null, reviewed_by: null,
      });
      if (CHANGES.includes(e.kind) && e.detail) await logAdmin(e.name, e.detail, { key: `s/${now.getTime()}/${e.kind}`, at: now });
      if (level === 'alert') console.warn('[security alert]', flag);
      // Now and then, clear out old rows.
      if (Math.random() < 0.01) await log.prune(new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString());
    };
    try {
      after(() => save().catch((err) => console.error('[security log]', err)));
    } catch {
      await save().catch((err) => console.error('[security log]', err));
    }
  } catch (err) {
    console.error('[security log]', err);
  }
}
