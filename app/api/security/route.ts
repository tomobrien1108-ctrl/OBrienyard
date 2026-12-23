import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { dockRoleOf } from '@/lib/roles';
import { securityLog, track } from '@/lib/security';

export const dynamic = 'force-dynamic';

// The security log, for Super users only (read fresh, so someone demoted loses it straight away).
async function superUser() {
  const s = await getSession();
  if (!s) return { s: null, res: NextResponse.json({ error: 'Please sign in.' }, { status: 401 }) };
  const p = await getStore().getStaff(s.sub);
  if (!p) return { s: null, res: NextResponse.json({ error: 'Please sign in.' }, { status: 401 }) };
  if (!p.is_admin) {
    await track({ kind: 'access-refused', staffId: p.id, name: p.name, role: dockRoleOf(p), detail: 'Tried to open the security log' });
    return { s: null, res: NextResponse.json({ error: 'Only a Super user can see the security log.' }, { status: 403 }) };
  }
  return { s, res: null };
}

//   ?view=open     alerts nobody has checked yet (default)
//   ?view=flagged  every alert in the period, checked or not
//   ?view=all      everything, including normal sign-ins
//   ?days=7        how far back (1 to 90)
//   ?who=Name      one person
export async function GET(req: Request) {
  const { s, res } = await superUser();
  if (!s) return res;
  try {
    const u = new URL(req.url).searchParams;
    const view = u.get('view') ?? 'open';
    const days = Math.min(90, Math.max(1, Number(u.get('days')) || 7));
    const who = (u.get('who') ?? '').trim().slice(0, 80) || undefined;
    const log = securityLog();
    const since = new Date(Date.now() - days * 86400e3).toISOString();
    const [events, open] = await Promise.all([
      log.list({ since, open: view === 'open', onlyFlagged: view === 'flagged', name: who, limit: 500 }),
      log.openCount(),
    ]);
    return NextResponse.json({ events, open, me: s.name }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('security log', e);
  }
}

// Mark alerts as checked. Body: { ids: [1, 2] } or { all: true }.
export async function POST(req: Request) {
  const { s, res } = await superUser();
  if (!s) return res;
  try {
    const b = (await req.json().catch(() => null)) as { ids?: unknown; all?: unknown } | null;
    const ids = Array.isArray(b?.ids) ? b!.ids.filter((x): x is number => Number.isInteger(x)).slice(0, 500) : [];
    if (b?.all !== true && !ids.length) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    await securityLog().review(b?.all === true ? 'all' : ids, s.name);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('security log', e);
  }
}
