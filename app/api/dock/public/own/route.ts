import { NextResponse } from 'next/server';
import { dockStore, isDocId, type Doc } from '@/lib/dock';
import { ownArrive, ownDrivers, ownLoadOut, ownLoads } from '@/lib/own-drivers';
import { currentDevice } from '@/lib/session';

export const dynamic = 'force-dynamic';

// The O'Brien's driver button on the check-in tablet. It lists our drivers' names and today's O'Brien loads, and anyone can open
// the check-in page's address, so it only answers a registered tablet (set up once with a code, see /api/device/code).
const headers = { 'Cache-Control': 'no-store' };
const refuse = (error: string, status: number, more = {}) => NextResponse.json({ error, ...more }, { status, headers });
const today = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
const broke = (e: unknown) => (console.error('[own drivers]', e), refuse('Something went wrong. Try again, or see the office.', 500));

async function load() {
  const date = today();
  const d = await dockStore().window(date, date);
  const drivers = ownDrivers(d.lists);
  return { drivers, loads: ownLoads(d.appts, drivers.map((x) => x.name), date) };
}

export async function GET() {
  try {
    if (!(await currentDevice())) return refuse('This tablet needs setting up.', 403, { setup: true });
    const { drivers, loads } = await load();
    return NextResponse.json({ drivers: drivers.map((d) => d.name), loads: loads.map(ownLoadOut) }, { headers });
  } catch (e) {
    return broke(e);
  }
}

// { id, name }: this driver has arrived for this load.
export async function POST(req: Request) {
  try {
    if (!(await currentDevice())) return refuse('This tablet needs setting up.', 403, { setup: true });
    const b = (await req.json().catch(() => null)) as { id?: unknown; name?: unknown } | null;
    if (!b || !isDocId(b.id) || typeof b.name !== 'string') return refuse('Bad request', 400);
    const { drivers, loads } = await load();
    const me = drivers.find((d) => d.name === b.name);
    if (!me) return refuse('Your name is no longer on the list. Please see the office.', 403);
    const a: Doc | undefined = loads.find((x) => x.id === b.id);
    if (!a) {
      // Pressed again after losing signal: it already went through.
      const cur = await dockStore().get('appts', b.id);
      if (cur?.driver === me.name && (cur.steps as { arrived?: number } | undefined)?.arrived) return NextResponse.json({ ok: true, at: (cur.steps as { arrived: number }).arrived }, { headers });
      return refuse('That load has just been changed or checked in. Go back and pick again, or see the office.', 409);
    }
    const t = Date.now();
    await dockStore().put('appts', a.id, ownArrive(a, me, t), me.name);
    return NextResponse.json({ ok: true, at: t }, { headers });
  } catch (e) {
    return broke(e);
  }
}
