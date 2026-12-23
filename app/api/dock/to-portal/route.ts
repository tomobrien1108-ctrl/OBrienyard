import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { getSession } from '@/lib/session';
import { dockStore, isDocId, type Doc } from '@/lib/dock';
import { getStore } from '@/lib/store';
import { dockRoleOf, portalOK } from '@/lib/roles';
import { addHist, jobFieldsFromDock, nextJobNo, stamp, truckStore } from '@/lib/trucks';

export const dynamic = 'force-dynamic';

const bad = (error = 'Bad request', status = 400) => NextResponse.json({ error }, { status });
const SITE = "O'Brien Logistics Barnawartha";
// Jobs the office can still change from the dock app: nobody has started driving them yet.
const NOT_STARTED = ['booked', 'alloc', 'acc'];

// Send a dock booking to the Driver portal as a truck job (or update the job it was sent as before).
// Body: { id, booking? }. booking is the form as it is on screen, so unsaved changes go too.
export async function POST(req: Request) {
  const s = await getSession();
  if (!s) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
  const b = (await req.json().catch(() => null)) as { id?: unknown; booking?: unknown } | null;
  if (!b || !isDocId(b.id)) return bad();
  const sent = b.booking && typeof b.booking === 'object' && !Array.isArray(b.booking) ? (b.booking as Doc) : null;
  if (sent && sent.id !== b.id) return bad();
  try {
    // Same roles as changing a booking: not View only, and not Forklift view (it only works its own trucks).
    const p = await getStore().getStaff(s.sub);
    if (p) s.name = p.name;
    const role = p ? dockRoleOf(p) : null;
    if (!role) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 });
    if (role === 'view' || role === 'forklift' || !portalOK(p!)) return bad("Your sign in can't send bookings to the driver portal.", 403);
    const ds = dockStore();
    const ts = truckStore();
    const a: Doc | null = sent ? { ...sent, id: b.id } : await ds.get('appts', b.id);
    if (!a) return bad('That booking no longer exists.', 404);
    if (a.task === 'Task') return bad("This booking is a task, not a truck, so it can't go to the driver portal.");
    if (a.status === 'Cancelled' || a.status === 'No-show') return bad('This booking is ' + String(a.status).toLowerCase() + ', so it can\'t go to the driver portal.');
    if (!a.date) return bad('Give the booking a date first.');

    const [bay, lists] = await Promise.all([typeof a.door === 'string' && isDocId(a.door) ? ds.get('docks', a.door) : null, ds.get('settings', 'docklists')]);
    const site = (typeof lists?.site === 'string' && lists.site) || SITE;
    const fields = jobFieldsFromDock(a, typeof bay?.name === 'string' ? bay.name : '', site);

    const prev = a.portal && typeof a.portal === 'object' ? (a.portal as { id?: unknown }) : null;
    let job = prev && typeof prev.id === 'string' && isDocId(prev.id) ? await ts.get('tjob', prev.id) : null;
    if (job && job.st === 'canc') job = null; // cancelled in the portal: send it as a new job
    let what: string;
    if (job) {
      if (!NOT_STARTED.includes(String(job.st))) return bad(`Job ${job.job} is already under way. Change it in the driver portal.`, 409);
      job = { ...job, ...fields };
      addHist(job, `Updated from dock booking #${a.no}`, s.name);
      what = `Driver portal job ${job.job} updated`;
    } else {
      const no = await nextJobNo();
      job = { id: String(no), job: no, st: 'booked', drv: '', docs: [], hist: [], steps: [], pod: null, created: stamp(), co: '', ...fields, dock: { id: a.id, no: a.no } };
      addHist(job, `Booking created from dock booking #${a.no}`, s.name);
      what = `Sent to driver portal as job ${no}`;
    }
    await ts.put('tjob', job.id, job);

    const history = [...(Array.isArray(a.history) ? a.history : []), { t: Date.now(), what, by: s.name }];
    const booking: Doc = { ...a, portal: { id: job.id, job: job.job, t: Date.now(), by: s.name }, history };
    await ds.put('appts', booking.id, booking);
    return NextResponse.json({ ok: true, job: { id: job.id, job: job.job, st: job.st }, booking });
  } catch (e) {
    return serverError('dock to portal', e);
  }
}
