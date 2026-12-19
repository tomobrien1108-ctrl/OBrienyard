import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { addInductedDriver, dockStore, ensureInductionNumbers, driverVisible, driverWindow, forDriver, isDocId, listsForDriver, mergeDriverChange, type Doc } from '@/lib/dock';

export const dynamic = 'force-dynamic';

// The driver check-in page (no sign in): only near-term bookings, trimmed to what the driver screens show.
export async function GET() {
  try {
    // Only the days a driver could be checking in for, not every booking ever made: phones poll this every few seconds.
    const w = driverWindow();
    const store = dockStore();
    const d = await store.window(w.from, w.to);
    d.lists = await ensureInductionNumbers(store, d.lists);
    return NextResponse.json(
      {
        appts: d.appts.filter((a) => driverVisible(a) && !['Cancelled', 'No-show'].includes(String(a.status))).map(forDriver),
        docks: d.docks.map(({ id, name, type, active }) => ({ id, name, type, active })),
        lists: listsForDriver(d.lists),
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  } catch (e) {
    return serverError('dock check-in load', e);
  }
}

// A driver checking in, running late, signing off, or finishing the induction.
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { col?: string; id?: unknown; data?: Doc } | null;
  if (!body || !isDocId(body.id) || !body.data || typeof body.data !== 'object') return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  const store = dockStore();
  try {
    if (body.col === 'appts') {
      const cur = await store.get('appts', body.id);
      if (!cur || !driverVisible(cur) || ['Cancelled', 'No-show', 'Completed'].includes(String(cur.status))) {
        return NextResponse.json({ error: 'That booking can’t be changed here. Please call the office.' }, { status: 403 });
      }
      await store.put('appts', body.id, mergeDriverChange(cur, body.data, String(cur.driver ?? '')));
      return NextResponse.json({ ok: true });
    }
    if (body.col === 'settings' && body.id === 'docklists') {
      // The phone sends its whole list; only the newest driver record (the induction just done) is taken.
      const drivers = Array.isArray(body.data.drivers) ? (body.data.drivers as Record<string, unknown>[]) : [];
      const rec = [...drivers].sort((a, b) => Number(b.inducted) - Number(a.inducted))[0];
      if (!rec || !(Number(rec.inducted) > Date.now() - 30 * 60000)) return NextResponse.json({ ok: true });
      const cur = await store.get('settings', 'docklists');
      const next = addInductedDriver(cur, rec);
      if (!next) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
      await store.put('settings', 'docklists', { ...next, id: 'docklists' });
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
  } catch (e) {
    return serverError('dock check-in save', e);
  }
}
