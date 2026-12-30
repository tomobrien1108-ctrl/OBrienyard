import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { senders } from '@/lib/carrier-mail';
import { dayBefore, dayReport } from '@/lib/day-report';
import { getReport, lastReport, setReport, testReport } from '@/lib/day-report-mail';
import { addresses } from '@/lib/dock-mail';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { yardNow } from '@/lib/tv';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// The daily Excel of the day's work: who it's emailed to, a test, and a download for any day. Super users only, checked fresh.
async function superUser() {
  const s = await getSession();
  return !!s && !!(await getStore().getStaff(s.sub))?.is_admin;
}
const refuse = (error: string, status: number) => NextResponse.json({ error }, { status });
const isDay = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

async function answer() {
  const [settings, last, via] = await Promise.all([getReport(), lastReport(), senders()]);
  return NextResponse.json({ ...settings, last, sender: via[0]?.from ?? '', yesterday: dayBefore(yardNow().date) }, { headers: { 'Cache-Control': 'no-store' } });
}

// ?day=2026-12-30 downloads that day's file.
export async function GET(req: Request) {
  try {
    if (!(await superUser())) return refuse('Only a Super user can use the daily Excel.', 403);
    const day = new URL(req.url).searchParams.get('day');
    if (day === null) return await answer();
    if (!isDay(day)) return refuse('Pick a date.', 400);
    const r = await dayReport(day);
    return new NextResponse(new Uint8Array(r.content), {
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="${r.filename}"`, 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return serverError('day report', e);
  }
}

// { op: 'save', on, to } or { op: 'test', to, day }
export async function POST(req: Request) {
  try {
    if (!(await superUser())) return refuse('Only a Super user can use the daily Excel.', 403);
    const b = (await req.json().catch(() => null)) as { op?: unknown; on?: unknown; to?: unknown; day?: unknown } | null;
    if (!b || (b.op !== 'save' && b.op !== 'test')) return refuse('Bad request', 400);
    const to = addresses(typeof b.to === 'string' ? b.to.slice(0, 1000) : '');
    if (!to) return refuse("One of the addresses doesn't look right. Use up to 10, with commas between them.", 400);
    if (!to.length && (b.op === 'test' || b.on)) return refuse('Add at least one email address first.', 400);
    if (b.op === 'test') {
      const r = await testReport(isDay(b.day) ? b.day : dayBefore(yardNow().date), to);
      if ('error' in r) return refuse(`The test wasn't sent. ${r.error}`, 502);
    } else await setReport({ on: b.on === true, to: to.join(', ') });
    return await answer();
  } catch (e) {
    return serverError('day report', e);
  }
}
