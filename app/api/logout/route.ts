import { NextResponse } from 'next/server';
import { clearSession, tabletFree } from '@/lib/session';

export async function POST() {
  await tabletFree().catch(() => {}); // the bookings list stops showing them as the one on the job
  await clearSession();
  return NextResponse.json({ ok: true });
}
