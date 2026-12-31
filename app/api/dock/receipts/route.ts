import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { senders } from '@/lib/carrier-mail';
import { getReceipts, receiptMail, receiptSample, sameCarrier, setReceipts } from '@/lib/carrier-receipt';
import { logAdmin } from '@/lib/dock-log';
import { addresses } from '@/lib/dock-mail';
import { notifyLog, resendReceipt, testReceipt } from '@/lib/dock-notify';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Carrier receipts (Settings > Carrier receipts in the dock app). Super users only, read fresh so a role change applies at once.
async function superUser() {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  return p?.is_admin ? p : null;
}
const refuse = (error: string, status = 400) => NextResponse.json({ error }, { status });
const str = (v: unknown, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

// What the change log calls each one.
const DETAILS = { name: 'Company name', phone: 'Phone', email: 'Email', abn: 'ABN', loaded: 'Disclaimer when loaded', unloaded: 'Disclaimer when unloaded' };
type Detail = keyof typeof DETAILS;

async function state() {
  const [settings, log, via] = await Promise.all([getReceipts(), notifyLog(true), senders()]);
  return NextResponse.json({ settings, log, sender: via[0]?.from ?? '' }, { headers: { 'Cache-Control': 'no-store' } });
}

// ?preview=<carrier> opens the PDF they'd get for their last finished job.
export async function GET(req: Request) {
  try {
    if (!(await superUser())) return refuse('Only a Super user can use carrier receipts.', 403);
    const carrier = str(new URL(req.url).searchParams.get('preview'));
    if (!carrier) return await state();
    const { booking, docks } = await receiptSample(carrier);
    const file = (await receiptMail(booking, docks)).attachments![0];
    return new NextResponse(new Uint8Array(file.content), { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="receipt.pdf"; filename*=UTF-8''${encodeURIComponent(file.filename)}`, 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('dock receipts', e);
  }
}

// { op: 'carrier', carrier, on }, { op: 'details', details }, { op: 'test', carrier, to } or { op: 'resend', id }
export async function POST(req: Request) {
  try {
    const p = await superUser();
    if (!p) return refuse('Only a Super user can use carrier receipts.', 403);
    const b = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const carrier = str(b?.carrier);
    if (b?.op === 'carrier' && carrier) {
      const s = await getReceipts();
      const others = s.carriers.filter((c) => !sameCarrier(c, carrier));
      await setReceipts({ ...s, carriers: b.on === true ? [...others, carrier] : others });
      await logAdmin(p.name, `Carrier receipts turned ${b.on === true ? 'on' : 'off'} for ${carrier}`);
      return await state();
    }
    if (b?.op === 'details') {
      const d = (b.details && typeof b.details === 'object' ? b.details : {}) as Record<string, unknown>;
      const name = str(d.name);
      if (!name) return refuse('Add the company name.');
      if (str(d.email) && addresses(str(d.email))?.length !== 1) return refuse("That email address doesn't look right.");
      const was = await getReceipts();
      const next = { ...was, name, phone: str(d.phone, 40), email: str(d.email), abn: str(d.abn, 30), loaded: str(d.loaded, 800), unloaded: str(d.unloaded, 800) };
      await setReceipts(next);
      const changes = Object.entries(DETAILS).filter(([k]) => was[k as Detail] !== next[k as Detail]).map(([k, label]) => ({ label, was: was[k as Detail] || 'blank', now: next[k as Detail] || 'blank' }));
      if (changes.length) await logAdmin(p.name, 'Carrier receipt details changed', { changes });
      return await state();
    }
    if (b?.op === 'test' && carrier) {
      const to = addresses(str(b.to, 300));
      if (to?.length !== 1) return refuse('Type one email address to send the test to.');
      try {
        await testReceipt(carrier, to);
      } catch (e) {
        console.error('[carrier receipt] test', e);
        return refuse(`The test wasn't confirmed as sent. ${e instanceof Error ? e.message : ''}`, 502);
      }
      return NextResponse.json({ to });
    }
    if (b?.op === 'resend') {
      if (!(await resendReceipt(str(b.id, 64)))) return refuse("That receipt can't be sent again.", 409);
      return await state();
    }
    return refuse('Bad request');
  } catch (e) {
    return serverError('dock receipts', e);
  }
}
