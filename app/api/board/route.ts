import { NextResponse, after } from 'next/server';
import { serverError } from '@/lib/api-error';
import { autoSyncAll } from '@/lib/sheet-auto';
import { getStore } from '@/lib/store';
import { checkMailbox } from '@/lib/dock-mail';
import { getSession } from '@/lib/session';
import { dockRoleOf, portalOK, yardOK } from '@/lib/roles';
import { track } from '@/lib/security';
import { due } from '@/lib/every';

export const dynamic = 'force-dynamic';
export const maxDuration = 300; // the inbox check runs after the answer has gone

export async function GET() {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
    const store = getStore();
    // Read fresh: people who only have the dock app can't open the yard board.
    const p = await store.getStaff(session.sub);
    if (!p) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
    if (!yardOK(p)) {
      // The dock app checks this too, so it's only refused when someone opens the board without access.
      if (dockRoleOf(p) === 'forklift') await track({ kind: 'access-refused', staffId: p.id, name: p.name, role: 'forklift', detail: 'Tried to open the yard board' });
      return NextResponse.json({ error: 'no-yard' }, { status: 403 });
    }
    const state = await store.getState();
    // While the board is open, re-read the OneDrive sheet every 10 minutes, after answering.
    if (due('sheets', 30e3)) after(() => autoSyncAll(store).catch((e) => console.error('[sheet auto]', e)));
    if (due('mail', 30e3)) after(() => checkMailbox(store).catch((e) => console.error('[dock mail]', e)));
    return NextResponse.json({ ...state, me: { name: p.name, canMove: session.canMove, isAdmin: session.isAdmin, portal: portalOK(p) } }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('board', e);
  }
}
