import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { isDocId } from '@/lib/dock';
import { resetJob } from '@/lib/dock-reset';
import { dockRoleOf } from '@/lib/roles';
import { track } from '@/lib/security';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

const bad = (error = 'Bad request', status = 400) => NextResponse.json({ error }, { status });

// { id }: put a job that was started by mistake back to not started. Supervisors and Super users only.
export async function POST(req: Request) {
  const s = await getSession();
  const p = s && (await getStore().getStaff(s.sub));
  if (!s || !p) return bad('Please sign in.', 401);
  const b = (await req.json().catch(() => null)) as { id?: unknown } | null;
  if (!b || !isDocId(b.id)) return bad();
  const role = dockRoleOf(p);
  try {
    if (role !== 'super' && role !== 'supervisor') {
      await track({ kind: 'access-refused', staffId: s.sub, name: p.name, role, detail: `Can't reset a job (${b.id.slice(0, 40)})` });
      return bad("Your sign in can't reset a job.", 403);
    }
    const r = await resetJob(b.id, { sub: s.sub, name: p.name });
    if ('error' in r) return bad(r.error, 409);
    await track({ kind: 'edit', staffId: s.sub, name: p.name, role, detail: `Booking ${r.booking.no}: ${r.what}`.slice(0, 300) });
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return serverError('dock reset', e);
  }
}
