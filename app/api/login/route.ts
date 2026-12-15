import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { createSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  try {
  const body = (await req.json().catch(() => null)) as { staffId?: string; pin?: string } | null;
  if (!body?.staffId || !/^\d{4}$/.test(body.pin ?? '')) return NextResponse.json({ error: 'Enter your 4-digit PIN' }, { status: 400 });
  const r = await getStore().checkPin(body.staffId, body.pin!);
  if (!r.ok) {
    const msg = r.error === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'Wrong PIN. Try again.';
    return NextResponse.json({ error: msg }, { status: 401 });
  }
  await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
  return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move });
  } catch (e) {
    return serverError('sign-in', e);
  }
}
