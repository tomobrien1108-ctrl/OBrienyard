import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { getSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
  const state = await getStore().getState();
  return NextResponse.json({ ...state, me: { name: session.name, canMove: session.canMove, isAdmin: session.isAdmin } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('board', e);
  }
}
