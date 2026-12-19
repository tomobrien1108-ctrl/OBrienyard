import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { checkMailbox } from '@/lib/dock-mail';
import { serverError } from '@/lib/api-error';
import { autoArchive, autoRollover } from '@/lib/dock';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// For a scheduler (Vercel Cron, or any uptime pinger) so emails are booked even when no one has the app open.
// Send "Authorization: Bearer <CRON_SECRET>".
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Not allowed' }, { status: 401 });
  try {
    const r = await checkMailbox(getStore(), true);
    // Also the daily archive of old bookings (it skips itself if it ran in the last 12 hours).
    // And the daily roll-over of bookings nobody started or finished onto today (once per Sydney day).
    const ro = await autoRollover(getStore()).catch((e) => (console.error('[dock rollover]', e), null));
    const a = await autoArchive(getStore()).catch((e) => (console.error('[dock archive]', e), null));
    return NextResponse.json({ ok: true, checked: !!r, error: r?.error, archived: a?.moved ?? 0, rolled: ro?.rolled ?? 0 });
  } catch (e) {
    return serverError('dock mail cron', e);
  }
}
