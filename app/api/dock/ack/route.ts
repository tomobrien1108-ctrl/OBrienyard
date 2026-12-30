import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { isDocId } from '@/lib/dock';
import { acknowledge } from '@/lib/dock-alert';
import { dockRoleOf } from '@/lib/roles';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// A forklift operator acknowledging new jobs. Body: { jobs: [{ id, t }] }, t being the time the job was allocated.
export async function POST(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { jobs?: unknown } | null;
  if (!Array.isArray(body?.jobs)) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  try {
    const p = await getStore().getStaff(s.sub);
    if (!p) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
    if (!['forklift', 'supervisor', 'super'].includes(String(dockRoleOf(p)))) return NextResponse.json({ error: 'Only the operator can acknowledge a job.' }, { status: 403 });
    for (const j of body.jobs.slice(0, 50) as { id?: unknown; t?: unknown }[]) {
      if (isDocId(j?.id) && typeof j.t === 'number') await acknowledge(j.id, j.t, [...new Set([p.name, s.name])]);
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('dock acknowledge', e);
  }
}
