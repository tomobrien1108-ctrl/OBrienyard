import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { isDocId } from '@/lib/dock';
import { moveCheckin } from '@/lib/dock-checkin-move';
import { dockRoleOf } from '@/lib/roles';
import { track } from '@/lib/security';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

const bad = (error = 'Bad request', status = 400) => NextResponse.json({ error }, { status });

// { from, to }: move a driver's check-in from the request they made at the tablet onto a booking (see lib/dock-checkin-move.ts). check: only say what would change.
// redo: leave a standard declaration off a Nestle load, so the driver signs Nestle's own on the tablet.
// Supervisors and Super users only, like approving a request.
export async function POST(req: Request) {
  const s = await getSession();
  const p = s && (await getStore().getStaff(s.sub));
  if (!s || !p) return bad('Please sign in.', 401);
  const b = (await req.json().catch(() => null)) as { from?: unknown; to?: unknown; check?: unknown; redo?: unknown } | null;
  if (!b || !isDocId(b.from) || !isDocId(b.to)) return bad();
  const role = dockRoleOf(p);
  try {
    if (role !== 'super' && role !== 'supervisor') {
      await track({ kind: 'access-refused', staffId: s.sub, name: p.name, role, detail: `Can't move a check-in (${b.from.slice(0, 40)})` });
      return bad("Your sign in can't move a driver's check-in.", 403);
    }
    const r = await moveCheckin(b.from, b.to, { sub: s.sub, name: p.name }, b.check === true, b.redo === true);
    if ('error' in r) return bad(r.error, 409);
    if (r.booking) await track({ kind: 'edit', staffId: s.sub, name: p.name, role, detail: `Moved the driver's check-in from request ${r.no} onto booking ${r.booking.no}` });
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return serverError('dock check-in move', e);
  }
}
