import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { canConfirm } from '@/lib/carrier-mail';
import { getRemind, isLate, lastRun, plan, sendTest, setRemind } from '@/lib/carrier-remind';
import { logAdmin } from '@/lib/dock-log';
import { addresses } from '@/lib/dock-mail';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Pick-up time reminders: on or off, where replies go, and a preview of tomorrow's. Super users only, checked fresh.
async function superUser() {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  return p?.is_admin ? p : null;
}
const refuse = (error: string, status: number) => NextResponse.json({ error }, { status });

async function answer() {
  const [settings, last, next, sender] = await Promise.all([getRemind(), lastRun(), plan(), canConfirm()]);
  return NextResponse.json({ ...settings, last, ...next, sender, late: isLate() }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function GET() {
  try {
    return (await superUser()) ? await answer() : refuse('Only a Super user can manage reminders.', 403);
  } catch (e) {
    return serverError('carrier reminders', e);
  }
}

// { op: 'save', on, replyTo } or { op: 'test', replyTo }
export async function POST(req: Request) {
  try {
    const p = await superUser();
    if (!p) return refuse('Only a Super user can manage reminders.', 403);
    const b = (await req.json().catch(() => null)) as { op?: unknown; on?: unknown; replyTo?: unknown } | null;
    if (!b || (b.op !== 'save' && b.op !== 'test')) return refuse('Bad request', 400);
    const to = addresses(typeof b.replyTo === 'string' ? b.replyTo.slice(0, 120) : '');
    if (!to || to.length > 1) return refuse("That reply address doesn't look right. Use one email address.", 400);
    if (!to.length && (b.op === 'test' || b.on)) return refuse('Add the address carriers should reply to first.', 400);
    if (b.op === 'test') {
      if (!(await canConfirm())) return refuse("Emailing isn't set up yet, so the test wasn't sent.", 400);
      if (!(await sendTest(to[0]))) return refuse("The test couldn't be sent. Check the mailbox under Warehouse booking emails.", 502);
    } else {
      const was = await getRemind();
      const next = { on: b.on === true, replyTo: to[0] ?? '' };
      await setRemind(next);
      if (was.on !== next.on || was.replyTo !== next.replyTo) await logAdmin(p.name, `Pick-up time reminders ${next.on ? 'on' : 'off'}, replies to ${next.replyTo || 'blank'}. It was: ${was.on ? 'on' : 'off'}, replies to ${was.replyTo || 'blank'}`);
    }
    return await answer();
  } catch (e) {
    return serverError('carrier reminders', e);
  }
}
