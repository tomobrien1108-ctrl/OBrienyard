import { NextResponse, after } from 'next/server';
import { arrivalInfo, bookingDays, findCarrierLink, forCarrier, MAX_PER_HOUR, whenProblem, type CarrierLink } from '@/lib/carrier-links';
import { canConfirm, confirmReceived } from '@/lib/carrier-mail';
import { addresses } from '@/lib/dock-mail';
import { bookingRequest, dockStore, isDocId, nextBookingNo } from '@/lib/dock';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// The carriers' booking page (no sign in). The code in the link is the key, and a caller only ever gets
// the requests made with that link: all of them on a carrier's own link, or the ones this device sent on a shared one.
const headers = { 'Cache-Control': 'no-store' };
const refuse = (error: string, status: number) => NextResponse.json({ error }, { status, headers });
const OFF = 'This booking link has been turned off. Please ask O’Brien Logistics for a new one.';
// Outsiders get a plain message; the detail goes to the server log.
function failed(where: string, e: unknown) {
  console.error(`[${where}]`, e);
  return refuse('Something went wrong at our end. Please try again in a minute.', 500);
}

// Requests made with this link, dated from a week ago on.
async function madeWith(link: CarrierLink) {
  const from = new Date(Date.now() - 7 * 86400000).toISOString().slice(0, 10);
  const { appts } = await dockStore().window(from, '9999-12-31');
  return appts.filter((a) => a.via === link.id);
}

export async function GET(req: Request) {
  try {
    const u = new URL(req.url).searchParams;
    const link = await findCarrierLink(u.get('k'));
    if (!link) return refuse(OFF, 404);
    const ids = new Set((u.get('ids') ?? '').split(',').filter(isDocId).slice(0, 50));
    const mine = !link.carrier && !ids.size ? [] : (await madeWith(link)).filter((a) => link.carrier || ids.has(a.id));
    const requests = mine.map(forCarrier).sort((a, b) => Number(b.created) - Number(a.created)).slice(0, 50);
    const arrival = arrivalInfo(await dockStore().get('settings', 'docklists'));
    return NextResponse.json({ carrier: link.carrier, arrival, days: bookingDays(), emails: await canConfirm(), requests }, { headers });
  } catch (e) {
    return failed('carrier booking load', e);
  }
}

export async function POST(req: Request) {
  try {
    const raw = await req.text();
    if (raw.length > 12000) return refuse('That request is too long.', 413);
    let b: Record<string, unknown> | null = null;
    try {
      b = JSON.parse(raw);
    } catch {}
    if (!b || typeof b !== 'object') return refuse('Bad request', 400);
    const link = await findCarrierLink(b.k);
    if (!link) return refuse(OFF, 404);
    // The page makes the id, so sending again after losing signal doesn't book twice.
    const id = b.id;
    if (typeof id !== 'string' || !/^cl-[0-9a-f-]{36}$/.test(id)) return refuse('Bad request', 400);
    const old = await dockStore().get('appts', id);
    if (old) return old.via === link.id ? NextResponse.json({ request: forCarrier(old) }, { headers }) : refuse('Bad request', 400);

    const text = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
    const contact = { name: text(b.contactName, 80), phone: text(b.contactPhone, 40), email: text(b.contactEmail, 120) };
    const carrier = link.carrier || text(b.carrier, 80);
    if (!carrier) return refuse('Add your company name.', 400);
    if (!contact.name || !(contact.phone || contact.email)) return refuse('Add a contact name, and a phone number or email.', 400);
    if (contact.email && addresses(contact.email)?.length !== 1) return refuse('Check the contact email address.', 400);
    const bad = whenProblem(b.date, b.start);
    if (bad) return refuse(bad, 400);
    const hourAgo = Date.now() - 3600e3;
    if ((await madeWith(link)).filter((a) => Number(a.created) > hourAgo).length >= MAX_PER_HOUR) return refuse('Too many requests from this link in the last hour. Please try again later or call the office.', 429);

    const r = bookingRequest(id, { ...b, carrier }, `${carrier} (booking link)`);
    if ('error' in r) return refuse(r.error, 400);
    const booking = { ...r.booking, no: await nextBookingNo(), via: link.id, contact, asked: { date: b.date, start: b.start, notes: r.booking.notes } };
    await dockStore().put('appts', id, booking);
    // After answering, so the carrier never waits on the email or sees it fail.
    if (contact.email) after(() => confirmReceived(id).catch((e) => console.error('[carrier confirmation]', e)));
    return NextResponse.json({ request: forCarrier(booking) }, { headers });
  } catch (e) {
    return failed('carrier booking save', e);
  }
}
