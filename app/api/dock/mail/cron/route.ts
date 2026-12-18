import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { checkMailbox } from '@/lib/dock-mail';
import { serverError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// For a scheduler (Vercel Cron, or any uptime pinger) so emails are booked even when no one has the app open.
// Send "Authorization: Bearer <CRON_SECRET>".
export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) return NextResponse.json({ error: 'Not allowed' }, { status: 401 });
  try {
    const r = await checkMailbox(getStore(), true);
    return NextResponse.json({ ok: true, checked: !!r, error: r?.error });
  } catch (e) {
    return serverError('dock mail cron', e);
  }
}
