import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { dockStore, isDocId, type Doc } from '@/lib/dock';
import { dockRoleOf } from '@/lib/roles';
import { addresses, canSend, getMailSettings, sender } from '@/lib/dock-mail';
import { gmailSend, gmailSender, hasGmail } from '@/lib/gmail';
import { GRAPH_SEND_MAX, graphSendMail } from '@/lib/graph';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Email a booking's PDF (made in the browser) from the dock app's mailbox (Microsoft 365) or its Gmail account.
// carrier: the load's carrier copy; the address is remembered for that carrier. Supervisors and Super users only. The booking's history records who sent what to whom.
// ids: one PDF for several bookings (ticked on the bookings list); each one's history gets the note.
type Body = { id?: unknown; ids?: unknown; to?: unknown; subject?: unknown; note?: unknown; filename?: unknown; pdf?: unknown; carrier?: unknown };
const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// Who each carrier's PDFs were last sent to, by carrier name in lower case. Kept on the server: drivers' phones never see it.
const CARRIER_KEY = 'dock-carrier-mail';
const carrierKey = (v: unknown) => str(v, 200).toLowerCase();
const carrierMail = async () => (await getStore().getSetting<Record<string, string>>(CARRIER_KEY)) ?? {};

async function allowed() {
  const s = await getSession();
  if (!s) return { s: null, res: NextResponse.json({ error: 'Please sign in.' }, { status: 401 }) };
  const me = await getStore().getStaff(s.sub);
  if (me) s.name = me.name;
  const role = me ? dockRoleOf(me) : null;
  if (role !== 'super' && role !== 'supervisor') return { s: null, res: NextResponse.json({ error: 'Only a Supervisor or Super user can email PDFs.' }, { status: 403 }) };
  return { s, res: null };
}

// Whether emailing is set up, and who PDFs go to by default (for the Email PDF box).
// ?carrier=<name> adds the address last used for that carrier.
export async function GET(req: Request) {
  const { s, res } = await allowed();
  if (!s) return res;
  try {
    const m = await getMailSettings(getStore());
    const carrier = carrierKey(new URL(req.url).searchParams.get('carrier'));
    const carrierTo = carrier ? (await carrierMail())[carrier] ?? '' : '';
    return NextResponse.json({ from: canSend(m.mailbox), sendTo: m.sendTo ?? '', carrierTo }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('dock mail send', e);
  }
}

export async function POST(req: Request) {
  const { s, res } = await allowed();
  if (!s) return res;
  const b = (await req.json().catch(() => null)) as Body | null;
  if (!b) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  try {
    const via = sender((await getMailSettings(getStore())).mailbox);
    if (!via) return NextResponse.json({ error: 'Emailing isn\'t set up yet: the dock app needs its Microsoft 365 mailbox, or a Gmail address and app password (Operators, carriers & users > Warehouse booking emails).' }, { status: 400 });
    const to = addresses(str(b.to, 600));
    if (!to || !to.length) return NextResponse.json({ error: 'Add up to 10 email addresses, separated by commas.' }, { status: 400 });
    const pdf = typeof b.pdf === 'string' && b.pdf.length < 11e6 ? Buffer.from(b.pdf, 'base64') : null;
    if (!pdf || pdf.subarray(0, 5).toString() !== '%PDF-') return NextResponse.json({ error: 'The PDF didn\'t come through. Try again.' }, { status: 400 });
    const store = dockStore();
    const many = Array.isArray(b.ids);
    const ids = [...new Set(many ? (b.ids as unknown[]) : [str(b.id, 80)])].filter(isDocId);
    if (ids.length > 100) return NextResponse.json({ error: 'Email up to 100 bookings at a time.' }, { status: 400 });
    const found: Doc[] = [];
    for (const id of ids) {
      let a = await store.get('appts', id);
      // An older load may be in the archive.
      if (!a && (await store.restore(id))) a = await store.get('appts', id);
      if (a) found.push(a);
    }
    const j = found[0];
    if (many && found.length < ids.length) return NextResponse.json({ error: 'Some of these bookings have been deleted since. Close this and tick them again.' }, { status: 409 });
    if (!j) return NextResponse.json({ error: 'That booking wasn\'t found.' }, { status: 404 });
    const filename = (str(b.filename, 120) || (many ? 'Dock bookings.pdf' : `Dock booking ${j.no}.pdf`)).replace(/[\\/:*?"<>|\r\n]/g, '-');
    const subject = str(b.subject, 200) || filename.replace(/\.pdf$/i, '');
    const note = str(b.note, 2000);
    const mail = { to, subject, text: (note ? note + '\n\n' : '') + `Attached: ${filename}\n${many ? `Bookings: ${found.map((a) => a.no).join(', ')}\n` : ''}\nSent by ${s.name} from the O'Brien dock app.`, attachments: [{ filename, content: pdf }] };
    // Microsoft 365 takes about 3 MB per send from the app; a bigger PDF (lots of photos) goes by Gmail if that's set up too.
    const big = pdf.length > GRAPH_SEND_MAX && hasGmail() && gmailSender() ? gmailSender() : '';
    if (via.via === 'microsoft' && !big) await graphSendMail(via.from, mail);
    else await gmailSend(big || via.from, mail);
    const entry = { t: Date.now(), what: `Emailed "${filename}" to ${to.join(', ')}`, by: s.name };
    // The email has gone, so a problem noting it on one booking mustn't look like a failed send.
    for (const a of found) {
      try {
        const cur = await store.get('appts', a.id); // read again: sending takes a few seconds
        if (cur) await store.put('appts', a.id, { ...cur, history: [...((cur.history as unknown[]) ?? []), entry] });
      } catch (e) {
        console.error('[dock mail send] history', a.id, e);
      }
    }
    const carrier = b.carrier === true ? carrierKey(j.carrier) : '';
    // The email has gone, so a problem remembering the address mustn't look like a failed send.
    if (carrier) await carrierMail().then((m) => getStore().setSetting(CARRIER_KEY, { ...m, [carrier]: to.join(', ') })).catch((e) => console.error('[dock mail send] carrier address', e));
    return NextResponse.json({ ok: true, to, entry });
  } catch (e) {
    if (e instanceof Error && /^(Gmail|Microsoft)/.test(e.message)) return NextResponse.json({ error: e.message }, { status: 502 });
    return serverError('dock mail send', e);
  }
}
