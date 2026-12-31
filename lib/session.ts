import 'server-only';
import { SignJWT, jwtVerify } from 'jose';
import { cookies } from 'next/headers';
import type { Session } from './types';
import { hasDatabase, sessionSecret } from './env';
import { getStore } from './store';
import crypto from 'node:crypto';
import { newCode } from './pair-code';

const COOKIE = 'yard_session';
const HOURS = 14; // one long shift

// Signs every cookie the server gives out (staff, tablets, drivers and TVs).
export function sessionKey() {
  const s = sessionSecret();
  if (!s) {
    if (hasDatabase()) throw new Error('No session secret available');
    return new TextEncoder().encode('demo-mode-only-not-secret');
  }
  return new TextEncoder().encode(s);
}

export async function createSession(s: Session, dev?: string | null) {
  // dev: the yard tablet this PIN sign in happened on, so unregistering that tablet ends it too.
  const token = await new SignJWT({ name: s.name, canMove: s.canMove, isAdmin: s.isAdmin, ...(dev ? { dev } : {}) })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(s.sub)
    .setIssuedAt()
    .setExpirationTime(`${HOURS}h`)
    .sign(sessionKey());
  (await cookies()).set(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: HOURS * 3600 });
}

export async function getSession(): Promise<Session | null> {
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey());
    if (payload.typ || !payload.sub) return null;
    if (typeof payload.dev === 'string' && !(await tabletKnown(payload.dev))) return null;
    return { sub: String(payload.sub), name: String(payload.name), canMove: payload.canMove === true, isAdmin: payload.isAdmin === true };
  } catch {
    return null;
  }
}

export async function clearSession() {
  (await cookies()).delete(COOKIE);
}

// A registered yard tablet: set once with a one-time code (see tabletByCode below), by a manager under
// Settings > This device, or by the yard tablet login.
// It lets the device use the quick name + PIN sign in.
// Every tablet is also on a list (settings 'yard-tablets'), so a Super user can unregister a lost one from any
// computer: its PINs stop working and anyone signed in on it is signed out within a few seconds.
// Browsers cap cookies at 400 days, so each PIN sign in starts the time again (renewDevice).
const DEVICE = 'yard_device';
const DEVICE_DAYS = 395;
const TABLETS = 'yard-tablets';
// code: set up with a one-time code. waiting: a Super user typed the code in, but the tablet hasn't picked it up yet.
export type Tablet = { id: string; name: string; by: string; at: string; seen?: string; seenBy?: string; out?: string; code?: string; waiting?: boolean };
type Tablets = { list: Tablet[]; legacyOff?: boolean };

// Read at most every 10 seconds per server, since every request from a tablet checks it.
let cached: { at: number; v: Tablets } | null = null;
export async function tablets(fresh = false): Promise<Tablets> {
  if (!fresh && cached && Date.now() - cached.at < 10_000) return cached.v;
  const v = (await getStore().getSetting<Tablets>(TABLETS)) ?? { list: [] };
  if (!Array.isArray(v.list)) v.list = [];
  cached = { at: Date.now(), v };
  return v;
}
async function saveTablets(v: Tablets) {
  await getStore().setSetting(TABLETS, v);
  cached = { at: Date.now(), v };
}
async function tabletKnown(id: string) {
  const has = (v: Tablets) => v.list.some((t) => t.id === id && !t.waiting);
  // Not on the saved copy: look again, as another server may have only just added it.
  return has(await tablets()) || has(await tablets(true));
}

function kindOf(ua: string) {
  if (/iPad|Macintosh.*Mobile/i.test(ua)) return 'iPad';
  if (/Android/i.test(ua)) return 'Android tablet';
  if (/Windows/i.test(ua)) return 'Windows';
  if (/iPhone/i.test(ua)) return 'iPhone';
  return 'Tablet';
}

async function issueDevice(id: string, by: string) {
  const token = await new SignJWT({ typ: 'device', by, id }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(`${DEVICE_DAYS}d`).sign(sessionKey());
  (await cookies()).set(DEVICE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: DEVICE_DAYS * 86400 });
}

const nextName = (v: Tablets) => `Tablet ${v.list.reduce((m, t) => Math.max(m, Number(/^Tablet (\d+)/.exec(t.name)?.[1]) || 0), 0) + 1}`;

async function addTablet(by: string, ua: string, note = '') {
  const v = await tablets(true);
  const id = crypto.randomUUID();
  v.list = [...v.list, { id, name: `${nextName(v)} · ${kindOf(ua)}${note}`, by, at: new Date().toISOString() }];
  await saveTablets(v);
  return id;
}

export async function registerDevice(by: string, ua = '') {
  const old = await currentDevice();
  if (old) return old; // already registered
  await issueDevice(await addTablet(by, ua), by);
}

// ---- Setting up a tablet with a one-time code, so no Super user signs in on it ----
// The tablet (/tablet) shows a code, held in its own signed cookie. A Super user types the code in on their own device,
// which puts the tablet on the list as waiting. Next time the tablet asks, it gets its cookie. The code alone is no use
// on another device, and it runs out after 15 minutes.
const CODE = 'yard_device_code';
const CODE_MINS = 15;
const runOut = (t: Tablet) => !!t.waiting && Date.now() - Date.parse(t.at) > CODE_MINS * 60e3;

// Every tablet to show under Settings, leaving out mistyped codes that no tablet picked up.
export const tabletList = async () => (await tablets(true)).list.filter((t) => !runOut(t));

// A Super user typed in a tablet's code. False if that code was already used.
export async function approveTablet(code: string, name: string, by: string) {
  const v = await tablets(true);
  if (v.list.some((t) => t.code === code)) return false;
  v.list = v.list.filter((t) => !runOut(t));
  v.list = [...v.list, { id: crypto.randomUUID(), name: name || nextName(v), by, at: new Date().toISOString(), code, waiting: true }];
  await saveTablets(v);
  return true;
}

async function codeCookie() {
  const token = (await cookies()).get(CODE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey());
    return payload.typ === CODE ? String(payload.code) : null;
  } catch {
    return null;
  }
}

// The tablet asks: am I in yet? If not, the code to show. added: this tablet, the first time it's let in.
export async function tabletByCode(ua: string): Promise<{ code: string } | { added: Tablet | null }> {
  if (await currentDevice()) return { added: null };
  const mine = await codeCookie();
  if (!mine) {
    const code = newCode();
    const token = await new SignJWT({ typ: CODE, code }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(`${CODE_MINS}m`).sign(sessionKey());
    (await cookies()).set(CODE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/api/device', maxAge: CODE_MINS * 60 });
    return { code };
  }
  const v = await tablets(true);
  const t = v.list.find((x) => x.code === mine && !runOut(x));
  if (!t) return { code: mine };
  // Already let in, but the answer never reached the tablet (poor signal): give it the same place on the list again.
  const first = !!t.waiting;
  if (first) {
    delete t.waiting;
    t.name = `${t.name} · ${kindOf(ua)}`;
    await saveTablets(v);
  }
  await issueDevice(t.id, t.by);
  (await cookies()).delete({ name: CODE, path: '/api/device' });
  return { added: first ? t : null };
}

// This device's tablet id, or null if it isn't a registered tablet (or was unregistered).
export async function currentDevice(): Promise<string | null> {
  const token = (await cookies()).get(DEVICE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey());
    if (payload.typ !== 'device') return null;
    if (typeof payload.id === 'string') return (await tabletKnown(payload.id)) ? payload.id : null;
    // Registered before the tablet list existed: still fine until a Super user unregisters "all tablets".
    // Put it on the list now, so it can be unregistered on its own from here on.
    if ((await tablets()).legacyOff) return null;
    const id = await addTablet(String(payload.by ?? ''), '', ' (set up before the tablet list)');
    await issueDevice(id, String(payload.by ?? ''));
    return id;
  } catch {
    return null;
  }
}

export async function isRegisteredDevice(): Promise<boolean> {
  return !!(await currentDevice());
}

// Note who last signed in on a tablet, so a lost one is easy to spot on the list.
export async function tabletUsed(id: string, who: string) {
  const v = await tablets(true);
  const t = v.list.find((x) => x.id === id);
  if (!t) return;
  t.seen = new Date().toISOString();
  t.seenBy = who;
  delete t.out;
  await saveTablets(v);
}

// The person on this tablet signed out, or an office login replaced them.
export async function tabletFree() {
  const id = await currentDevice();
  const v = id ? await tablets(true) : null;
  const t = v?.list.find((x) => x.id === id);
  if (!v || !t?.seenBy || t.out) return;
  t.out = new Date().toISOString();
  await saveTablets(v);
}

// Someone's name changed: keep them signed in under the new one.
export async function renameOnTablets(from: string, to: string) {
  const v = await tablets(true);
  const mine = v.list.filter((t) => t.seenBy === from);
  if (!mine.length) return;
  for (const t of mine) t.seenBy = to;
  await saveTablets(v);
}

// The job open on each tablet and when it was last touched. Kept apart from the tablet list, so a tablet reporting
// its job can never put back one that was just unregistered.
const JOBS = 'yard-tablet-jobs';
type Jobs = Record<string, { id: string; at: string }>;
let jobsCached: { at: number; v: Jobs } | null = null;
async function tabletJobs(fresh = false): Promise<Jobs> {
  if (!fresh && jobsCached && Date.now() - jobsCached.at < 3000) return jobsCached.v;
  const v = (await getStore().getSetting<Jobs>(JOBS)) ?? {};
  jobsCached = { at: Date.now(), v };
  return v;
}
export async function tabletJob(tablet: string, job: string | null) {
  const v = { ...(await tabletJobs(true)) };
  if (!job && !v[tablet]) return;
  if (job) v[tablet] = { id: job, at: new Date().toISOString() };
  else delete v[tablet];
  for (const k of Object.keys(v)) if (Date.now() - Date.parse(v[k].at) > HOURS * 3600e3) delete v[k];
  await getStore().setSetting(JOBS, v);
  jobsCached = { at: Date.now(), v };
}

// Who is signed in on the yard tablets now, and since when (ms), newest first. A sign in ends after HOURS by itself.
// job: the job they have open, and jobAt: when they last touched the tablet on it.
export type OnTablet = { name: string; at: number; job?: string; jobAt?: number };
export async function onTablets(): Promise<OnTablet[]> {
  const [{ list }, jobs] = await Promise.all([tablets(), tabletJobs()]);
  return list
    .filter((t) => t.seenBy && t.seen && !t.out && Date.now() - Date.parse(t.seen) < HOURS * 3600e3)
    .map((t) => {
      const at = Date.parse(t.seen!);
      const j = jobs[t.id];
      // One from before this sign in was the last person's.
      return { name: t.seenBy!, at, ...(j && Date.parse(j.at) >= at ? { job: j.id, jobAt: Date.parse(j.at) } : {}) };
    })
    .sort((a, b) => b.at - a.at);
}

// Unregister one tablet by id, or every tablet ('all'), including any set up before the list existed.
export async function unregisterTablet(id: string | 'all') {
  const v = await tablets(true);
  if (id === 'all') await saveTablets({ list: [], legacyOff: true });
  else await saveTablets({ ...v, list: v.list.filter((t) => t.id !== id) });
}

// Start this tablet's 395 days again, keeping the same place on the tablet list.
export async function renewDevice() {
  const id = await currentDevice();
  if (!id) return;
  const t = (await tablets()).list.find((x) => x.id === id);
  await issueDevice(id, t?.by ?? '');
}

export async function forgetDevice() {
  const id = await currentDevice();
  if (id) await unregisterTablet(id);
  (await cookies()).delete(DEVICE);
}

// A driver's phone, signed in to the Driver portal with name + PIN. Separate from staff sign in:
// it can only see and update that driver's own jobs. Lasts 30 days so drivers rarely type the PIN.
const DRIVER = 'driver_session';
const DRIVER_DAYS = 30;

export async function createDriverSession(id: string, name: string) {
  const token = await new SignJWT({ typ: 'driver', name }).setProtectedHeader({ alg: 'HS256' }).setSubject(id).setIssuedAt().setExpirationTime(`${DRIVER_DAYS}d`).sign(sessionKey());
  (await cookies()).set(DRIVER, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: DRIVER_DAYS * 86400 });
}

export async function getDriverSession(): Promise<{ id: string; name: string } | null> {
  const token = (await cookies()).get(DRIVER)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey());
    if (payload.typ !== 'driver' || !payload.sub) return null;
    return { id: String(payload.sub), name: String(payload.name) };
  } catch {
    return null;
  }
}

export async function clearDriverSession() {
  (await cookies()).delete(DRIVER);
}
