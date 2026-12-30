import { NextResponse } from 'next/server';
import { dockStore } from '@/lib/dock';
import { onTablets } from '@/lib/session';
import { thisScreen, tvBoard, yardNow } from '@/lib/tv';

export const dynamic = 'force-dynamic';

// The bookings TV asks here every 20 seconds. Read only: a connected TV gets today's bookings, any other
// screen gets a code to show. version changes with each release, so a TV left on for months picks up the new page.
export async function GET() {
  try {
    const me = await thisScreen();
    const base = { now: Date.now(), version: process.env.VERCEL_DEPLOYMENT_ID || process.env.VERCEL_GIT_COMMIT_SHA || '' };
    const headers = { 'Cache-Control': 'no-store' };
    if ('code' in me) return NextResponse.json({ ...base, code: me.code }, { headers });
    const { date } = yardNow();
    return NextResponse.json({ ...base, ...tvBoard(await dockStore().window(date, date), await onTablets()) }, { headers });
  } catch (e) {
    console.error('[tv]', e);
    // Anyone can open /tv, so no details in the answer.
    return NextResponse.json({ error: 'Server problem' }, { status: 500 });
  }
}
