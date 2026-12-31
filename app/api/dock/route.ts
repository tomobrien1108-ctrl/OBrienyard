import { NextResponse, after } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession, onTablets } from '@/lib/session';
import { archiveBefore, autoArchive, bayOps, bookingRequest, dockStore, isCol, isDocId, nextBookingNo, opNumbers, renameInBooking, type Doc } from '@/lib/dock';
import { getStore } from '@/lib/store';
import { checkMailbox } from '@/lib/dock-mail';
import { sendDue } from '@/lib/dock-notify';
import { isNestleLoad } from '@/lib/nestle';
import { keepEmailed } from '@/lib/nestle-mail';
import { beforeReset, keepReset } from '@/lib/dock-reset';
import { markAlloc } from '@/lib/dock-alert';
import { keepMovedIn } from '@/lib/dock-checkin-move';
import { crossDockLoad, keepXdLink } from '@/lib/cross-dock';
import { keepDeleted, remember } from '@/lib/dock-undo';
import { carrierName } from '@/lib/carrier-names';
import { dockRoleOf, portalOK, yardOK } from '@/lib/roles';
import type { Session } from '@/lib/types';
import { track } from '@/lib/security';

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

// Requesters and forklift tablets don't need carriers' and customers' emails and phone numbers.
// Neither can save the lists, so what's left out here is never written back.
// Nor do they need drivers' licence numbers from Settings › Drivers, trucks & trailers.
const withoutContacts = (l: Record<string, unknown> | null) => {
  if (!l) return l;
  const f = l.fleet as { drivers?: Record<string, unknown>[] } | undefined;
  const fleet = f && Array.isArray(f.drivers) ? { ...f, drivers: f.drivers.map(({ lic: _lic, ...d }) => d) } : f;
  return { ...l, contacts: undefined, fleet };
};

export const dynamic = 'force-dynamic';
export const maxDuration = 60; // it can be sending file exports after it answers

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
    // Send any file exports that are due.
    after(() => sendDue().catch((e) => console.error('[dock notify]', e)));
    // Once a day, move bookings older than the archive cut-off out of the live list.
    after(() => autoArchive(getStore()).catch((e) => console.error('[dock archive]', e)));
    // Bookings dated before this are in the archive: the page asks for them when someone looks at an old day or searches.
    const archive = { before: archiveBefore() };
    // Requesters never see the bookings or bays: only the lists (for the carrier box) and their own requests.
    if (acc.role === 'requester') {
      const data = await dockStore().all();
      const appts = data.appts.filter((a) => a.reqBy === s.name).map((a) => ({ id: a.id, no: a.no, date: a.date, start: a.start, duration: a.duration, carrier: a.carrier, supplier: a.supplier, task: a.task, pallets: a.pallets, ref: a.ref, status: a.status, reqBy: a.reqBy, created: a.created }));
      return NextResponse.json({ appts, docks: [], lists: withoutContacts(data.lists), at: now, me, staff: undefined }, { headers });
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
      return NextResponse.json({ ...data, lists: withoutContacts(data.lists), docks, appts, at: now, me, staff }, { headers });
    }
    // Who is signed in on the yard tablets now, for the Operator column on the bookings list.
    const on = await onTablets();
    if (since && !Number.isNaN(Date.parse(since))) {
      return NextResponse.json({ ...(await dockStore().since(since)), delta: true, at: now, me, archive, on }, { headers });
    }
    const data = await dockStore().all();
    return NextResponse.json({ ...data, at: now, me, staff, archive, on }, { headers });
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
    // Every refusal goes in the security log (a Forklift sign-in poking at other bays, view only trying to save, …).
    const refuse = async (error: string) => {
      await track({ kind: 'access-refused', staffId: s.sub, name: s.name, role, detail: `${error} (${body.op} ${body.col} ${String(body.id).slice(0, 40)})` });
      return NextResponse.json({ error }, { status: 403 });
    };
    // Forklift view can work its trucks (update bookings) but not add or remove anything else.
    if (role === 'forklift' && (body.col !== 'appts' || body.op !== 'put')) return refuse('Forklift view can only update bookings.');
    if (role === 'forklift') {
      // Only bookings on a bay they're an operator on, and they can't move a booking to another bay.
      const old = await dockStore().get('appts', body.id);
      const bay = old && typeof old.door === 'string' && old.door ? await dockStore().get('docks', old.door) : null;
      if (!old || !bay || !bayOps(bay).some((n) => n === s.name || n === signedInAs)) return refuse('Forklift view can only update their own bookings.');
      if (body.data && typeof body.data === 'object') (body.data as Doc).door = old.door;
    }
    // Their name changed while they were signed in: a save from before the page caught up (or from a tablet that
    // was offline) still has the old name on the job.
    if (s.name !== signedInAs && body.col === 'appts' && body.op === 'put' && body.data && typeof body.data === 'object') {
      body.data = renameInBooking(body.data as Doc, signedInAs, s.name) ?? body.data;
    }
    // Requesters can only send a new booking request. The server sets the number, status and bay.
    if (role === 'requester') {
      if (body.col !== 'appts' || body.op !== 'put' || !body.data || typeof body.data !== 'object') return refuse('Requesters can only send booking requests.');
      if (await dockStore().get('appts', body.id)) return refuse('Requesters can only send new booking requests.');
      const r = bookingRequest(body.id, body.data as Doc, s.name);
      if ('error' in r) return NextResponse.json({ error: r.error }, { status: 400 });
      const no = await nextBookingNo();
      const clean: Doc = { ...r.booking, no };
      await dockStore().put('appts', body.id, clean, s.name);
      return NextResponse.json({ ok: true, no });
    }
    // View only can't change anything. Bookers work on bookings (and the lists a booking adds to), not bays.
    if (role === 'view') return refuse('View only: you can look but not change anything.');
    if (role === 'booker' && body.col === 'docks') return refuse("Bookers can't change operators.");
    if (role === 'booker' && body.op === 'del') return refuse("Bookers can't delete bookings.");
    // Changing (or deleting) an archived booking moves it back into the live list first (until the next daily archive).
    if (body.col === 'appts') await dockStore().restore(body.id);
    // A Booker's new booking, or a change to its date or time, is only a request: a Supervisor approves it and picks the bay.
    if (role === 'booker' && body.col === 'appts' && body.op === 'put' && body.data && typeof body.data === 'object') {
      const d = body.data as Doc;
      const old = await dockStore().get('appts', body.id);
      const timed = !old || old.date !== d.date || old.start !== d.start || Number(old.duration) !== Number(d.duration);
      d.door = old ? (old.door ?? '') : '';
      d.dk = old ? (old.dk ?? '') : '';
      d.status = timed ? 'Requested' : old!.status;
      if (old) d.steps = old.steps;
      if (old?.staged) d.staged = old.staged;
      else delete d.staged;
    }
    // Bays and the carrier/supplier lists are changed on Operators, carriers & users, which is for Super users.
    if (role === 'supervisor' && body.col === 'docks' && body.op === 'del') return refuse('Only a Super user can remove an operator.');
    if (body.op === 'del') {
      const old = body.col === 'appts' ? await dockStore().get('appts', body.id) : null;
      // Kept for a day, so the delete can be undone.
      if (old) await keepDeleted(old, s.name);
      await dockStore().del(body.col, body.id, s.name);
      const label = body.col === 'appts' ? `booking ${old?.no ?? body.id}${old?.date ? ` (${old.date})` : ''}` : body.col === 'docks' ? `operator ${body.id}` : `${body.col} ${body.id}`;
      await track({ kind: 'delete', staffId: s.sub, name: s.name, role, detail: `Deleted ${label}` });
    } else if (body.op === 'put' && body.data && typeof body.data === 'object' && !Array.isArray(body.data)) {
      let data = { ...(body.data as Doc), id: body.id };
      // Nestle paperwork from an email may have gone on while this screen had the booking open: saving mustn't take it off.
      const old = body.col === 'appts' ? await dockStore().get('appts', body.id) : null;
      // The office reset this job while the screen still had it as it was.
      if (beforeReset(old, data)) {
        if (role === 'forklift') return NextResponse.json({ error: `The office reset job #${old!.no}. Check it and start again.` }, { status: 409 });
        data = keepReset(old!, data) as typeof data;
      }
      if (body.col === 'appts') data = keepXdLink(old, keepMovedIn(old, data) as Doc) as typeof data;
      if (body.col === 'appts' && isNestleLoad(data)) data = keepEmailed(old, data);
      // A carrier typed with another spelling is saved under its correct name. A booking whose carrier wasn't touched is left alone.
      const typed = body.col === 'appts' ? (data as Doc).carrier : '';
      if (typed && typed !== old?.carrier) {
        const name = carrierName(await dockStore().get('settings', 'docklists'), typed);
        if (name) (data as Doc).carrier = name;
      }
      // A booking that has gone to a different operator pops up on their tablet as a new job.
      if (body.col === 'appts') data = markAlloc(old, data, s.name) as typeof data;
      await dockStore().put(body.col, body.id, data, s.name);
      // Remember what the office changed, for the Undo button. The save has gone in, so a problem here mustn't look like a failed save.
      if (old && role !== 'forklift') await remember(old, data, { sub: s.sub, name: s.name }).catch((e) => console.error('[dock undo]', e));
      // A cross-dock unload that's now done gets its load. If this fails the screen sends the save again, which is safe.
      if (body.col === 'appts') await crossDockLoad(body.id, s.name);
      // Counted so a burst of changes by one person stands out.
      if (body.col === 'appts') await track({ kind: 'edit', staffId: s.sub, name: s.name, role, detail: `Changed booking ${(body.data as Doc).no ?? body.id}` });
    } else {
      return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    }
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('dock save', e);
  }
}
