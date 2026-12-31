import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { logAdmin } from '@/lib/dock-log';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { sheetToText, sheetsToOrders, bookFromEmail, addresses, canSend, checkMailbox, rereadMailbox, getMailSettings, mailReader, getMailStatus, getMailStep, mailBusy, parseBookingEmail, setMailSettings } from '@/lib/dock-mail';

export const dynamic = 'force-dynamic';
export const maxDuration = 300;

// Warehouse booking emails: settings, status, "check now", and paste-an-email (try it, or book from it by hand).
// Only Super users (the panel is on Operators, carriers & users). Read fresh, so a role change applies at once.
async function superUser() {
  const s = await getSession();
  if (!s) return { s: null, res: NextResponse.json({ error: 'Please sign in.' }, { status: 401 }) };
  if (!(await getStore().getStaff(s.sub))?.is_admin) return { s: null, res: NextResponse.json({ error: 'Only a Super user can use warehouse booking emails.' }, { status: 403 }) };
  return { s, res: null };
}

export async function GET() {
  const { s, res } = await superUser();
  if (!s) return res;
  try {
    const store = getStore();
    const [settings, status, step] = await Promise.all([getMailSettings(store), getMailStatus(store), getMailStep(store)]);
    const { done: _done, ...st } = status;
    const reader = mailReader(settings.mailbox);
    return NextResponse.json({ settings, status: st, step, graph: reader.ready, reader: reader.kind, sender: canSend(settings.mailbox), isAdmin: s.isAdmin }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('dock mail', e);
  }
}

type Body = { op?: string; days?: unknown; sendTo?: unknown; mailbox?: unknown; subject?: unknown; from?: unknown; on?: unknown; email?: { subject?: unknown; body?: unknown; file?: unknown } };
const str = (v: unknown, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export async function POST(req: Request) {
  const { s, res } = await superUser();
  if (!s) return res;
  const b = (await req.json().catch(() => null)) as Body | null;
  if (!b) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  try {
    const store = getStore();
    if (b.op === 'settings') {
      if (!s.isAdmin) return NextResponse.json({ error: 'Only a manager can change this.' }, { status: 403 });
      const mailbox = str(b.mailbox, 120);
      if (mailbox && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(mailbox)) return NextResponse.json({ error: 'That mailbox address doesn\'t look right.' }, { status: 400 });
      const sendTo = addresses(str(b.sendTo, 500));
      if (sendTo === null) return NextResponse.json({ error: 'One of the "Send PDFs to" addresses doesn\'t look right.' }, { status: 400 });
      const was = await getMailSettings(store);
      const next = { mailbox, subject: str(b.subject, 80), from: str(b.from, 200), on: !!b.on && !!mailbox, sendTo: sendTo.join(', ') };
      await setMailSettings(store, next);
      const words = { mailbox: 'mailbox', subject: 'subject', from: 'sender', on: 'reading emails', sendTo: 'send PDFs to' };
      const say = (v: unknown) => (typeof v === 'boolean' ? (v ? 'on' : 'off') : v || 'blank');
      const diff = (Object.keys(words) as (keyof typeof words)[]).filter((k) => (was[k] || '') !== (next[k] || '')).map((k) => `${words[k]} ${say(was[k] ?? '')} → ${say(next[k])}`);
      if (diff.length) await logAdmin(s.name, `Warehouse email settings changed: ${diff.join(', ')}`);
      return NextResponse.json({ ok: true });
    }
    if (b.op === 'check') {
      const reader = mailReader((await getMailSettings(store)).mailbox);
      if (!reader.ready) return NextResponse.json({ error: reader.kind === 'gmail' ? 'The Gmail app password isn\'t set yet (GMAIL_APP_PASSWORD in Vercel).' : 'The board\'s Microsoft app isn\'t set up yet (MS_TENANT_ID, MS_CLIENT_ID, MS_CLIENT_SECRET).' }, { status: 400 });
      const busy = await mailBusy(store);
      if (busy) return NextResponse.json({ error: `A check is already running (${busy}). Reload this page in a few minutes to see how it went.` }, { status: 409 });
      const r = b.op === 'check' && b.days ? await rereadMailbox(store, Math.min(14, Math.max(1, Number(b.days) || 3))) : await checkMailbox(store, true);
      if (!r) return NextResponse.json({ error: 'Add the mailbox and turn it on first.' }, { status: 400 });
      const { done: _done, ...st } = r;
      return NextResponse.json({ status: st });
    }
    if (b.op === 'try' || b.op === 'book') {
      const subject = str(b.email?.subject, 300);
      const body = str(b.email?.body, 50000);
      // The attachment (Pack Job details.XLS), sent as base64.
      const file = typeof b.email?.file === 'string' && b.email.file.length < 7e6 ? b.email.file : '';
      let sheetText = '';
      let orders: ReturnType<typeof sheetsToOrders> = [];
      if (file) {
        try {
          const buf = Buffer.from(file, 'base64');
          sheetText = sheetToText(buf);
          orders = sheetsToOrders([buf]);
        } catch {
          return NextResponse.json({ error: 'Couldn\'t read that spreadsheet.' }, { status: 400 });
        }
      }
      if (!body && !subject && !sheetText) return NextResponse.json({ error: 'Paste the email or choose its attachment first.' }, { status: 400 });
      const html = /<(table|div|p|br|td)\b/i.test(body);
      if (b.op === 'try') return NextResponse.json({ orders: orders.length ? orders : [parseBookingEmail(subject, sheetText ? sheetText + '\n' + body : body, html && !sheetText)] });
      const r = await bookFromEmail({ id: 'paste-' + Date.now() + '-' + Math.random(), subject, receivedDateTime: new Date().toISOString(), from: { emailAddress: { address: '', name: s.name } }, body: { contentType: html ? 'html' : 'text', content: body }, sheetText, orders });
      return NextResponse.json({ results: r });
    }
    return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  } catch (e) {
    return serverError('dock mail', e);
  }
}
