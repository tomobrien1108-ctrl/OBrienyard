import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { isDocId } from '@/lib/dock';
import { lastChange, undoDelete, undoLast } from '@/lib/dock-undo';
import { dockRoleOf } from '@/lib/roles';
import { track } from '@/lib/security';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

const bad = (error = 'Bad request', status = 400) => NextResponse.json({ error }, { status });

// Whoever may change bookings in the office. Not View only, Requesters or the Forklift view.
async function office() {
  const s = await getSession();
  if (!s) return null;
  const p = await getStore().getStaff(s.sub);
  if (!p) return null;
  return { sub: s.sub, name: p.name, role: dockRoleOf(p) };
}
const canEdit = (role: string) => ['super', 'supervisor', 'booker'].includes(role);

// ?id=<booking>: the last saved change that can be undone, or null (with why, if something has happened since).
export async function GET(req: Request) {
  const who = await office();
  if (!who) return bad('Please sign in.', 401);
  if (!canEdit(who.role)) return NextResponse.json({ undo: null });
  const id = new URL(req.url).searchParams.get('id');
  if (!isDocId(id)) return bad();
  try {
    return NextResponse.json(await lastChange(id, who), { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('dock undo', e);
  }
}

// { id, k }: undo the change GET described (k is its key, so a newer change is never undone by mistake).
// { id, deleted: true }: bring back a booking that was just deleted.
export async function POST(req: Request) {
  const who = await office();
  if (!who) return bad('Please sign in.', 401);
  const b = (await req.json().catch(() => null)) as { id?: unknown; k?: unknown; deleted?: unknown } | null;
  if (!b || !isDocId(b.id) || (b.deleted !== true && typeof b.k !== 'string')) return bad();
  try {
    if (!canEdit(who.role) || (b.deleted === true && who.role === 'booker')) {
      await track({ kind: 'access-refused', staffId: who.sub, name: who.name, role: who.role, detail: `Can't undo (${b.id.slice(0, 40)})` });
      return bad("Your sign in can't undo that.", 403);
    }
    const r = b.deleted === true ? await undoDelete(b.id, who) : await undoLast(b.id, String(b.k), who);
    if ('error' in r) return bad(r.error, 409);
    await track({ kind: 'edit', staffId: who.sub, name: who.name, role: who.role, detail: `Booking ${r.booking.no}: ${r.what}`.slice(0, 300) });
    return NextResponse.json({ ok: true, ...r });
  } catch (e) {
    return serverError('dock undo', e);
  }
}
