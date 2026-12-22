import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { dockRoleOf } from '@/lib/roles';
import { chatStore } from '@/lib/dock-chat';
import type { Staff } from '@/lib/types';

export const dynamic = 'force-dynamic';

// Live chat: a forklift operator only ever sees and writes in their own conversation.
// Supervisors and Super users see every operator's conversation. Nobody else has the chat.
type Side = 'op' | 'sup';
const sideOf = (p: Staff): Side | null => {
  const r = dockRoleOf(p);
  return r === 'forklift' ? 'op' : r === 'supervisor' || r === 'super' ? 'sup' : null;
};
// Operators a supervisor can write to (a Forklift view account with an email is a tablet's own login, not a person).
const isOperator = (p: Staff) => dockRoleOf(p) === 'forklift' && !p.email;

async function who() {
  const s = await getSession();
  const p = s && (await getStore().getStaff(s.sub));
  return p ? { p, side: sideOf(p) } : null;
}
const signIn = () => NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });
const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);

// ?after=<seq>  only newer messages (0 or missing: the recent ones). ?people=1 also lists the operators, for supervisors.
export async function GET(req: Request) {
  try {
    const w = await who();
    if (!w) return signIn();
    const headers = { 'Cache-Control': 'no-store' };
    if (!w.side) return NextResponse.json({ side: null }, { headers });
    const u = new URL(req.url).searchParams;
    const after = Math.max(0, Math.floor(Number(u.get('after')) || 0));
    const mine = w.side === 'op' ? w.p.id : undefined;
    const [messages, reads, staff] = await Promise.all([
      chatStore().messages(after, mine),
      chatStore().reads(mine),
      w.side === 'sup' && u.get('people') ? getStore().listStaff() : null,
    ]);
    const people = staff?.filter(isOperator).map((x) => ({ id: x.id, name: x.name }));
    return NextResponse.json({ me: w.p.id, side: w.side, messages, reads, people }, { headers });
  } catch (e) {
    return serverError('chat load', e);
  }
}

// Send: { me, id, text, written, about?, to? }   Mark as read: { me, read: <seq>, to? }
// me: who the device thinks is signed in, so a message waiting on a shared tablet can never go out under someone else's name.
export async function POST(req: Request) {
  try {
    const w = await who();
    if (!w) return signIn();
    if (!w.side) return bad('Chat is for forklift operators and supervisors.', 403);
    const b = (await req.json().catch(() => null)) as { me?: unknown; id?: unknown; text?: unknown; written?: unknown; about?: unknown; to?: unknown; read?: unknown } | null;
    if (!b) return bad('Bad request');
    if (b.me !== w.p.id) return bad('Someone else is signed in now.', 409);

    if (b.read !== undefined) {
      const opId = w.side === 'op' ? w.p.id : b.to;
      const seq = Number(b.read);
      if (typeof opId !== 'string' || !opId || !Number.isSafeInteger(seq) || seq < 1) return bad('Bad request');
      await chatStore().markRead(opId, w.side, seq, w.p.name);
      return NextResponse.json({ ok: true });
    }

    const text = typeof b.text === 'string' ? b.text.trim().slice(0, 1000) : '';
    if (!isUuid(b.id) || !text) return bad('Type a message first.');
    let op: Staff | null = w.p;
    if (w.side === 'sup') {
      op = typeof b.to === 'string' ? await getStore().getStaff(b.to) : null;
      if (!op || !isOperator(op)) return bad('That person is no longer a forklift operator.');
    }
    // A tablet's clock can be wrong: never show a message as written in the future.
    const t = Number(b.written);
    const written = new Date(Number.isFinite(t) && t > Date.now() - 14 * 86400e3 ? Math.min(t, Date.now()) : Date.now()).toISOString();
    await chatStore().add({
      id: b.id, op_id: op.id, op_name: op.name, from_op: w.side === 'op', by_id: w.p.id, by_name: w.p.name, text,
      about: w.side === 'op' && typeof b.about === 'string' ? b.about.slice(0, 80) || null : null, written_at: written,
    });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('chat send', e);
  }
}
