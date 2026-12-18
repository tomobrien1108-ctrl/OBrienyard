import { NextResponse, after } from 'next/server';
import { serverError } from '@/lib/api-error';
import { autoSyncAll } from '@/lib/sheet-auto';
import { getStore } from '@/lib/store';
import { checkMailbox } from '@/lib/dock-mail';
import { getSession } from '@/lib/session';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function GET() {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
    const store = getStore();
    const state = await store.getState();
    // While the board is open, re-read the OneDrive sheet every 10 minutes, after answering.
    after(() => autoSyncAll(store).catch((e) => console.error('[sheet auto]', e)));
    after(() => checkMailbox(store).catch((e) => console.error('[dock mail]', e)));
    return NextResponse.json({ ...state, me: { name: session.name, canMove: session.canMove, isAdmin: session.isAdmin } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('board', e);
  }
}
