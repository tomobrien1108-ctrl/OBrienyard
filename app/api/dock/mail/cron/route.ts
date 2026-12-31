import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { checkMailbox } from '@/lib/dock-mail';
import { serverError } from '@/lib/api-error';
import { autoArchive } from '@/lib/dock';
import { remindCarriers } from '@/lib/carrier-remind';
import { sendDue } from '@/lib/dock-notify';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// For a scheduler so emails are booked even when no one has the app open.
// Send "Authorization: Bearer <secret>": CRON_SECRET from Vercel, or the 'cron_secret' setting that the
// build's migrate step makes for the Supabase timer (pg_cron, every 5 minutes; see scripts/migrate.mjs).
const same = (a: string, b: string) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

export async function GET(req: Request) {
  const got = req.headers.get('authorization') ?? '';
  const env = process.env.CRON_SECRET;
  let ok = !!env && same(got, `Bearer ${env}`);
  if (!ok) {
    const db = await getStore().getSetting<string>('cron_secret').catch(() => null);
    ok = typeof db === 'string' && db.length >= 32 && same(got, `Bearer ${db}`);
  }
  if (!ok) return NextResponse.json({ error: 'Not allowed' }, { status: 401 });
  // First, so a slow mailbox can't hold them up. Only this timer starts the reminders and the daily exports.
  const [exported, reminded] = await Promise.all([
    // File exports that are due.
    sendDue(true).catch((e) => (console.error('[dock export]', e), 0)),
    // At 14:00, ask carriers for tomorrow's missing pick-up times (it does nothing the rest of the day).
    remindCarriers().catch((e) => (console.error('[carrier reminder]', e), 0)),
  ]);
  try {
    const r = await checkMailbox(getStore(), true);
    // Also the daily archive of old bookings (it skips itself if it ran in the last 12 hours).
    const a = await autoArchive(getStore()).catch((e) => (console.error('[dock archive]', e), null));
    return NextResponse.json({ ok: true, checked: !!r, error: r?.error, archived: a?.moved ?? 0, exported, reminded });
  } catch (e) {
    return serverError('dock mail cron', e);
  }
}
