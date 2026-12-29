import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { isDocId } from '@/lib/dock';
import { dismissWaiting, placeWaiting, waitingPaperwork } from '@/lib/nestle-mail';
import { dockRoleOf } from '@/lib/roles';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// Emailed Nestle paperwork the app couldn't place by itself: list it, put one on a booking, or dismiss it. Office only.
async function office() {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  return s && p && !['forklift', 'requester', 'view'].includes(dockRoleOf(p)) ? s : null;
}
const no = () => NextResponse.json({ error: 'Not allowed' }, { status: 403 });

export async function GET() {
  if (!(await office())) return no();
  try {
    const list = (await waitingPaperwork(getStore())).map(({ nes: _nes, ...w }) => w);
    return NextResponse.json({ waiting: list }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('nestle paperwork', e);
  }
}

export async function POST(req: Request) {
  const s = await office();
  if (!s) return no();
  const b = (await req.json().catch(() => null)) as { op?: string; k?: unknown; id?: unknown; replace?: unknown } | null;
  if (!b || !isDocId(b.k)) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  try {
    if (b.op === 'dismiss') await dismissWaiting(getStore(), b.k);
    else if (b.op === 'attach' && isDocId(b.id)) {
      const r = await placeWaiting(getStore(), b.k, b.id, b.replace ? 'replace' : 'add', s.name);
      if ('why' in r) return NextResponse.json({ error: r.why }, { status: 409 });
    } else return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('nestle paperwork', e);
  }
}
