import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { dockRoleOf, portalOK } from '@/lib/roles';
import { track } from '@/lib/security';
import type { Session } from '@/lib/types';

// The Driver portal is only for people given it (Super users always). Read fresh each time.
async function noPortal(s: Session) {
  const p = await getStore().getStaff(s.sub);
  if (!p) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  s.name = p.name; // their name may have changed since they signed in
  if (portalOK(p)) return null;
  if (dockRoleOf(p) === 'forklift') await track({ kind: 'access-refused', staffId: p.id, name: p.name, role: 'forklift', detail: 'Tried to open the Driver portal' });
  return NextResponse.json({ error: 'no-portal' }, { status: 403 });
}
import { addHist, applyDriverAction, cleanJobPatch, isId, nextJobNo, publicDriver, setDriverPin, stamp, str, truckStore, type Doc } from '@/lib/trucks';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };
const bad = (error = 'Bad request', status = 400) => NextResponse.json({ error }, { status });

async function drivers() {
  return (await truckStore().list('tdriver')).map(publicDriver).sort((a, b) => a.name.localeCompare(b.name));
}
async function lists() {
  return (await truckStore().get('tfleet', 'lists')) ?? null;
}

// Driver portal for signed-in staff: jobs, drivers and lists. ?since= sends only the jobs that changed.
export async function GET(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const denied = await noPortal(s);
  if (denied) return denied;
  try {
    const at = new Date(Date.now() - 5000).toISOString();
    const since = new URL(req.url).searchParams.get('since');
    const me = { name: s.name, isAdmin: s.isAdmin };
    const [ds, ls] = await Promise.all([drivers(), lists()]);
    if (since && !Number.isNaN(Date.parse(since))) {
      const [jobs, ids] = await Promise.all([truckStore().list('tjob', since), truckStore().ids('tjob')]);
      return NextResponse.json({ delta: true, jobs, ids, drivers: ds, lists: ls, at, me }, { headers: noStore });
    }
    const jobs = await truckStore().list('tjob');
    return NextResponse.json({ jobs, drivers: ds, lists: ls, at, me }, { headers: noStore });
  } catch (e) {
    return serverError('trucks load', e);
  }
}

type Body = { op?: string; id?: unknown; data?: unknown; alloc?: unknown; action?: unknown; pod?: unknown };

export async function POST(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const denied = await noPortal(s);
  if (denied) return denied;
  const b = (await req.json().catch(() => null)) as Body | null;
  if (!b || typeof b.op !== 'string') return bad();
  const data = (b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : {}) as Record<string, unknown>;
  const st = truckStore();
  try {
    if (b.op === 'create') {
      const job = await nextJobNo();
      const j: Doc = { id: String(job), job, st: 'booked', date: '', start: '', dur: 90, drv: '', task: 'Loading', cust: '', loc: '', plt: ['0', '0', '0'], tr: '', notes: '', docs: [], hist: [], steps: [], pod: null, created: stamp(), ...cleanJobPatch(data) };
      addHist(j, 'Booking created', s.name);
      if (j.drv) addHist(j, 'Driver allocated', s.name);
      if (b.alloc === true && j.drv && j.st === 'booked') j.st = 'alloc';
      await st.put('tjob', j.id, j);
      return NextResponse.json({ ok: true, job: j });
    }
    if (b.op === 'patch') {
      if (!isId(b.id)) return bad();
      const cur = await st.get('tjob', b.id);
      if (!cur) return bad('That job no longer exists.', 404);
      const p = cleanJobPatch(data);
      const j: Doc = { ...cur, ...p };
      if (p.drv !== undefined && p.drv !== cur.drv && p.drv) addHist(j, 'Driver allocated', s.name);
      if (p.st === 'canc' && cur.st !== 'canc') addHist(j, 'Job cancelled', s.name);
      else if (p.st && p.st !== cur.st && cur.st === 'canc') addHist(j, 'Job reopened', s.name);
      if (b.alloc === true) {
        if (!j.drv) return bad('Pick a driver to allocate this job.');
        if (j.st === 'booked' || j.st === 'canc') j.st = 'alloc';
      }
      await st.put('tjob', j.id, j);
      return NextResponse.json({ ok: true, job: j });
    }
    if (b.op === 'act') {
      // The office moving a job along from the phone preview.
      if (!isId(b.id)) return bad();
      const j = await st.get('tjob', b.id);
      if (!j) return bad('That job no longer exists.', 404);
      const err = applyDriverAction(j, str(b.action, 20), b.pod, s.name);
      if (err) return bad(err, 409);
      await st.put('tjob', j.id, j);
      return NextResponse.json({ ok: true, job: j });
    }
    if (b.op === 'driver') {
      const name = str(data.name, 80).trim();
      const id = isId(data.id) ? data.id : 'd' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const cur = (await st.get('tdriver', id)) ?? ({ id } as Doc);
      if (!name && !cur.name) return bad('Give the driver a name.');
      const d: Doc = { ...cur, name: name || cur.name, phone: data.phone !== undefined ? str(data.phone, 30) : cur.phone ?? '', active: data.active === false ? false : true };
      const pin = data.pin === undefined || data.pin === '' ? null : String(data.pin);
      if (pin !== null && !/^\d{4}$/.test(pin)) return bad('The PIN must be 4 numbers.');
      if (pin) await setDriverPin(d, pin);
      // Today's truck and trailers. If another driver had them, they swap.
      for (const f of ['truck', 'trailers'] as const) {
        if (data[f] === undefined) continue;
        const v = str(data[f], 40);
        const old = str(cur[f], 40);
        if (v === old) continue;
        if (v) {
          const other = (await st.list('tdriver')).find((x) => x.id !== id && x[f] === v);
          if (other) await st.put('tdriver', other.id, { ...other, [f]: old });
        }
        d[f] = v;
      }
      await st.put('tdriver', id, d);
      return NextResponse.json({ ok: true, driver: publicDriver(d), drivers: await drivers() });
    }
    if (b.op === 'deldriver') {
      if (!isId(b.id)) return bad();
      await st.del('tdriver', b.id);
      return NextResponse.json({ ok: true, drivers: await drivers() });
    }
    if (b.op === 'lists') {
      const arr = (v: unknown, max: number) => (Array.isArray(v) ? [...new Set(v.map((x) => str(x, max).trim()).filter(Boolean))].slice(0, 300) : []);
      const l: Doc = { id: 'lists', trucks: arr(data.trucks, 20), trailers: arr(data.trailers, 40), customers: arr(data.customers, 80), locations: arr(data.locations, 80), companies: arr(data.companies, 40) };
      await st.put('tfleet', 'lists', l);
      return NextResponse.json({ ok: true, lists: l });
    }
    return bad();
  } catch (e) {
    return serverError('trucks save', e);
  }
}
