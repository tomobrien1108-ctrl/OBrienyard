import { NextResponse, after } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { archiveBefore, autoArchive, autoRollover, bayOps, bookingRequest, dockStore, isCol, isDocId, nextBookingNo, opNumbers, renameInBooking, type Doc } from '@/lib/dock';
import { getStore } from '@/lib/store';
import { checkMailbox } from '@/lib/dock-mail';
import { dockRoleOf, portalOK, yardOK } from '@/lib/roles';
import type { Session } from '@/lib/types';

// What this person can do in the dock app right now (read fresh, so a role change applies within seconds).
// Their name is read fresh too: the sign-in keeps the name from when they signed in.
async function roleOf(s: Session) {
  const p = await getStore().getStaff(s.sub);
  if (p) s.name = p.name;
  return p ? dockRoleOf(p) : null;
}
async function accessOf(s: Session) {
  const p = await getStore().getStaff(s.sub);
  if (p) s.name = p.name;
  return p ? { role: dockRoleOf(p), yard: yardOK(p), portal: portalOK(p) } : null;
}

export const dynamic = 'force-dynamic';

// Dock bookings for signed-in staff: everything, plus who is signed in.
// ?since=<time from the last answer> sends only what changed, so phones and tablets poll cheaply.
export async function GET(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const signedInAs = s.name;
  try {
    // A few seconds of overlap so a save landing during the last read is never missed.
    const now = new Date(Date.now() - 5000).toISOString();
    const since = new URL(req.url).searchParams.get('since');
    const acc = await accessOf(s);
    if (!acc) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
    const me = { name: s.name, isAdmin: acc.role === 'super', ...acc };
    // Staff names, for picking the forklift operator on each bay.
    const staff = since ? undefined : (await getStore().listStaff()).map((x) => x.name);
    const headers = { 'Cache-Control': 'no-store' };
    // While the dock app is open, book any new warehouse emails (every 2 minutes at most), after answering.
    after(() => checkMailbox(getStore()).catch((e) => console.error('[dock mail]', e)));
    // Once a day, move bookings older than the archive cut-off out of the live list.
    after(() => autoArchive(getStore()).catch((e) => console.error('[dock archive]', e)));
    // Once a day, just after midnight, move bookings nobody started or finished onto today.
    after(() => autoRollover(getStore()).catch((e) => console.error('[dock rollover]', e)));
    // Bookings dated before this are in the archive: the page asks for them when someone looks at an old day or searches.
    const archive = { before: archiveBefore() };
    // Requesters never see the bookings or bays: only the lists (for the carrier box) and their own requests.
    if (acc.role === 'requester') {
      const data = await dockStore().all();
      const appts = data.appts.filter((a) => a.reqBy === s.name).map((a) => ({ id: a.id, no: a.no, date: a.date, start: a.start, duration: a.duration, carrier: a.carrier, supplier: a.supplier, task: a.task, pallets: a.pallets, ref: a.ref, status: a.status, reqBy: a.reqBy, created: a.created }));
      return NextResponse.json({ appts, docks: [], lists: data.lists, at: now, me, staff: undefined }, { headers });
    }
    // Forklift view only ever gets the bays they're an operator on, and those bays' bookings.
    // They always get the full (filtered) list, so a bay given to them later shows its bookings at once.
    if (acc.role === 'forklift') {
      const data = await dockStore().all();
      // Their number is worked out from every bay, as this page only gets their own.
      const nos = opNumbers(data.docks);
      const docks = data.docks.filter((d) => bayOps(d).some((n) => n === s.name || n === signedInAs)).map((d) => ({ ...d, opno: nos.get(d.id) }));
      const mine = new Set(docks.map((d) => d.id));
      const appts = data.appts.filter((a) => typeof a.door === 'string' && mine.has(a.door));
      return NextResponse.json({ ...data, docks, appts, at: now, me, staff }, { headers });
    }
    if (since && !Number.isNaN(Date.parse(since))) {
      return NextResponse.json({ ...(await dockStore().since(since)), delta: true, at: now, me, archive }, { headers });
    }
    const data = await dockStore().all();
    return NextResponse.json({ ...data, at: now, me, staff, archive }, { headers });
  } catch (e) {
    return serverError('dock load', e);
  }
}

// Save or remove one booking, bay, or the lists. Body: { op: 'put' | 'del', col, id, data? }
export async function POST(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { op?: string; col?: unknown; id?: unknown; data?: unknown } | null;
  if (!body || !isCol(body.col) || !isDocId(body.id)) return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  if (body.col === 'settings' && body.id !== 'docklists') return NextResponse.json({ error: 'Bad request' }, { status: 400 });
  const signedInAs = s.name;
  try {
    const role = await roleOf(s);
    if (!role) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
    // Forklift view can work its trucks (update bookings) but not add or remove anything else.
    if (role === 'forklift' && (body.col !== 'appts' || body.op !== 'put')) return NextResponse.json({ error: 'Forklift view can only update bookings.' }, { status: 403 });
    if (role === 'forklift') {
      // Only bookings on a bay they're an operator on, and they can't move a booking to another bay.
      const old = await dockStore().get('appts', body.id);
      const bay = old && typeof old.door === 'string' && old.door ? await dockStore().get('docks', old.door) : null;
      if (!old || !bay || !bayOps(bay).some((n) => n === s.name || n === signedInAs)) return NextResponse.json({ error: 'Forklift view can only update bookings on their own bay.' }, { status: 403 });
      if (body.data && typeof body.data === 'object') (body.data as Doc).door = old.door;
    }
    // Their name changed while they were signed in: a save from before the page caught up (or from a tablet that
    // was offline) still has the old name on the job.
    if (s.name !== signedInAs && body.col === 'appts' && body.op === 'put' && body.data && typeof body.data === 'object') {
      body.data = renameInBooking(body.data as Doc, signedInAs, s.name) ?? body.data;
    }
    // Requesters can only send a new booking request. The server sets the number, status and bay.
    if (role === 'requester') {
      if (body.col !== 'appts' || body.op !== 'put' || !body.data || typeof body.data !== 'object') return NextResponse.json({ error: 'Requesters can only send booking requests.' }, { status: 403 });
      if (await dockStore().get('appts', body.id)) return NextResponse.json({ error: 'Requesters can only send new booking requests.' }, { status: 403 });
      const r = bookingRequest(body.id, body.data as Doc, s.name);
      if ('error' in r) return NextResponse.json({ error: r.error }, { status: 400 });
      const no = await nextBookingNo();
      const clean: Doc = { ...r.booking, no };
      await dockStore().put('appts', body.id, clean);
      return NextResponse.json({ ok: true, no });
    }
    // View only can't change anything. Bookers work on bookings (and the lists a booking adds to), not bays.
    if (role === 'view') return NextResponse.json({ error: 'View only: you can look but not change anything.' }, { status: 403 });
    if (role === 'booker' && body.col === 'docks') return NextResponse.json({ error: "Bookers can't change bays." }, { status: 403 });
    if (role === 'booker' && body.op === 'del') return NextResponse.json({ error: "Bookers can't delete bookings." }, { status: 403 });
    // Changing (or deleting) an archived booking moves it back into the live list first (until the next daily archive).
    if (body.col === 'appts') await dockStore().restore(body.id);
    // A Booker's new booking, or a change to its date or time, is only a request: a Supervisor approves it and picks the bay.
    if (role === 'booker' && body.col === 'appts' && body.op === 'put' && body.data && typeof body.data === 'object') {
      const d = body.data as Doc;
      const old = await dockStore().get('appts', body.id);
      const timed = !old || old.date !== d.date || old.start !== d.start || Number(old.duration) !== Number(d.duration);
      d.door = old ? (old.door ?? '') : '';
      d.status = timed ? 'Requested' : old!.status;
      if (old) d.steps = old.steps;
    }
    // Bays and the carrier/supplier lists are changed on Bays & carriers, which is for Super users.
    if (role === 'supervisor' && body.col === 'docks' && body.op === 'del') return NextResponse.json({ error: 'Only a Super user can remove a bay.' }, { status: 403 });
    if (body.op === 'del') {
      await dockStore().del(body.col, body.id);
    } else if (body.op === 'put' && body.data && typeof body.data === 'object' && !Array.isArray(body.data)) {
      await dockStore().put(body.col, body.id, { ...(body.data as Doc), id: body.id });
    } else {
      return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('dock save', e);
  }
}
