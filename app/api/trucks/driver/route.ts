import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { clearDriverSession, createDriverSession, getDriverSession } from '@/lib/session';
import { track } from '@/lib/security';
import { applyDriverAction, checkDriverPin, driverJobs, isId, jobForDriver, str, truckStore } from '@/lib/trucks';

export const dynamic = 'force-dynamic';

const noStore = { 'Cache-Control': 'no-store' };

// The drivers' phone app. Signed out: the names to pick from. Signed in: only that driver's own jobs.
export async function GET() {
  try {
    const me = await getDriverSession();
    const st = truckStore();
    const d = me ? await st.get('tdriver', me.id) : null;
    if (!me || !d || d.active === false) {
      const names = (await st.list('tdriver')).filter((x) => x.active !== false && typeof x.pinHash === 'string').map((x) => ({ id: x.id, name: str(x.name, 80) })).sort((a, b) => a.name.localeCompare(b.name));
      return NextResponse.json({ signedIn: false, drivers: names }, { headers: noStore });
    }
    const jobs = driverJobs(await st.list('tjob'), me.id).map(jobForDriver);
    return NextResponse.json({ signedIn: true, me: { id: d.id, name: str(d.name, 80), truck: str(d.truck, 20), trailers: str(d.trailers, 40) }, jobs }, { headers: noStore });
  } catch (e) {
    return serverError('driver load', e);
  }
}

// { op: 'login', id, pin } · { op: 'logout' } · { op: 'act', id, action: 'start' | 'step' | 'complete', pod? }
export async function POST(req: Request) {
  const b = (await req.json().catch(() => null)) as { op?: string; id?: unknown; pin?: unknown; action?: unknown; pod?: unknown } | null;
  if (!b) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  try {
    const st = truckStore();
    if (b.op === 'logout') {
      await clearDriverSession();
      return NextResponse.json({ ok: true });
    }
    if (b.op === 'login') {
      if (!isId(b.id) || typeof b.pin !== 'string' || !/^\d{4}$/.test(b.pin)) return NextResponse.json({ error: 'Pick your name and type your 4 number PIN.' }, { status: 400 });
      const d = await st.get('tdriver', b.id);
      const r = d ? await checkDriverPin(d, b.pin) : 'nopin';
      if (r !== 'ok' || !d) await track({ kind: r === 'locked' ? 'login-locked' : 'driver-login-failed', staffId: b.id, name: d ? `Driver ${str(d.name, 80)}` : 'Unknown driver', detail: 'Driver phone app' });
      if (r === 'locked') return NextResponse.json({ error: 'Too many wrong PINs. Try again in 15 minutes, or ask the office.' }, { status: 429 });
      if (r !== 'ok' || !d) return NextResponse.json({ error: 'That PIN is not right.' }, { status: 401 });
      await createDriverSession(d.id, str(d.name, 80));
      return NextResponse.json({ ok: true });
    }
    if (b.op === 'act') {
      const me = await getDriverSession();
      if (!me) return NextResponse.json({ error: 'Please sign in again.' }, { status: 401 });
      if (!isId(b.id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
      const j = await st.get('tjob', b.id);
      // Only a job allocated to this driver, in the days their phone shows.
      if (!j || !driverJobs([j], me.id).length) return NextResponse.json({ error: 'That job is not on your list any more.' }, { status: 403 });
      const err = applyDriverAction(j, str(b.action, 20), b.pod, me.name);
      if (err) return NextResponse.json({ error: err }, { status: 409 });
      await st.put('tjob', j.id, j);
      return NextResponse.json({ ok: true, job: jobForDriver(j) });
    }
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  } catch (e) {
    return serverError('driver save', e);
  }
}
