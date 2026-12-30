import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { LOG_KINDS, dockLog, type LogKind } from '@/lib/dock-log';
import { canSeeLog, dockRoleOf } from '@/lib/roles';
import { track } from '@/lib/security';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

const PAGE = 100;
const time = (v: string | null) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined);

// The change log, newest first: ?kind= ?who= ?q= ?from= ?to= (times) ?offset=
// Supervisors and Super users, read fresh so a role change applies at once. Changes to users, tablets and links are for Super users.
export async function GET(req: Request) {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  if (!p) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const role = dockRoleOf(p);
  if (!canSeeLog(role)) {
    await track({ kind: 'access-refused', staffId: p.id, name: p.name, role, detail: 'Tried to open the change log' });
    return NextResponse.json({ error: 'Only Supervisors and Super users can see the change log.' }, { status: 403 });
  }
  try {
    const u = new URL(req.url).searchParams;
    const may = LOG_KINDS.filter((k) => k !== 'admin' || role === 'super');
    const kind = u.get('kind') as LogKind | null;
    const rows = await dockLog().list({
      kinds: kind ? may.filter((k) => k === kind) : may,
      who: u.get('who')?.slice(0, 80) || undefined,
      q: u.get('q')?.slice(0, 100) || undefined,
      from: time(u.get('from')),
      to: time(u.get('to')),
      offset: Math.max(0, Math.floor(Number(u.get('offset'))) || 0),
      limit: PAGE + 1,
    });
    return NextResponse.json({ entries: rows.slice(0, PAGE), more: rows.length > PAGE }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('change log', e);
  }
}
