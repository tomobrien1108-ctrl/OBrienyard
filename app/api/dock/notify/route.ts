import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { addresses } from '@/lib/dock-mail';
import { getRules, isEvent, NOTIFY_EVENTS, notifyLog, notifySender, sendTest, setRules, type NotifyRule } from '@/lib/dock-notify';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Notification rules (Settings > Notifications in the dock app). Super users only, read fresh so a role change applies at once.
async function refuse() {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  if (!(await getStore().getStaff(s.sub))?.is_admin) return NextResponse.json({ error: 'Only a Super user can change notifications.' }, { status: 403 });
  return null;
}

const bad = (error: string) => NextResponse.json({ error }, { status: 400 });
const str = (v: unknown, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function readRule(v: unknown): NotifyRule | string {
  const r = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const events = (Array.isArray(r.events) ? r.events : []).filter(isEvent);
  if (!events.length) return 'Tick at least one thing to send an email for.';
  const to = addresses(str(r.to, 1000));
  if (!to) return 'One of the email addresses doesn\'t look right (10 at most).';
  if (!to.length) return 'Add the email address to send to.';
  const task = str(r.task);
  return { id: str(r.id, 64) || crypto.randomUUID(), carrier: str(r.carrier), customer: str(r.customer), task: ['Load', 'Unload', 'Container unload', 'Cross-dock unload', 'Cross-dock', 'Task'].includes(task) ? task : '', events: [...new Set(events)], to, notes: r.notes !== false, on: r.on !== false };
}

async function state() {
  const [rules, log, sender] = await Promise.all([getRules(), notifyLog(), notifySender()]);
  return NextResponse.json({ rules, log, sender, events: NOTIFY_EVENTS }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function GET() {
  try {
    return (await refuse()) ?? (await state());
  } catch (e) {
    return serverError('dock notify', e);
  }
}

// Body: { op: 'save' | 'test', rule } or { op: 'del', id }
export async function POST(req: Request) {
  try {
    const no = await refuse();
    if (no) return no;
    const b = (await req.json().catch(() => null)) as { op?: string; rule?: unknown; id?: unknown } | null;
    if (b?.op === 'del') {
      await setRules((await getRules()).filter((r) => r.id !== b.id));
      return state();
    }
    if (b?.op !== 'save' && b?.op !== 'test') return bad('Bad request');
    const rule = readRule(b.rule);
    if (typeof rule === 'string') return bad(rule);
    if (b.op === 'test') {
      try {
        await sendTest(rule);
      } catch (e) {
        if (e instanceof Error && /^Gmail/.test(e.message)) return NextResponse.json({ error: e.message }, { status: 502 });
        throw e;
      }
      return NextResponse.json({ ok: true, to: rule.to });
    }
    const rules = await getRules();
    const i = rules.findIndex((r) => r.id === rule.id);
    if (i < 0 && rules.length >= 100) return bad('That\'s the most rules there can be (100). Delete one first.');
    await setRules(i < 0 ? [...rules, rule] : rules.map((r) => (r.id === rule.id ? rule : r)));
    return state();
  } catch (e) {
    return serverError('dock notify', e);
  }
}
