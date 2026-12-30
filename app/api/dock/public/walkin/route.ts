import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { movedTo } from '@/lib/dock-checkin-move';
import { bookingRequest, dockStore, driverWindow, forDriver, nextBookingNo, type Doc } from '@/lib/dock';

export const dynamic = 'force-dynamic';

// A driver at the check-in tablet with no booking (no sign in). The licence must belong to an inducted driver.
// It makes a booking request (status Requested, no operator) that a supervisor approves and allocates,
// exactly like a carrier link request, so nothing reaches a forklift operator until the office says so.
const headers = { 'Cache-Control': 'no-store' };
const refuse = (error: string, status: number) => NextResponse.json({ error }, { status, headers });
const PER_DRIVER_DAY = 3;
const ALL_PER_HOUR = 20;

// Turned off (Tom, Dec 2026): drivers whose booking doesn't come up see the office instead. Set true to bring it back, and WALKIN in public/dock/app.html.
const WALKIN_ON = false;

export async function POST(req: Request) {
  try {
    if (!WALKIN_ON) return refuse('Please see the office to check in.', 403);
    const raw = await req.text();
    if (raw.length > 6000) return refuse('That request is too long.', 413);
    let b: Record<string, unknown> | null = null;
    try {
      b = JSON.parse(raw);
    } catch {}
    if (!b || typeof b !== 'object') return refuse('Bad request', 400);
    const id = b.id;
    if (typeof id !== 'string' || !/^wk-[0-9a-f-]{36}$/.test(id)) return refuse('Bad request', 400);
    const text = (v: unknown, n: number) => (typeof v === 'string' ? v.trim().slice(0, n) : '');
    const lic = text(b.lic, 30).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const store = dockStore();
    const lists = await store.get('settings', 'docklists');
    const drivers = Array.isArray(lists?.drivers) ? (lists!.drivers as Record<string, unknown>[]) : [];
    const me = lic.length >= 5 ? drivers.find((d) => d.lic === lic) : undefined;
    if (!me) return refuse('Do the site induction first, or call the office.', 403);

    // Sending again after losing signal doesn't make a second booking.
    const old = await store.get('appts', id);
    if (old) return old.walkin && old.lic === lic ? NextResponse.json({ booking: forDriver(old) }, { headers }) : refuse('Bad request', 400);

    const went = await movedTo(id);
    if (went && went.lic === lic) return NextResponse.json({ booking: forDriver(went) }, { headers });

    const task = text(b.task, 20);
    if (!['Load', 'Unload', 'Cross-dock'].includes(task)) return refuse('Pick load, unload or cross-dock.', 400);
    const carrier = text(b.carrier, 80);
    const supplier = text(b.supplier, 80);
    const rego = text(b.rego, 20).toUpperCase();
    if (!supplier) return refuse('Enter the customer.', 400);
    if (!carrier) return refuse('Enter your transport company.', 400);
    if (!rego) return refuse('Enter your truck rego.', 400);

    const w = driverWindow();
    const { appts } = await store.window(w.from, w.to);
    const walkins = appts.filter((a) => a.walkin);
    const now = new Date();
    const date = now.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' });
    const start = now.toLocaleTimeString('en-GB', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hour12: false });
    if (walkins.filter((a) => a.lic === lic && a.date === date).length >= PER_DRIVER_DAY) return refuse('You have already asked for a check-in without a booking today. Please call the office.', 429);
    if (walkins.filter((a) => Number(a.created) > Date.now() - 3600e3).length >= ALL_PER_HOUR) return refuse('Too many check-ins without a booking in the last hour. Please call the office.', 429);

    const name = String(me.name ?? '');
    const by = `${name} (driver, no booking)`;
    const r = bookingRequest(id, { task, carrier, supplier, ref: text(b.ref, 120), dest: text(b.dest, 120), pallets: b.pallets, rego, date, start, duration: 60, driver: name, phone: String(me.phone ?? '') }, by);
    if ('error' in r) return refuse(r.error, 400);
    const known = Array.isArray(lists?.carriers) && (lists!.carriers as unknown[]).some((c) => String(c).trim().toLowerCase() === carrier.toLowerCase());
    const t = Date.now();
    const booking: Doc = {
      ...r.booking,
      no: await nextBookingNo(),
      walkin: true,
      lic,
      ...(known ? {} : { carrierBy: 'driver' }),
      history: [{ t, what: `Driver ${name} arrived with no booking and asked to be checked in for ${task === 'Unload' ? 'an unload' : task === 'Load' ? 'a load' : 'a cross-dock'} (needs approval)`, by }],
    };
    await store.put('appts', id, booking);
    return NextResponse.json({ booking: forDriver(booking) }, { headers });
  } catch (e) {
    return serverError('dock walk-in', e);
  }
}
