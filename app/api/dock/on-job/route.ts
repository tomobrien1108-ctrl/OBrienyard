import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { isDocId } from '@/lib/dock';
import { currentDevice, getSession, tabletJob } from '@/lib/session';

export const dynamic = 'force-dynamic';

// A yard tablet says which job is open on it, each time someone uses it: { id } or { id: null } when they leave the job.
// It only decides whose name the Operator column shows. The booking isn't changed. Other devices are ignored.
export async function POST(req: Request) {
  try {
    if (!(await getSession())) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
    const b = (await req.json().catch(() => null)) as { id?: unknown } | null;
    if (!b || (b.id !== null && !isDocId(b.id))) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    const dev = await currentDevice();
    if (dev) await tabletJob(dev, b.id as string | null);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('job on tablet', e);
  }
}
