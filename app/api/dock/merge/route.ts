import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { isDocId } from '@/lib/dock';
import { mergeBookings } from '@/lib/dock-merge';
import { dockRoleOf } from '@/lib/roles';
import { track } from '@/lib/security';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

const bad = (error = 'Bad request', status = 400) => NextResponse.json({ error }, { status });

// { keep, drop }: join two bookings made for the same job (see lib/dock-merge.ts). check: only say what would change.
// Supervisors and Super users only, like deleting a booking.
export async function POST(req: Request) {
  const s = await getSession();
  const p = s && (await getStore().getStaff(s.sub));
  if (!s || !p) return bad('Please sign in.', 401);
  const b = (await req.json().catch(() => null)) as { keep?: unknown; drop?: unknown; check?: unknown } | null;
  if (!b || !isDocId(b.keep) || !isDocId(b.drop)) return bad();
  const role = dockRoleOf(p);
  try {
    if (role !== 'super' && role !== 'supervisor') {
      await track({ kind: 'access-refused', staffId: s.sub, name: p.name, role, detail: `Can't join bookings (${b.keep.slice(0, 40)})` });
      return bad("Your sign in can't join bookings.", 403);
    }
    const r = await mergeBookings(b.keep, b.drop, p.name, b.check === true);
    if ('error' in r) return bad(r.error, 409);
    if (r.booking) await track({ kind: 'delete', staffId: s.sub, name: p.name, role, detail: `Joined booking ${r.no} into ${r.booking.no}` });
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return serverError('dock merge', e);
  }
}
