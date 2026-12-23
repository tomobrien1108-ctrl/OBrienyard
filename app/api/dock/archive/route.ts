import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { dockRoleOf } from '@/lib/roles';
import { dockStore } from '@/lib/dock';

export const dynamic = 'force-dynamic';

// Archived bookings (dated more than ARCHIVE_DAYS ago), read only.
//   ?date=2026-03-14  every archived booking on that day
//   ?q=ACME           search by booking number, PO/ref, carrier, supplier, destination, rego, trailer or driver (up to 200)
// Changing one in the dock app brings it back into the live list (see POST /api/dock).
export async function GET(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  try {
    const p = await getStore().getStaff(s.sub);
    if (!p) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
    const role = dockRoleOf(p);
    if (!['view', 'booker', 'supervisor', 'super'].includes(role)) return NextResponse.json({ appts: [] });
    const u = new URL(req.url).searchParams;
    const date = u.get('date') ?? '';
    // Letters, numbers, spaces, dashes and slashes only: enough for any booking detail, and safe in the search filter.
    const q = (u.get('q') ?? '').replace(/[^A-Za-z0-9 /-]/g, '').trim().slice(0, 40);
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: 'Bad date' }, { status: 400 });
    if (!date && q.length < 2) return NextResponse.json({ appts: [] });
    const appts = await dockStore().archived(date ? { date } : { q });
    return NextResponse.json({ appts }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('dock archive', e);
  }
}
