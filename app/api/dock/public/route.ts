import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { crossDockLoad } from '@/lib/cross-dock';
import { movedTo } from '@/lib/dock-checkin-move';
import { addInductedDriver, dockStore, driverCanReturn, driverMatch, driverVisible, driverWindow, ensureInductionNumbers, forDriver, isDocId, listsForDriver, mergeDriverChange, type Doc } from '@/lib/dock';

export const dynamic = 'force-dynamic';

// The driver check-in page (no sign in). It never gets the list of bookings:
//   ?q=<booking number or PO>&lic=<licence>  finds up to 6 bookings that match exactly (the licence must be inducted)
//   ?ids=a,b                                       the bookings this phone already has open (for live updates)
// Only near-term bookings, trimmed to what the driver screens show.
export async function GET(req: Request) {
  try {
    const u = new URL(req.url).searchParams;
    const store = dockStore();
    const w = driverWindow();
    const d = await store.window(w.from, w.to);
    d.lists = await ensureInductionNumbers(store, d.lists);
    const open = d.appts.filter((a) => driverVisible(a) && !['Cancelled', 'No-show'].includes(String(a.status)));
    const ids = new Set((u.get('ids') ?? '').split(',').filter(isDocId).slice(0, 10));
    const out = open.filter((a) => ids.has(a.id));
    // The office moved this driver's check-in onto the booking they already had: the tablet carries on with that one.
    const moved: Record<string, string> = {};
    for (const id of ids) {
      if (d.appts.some((a) => a.id === id)) continue;
      const to = await movedTo(id);
      if (!to) continue;
      moved[id] = to.id;
      if (!out.some((a) => a.id === to.id)) out.push(to);
    }
    const q = u.get('q') ?? '';
    const lic = (u.get('lic') ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (q && lic.length >= 5) {
      const drivers = Array.isArray(d.lists?.drivers) ? (d.lists!.drivers as { lic?: string }[]) : [];
      if (drivers.some((x) => x.lic === lic)) {
        for (const a of open.filter((x) => (x.status !== 'Completed' || driverCanReturn(x)) && driverMatch(x, q)).slice(0, 6)) if (!out.some((x) => x.id === a.id)) out.push(a);
      }
    }
    return NextResponse.json(
      {
        appts: out.map(forDriver),
        ...(Object.keys(moved).length ? { moved } : {}),
        docks: d.docks.map(({ id, name, type, active }) => ({ id, name, type, active })),
        lists: listsForDriver(d.lists, d.appts),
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
      const cur = (await store.get('appts', body.id)) ?? (await movedTo(body.id));
      const back = !!cur && driverCanReturn(cur);
      if (!cur || !driverVisible(cur) || (!back && ['Cancelled', 'No-show', 'Completed'].includes(String(cur.status)))) {
        return NextResponse.json({ error: 'That booking can’t be changed here. Please call the office.' }, { status: 403 });
      }
      await store.put('appts', cur.id, mergeDriverChange(cur, back ? { id: cur.id, decl: body.data.decl, history: body.data.history } : body.data, String(cur.driver ?? ''), await store.get('settings', 'docklists')), String(cur.driver || body.data.driver || 'Driver'));
      await crossDockLoad(cur.id, String(cur.driver || 'Driver')); // the driver signing off can be what completes it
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
      await store.put('settings', 'docklists', { ...next, id: 'docklists' }, String(rec.name || 'Driver'));
      return NextResponse.json({ ok: true });
    }
    return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
  } catch (e) {
    return serverError('dock check-in save', e);
  }
}
