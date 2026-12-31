import 'server-only';
import crypto from 'node:crypto';
import { markAlloc } from './dock-alert';
import { dockStore, nextBookingNo, opNumbers, type Doc } from './dock';

// Undo for dock bookings. Each time the office saves a booking, what the save changed is kept (field by field) beside
// the booking, in dock_docs under col 'undo'. Undoing puts back only those fields, and only while they are still as that
// save left them, so nothing done since by someone else, a driver or a forklift tablet is ever wiped.
// A deleted booking is kept whole under col 'deleted' for a day, so a delete can be undone too.

// The office's own fields. Signed sheets, photos, documents and pallet counts aren't here, so undo can't touch them.
// An empty label means it goes back along with the others but isn't worth listing.
const FIELDS: Record<string, string> = {
  status: 'Status', door: 'Operator', dk: 'Bay / dock', date: 'Date', start: 'Time', duration: 'Time needed', task: 'Task', title: 'What needs doing',
  carrier: 'Carrier', supplier: 'Supplier / customer', dest: 'Destination', dispatch: 'Dispatch date', ref: 'PO / reference', jobref: 'Transport job reference',
  pallets: 'Pallets', ptype: 'Pallet type', weight: 'Weight', chep: 'CHEP docket', rego: 'Truck rego', trailer: 'Trailer', trailer2: 'To trailer', container: 'Container number', seal: 'Seal number', line: 'Shipping line', ttype: 'Truck type',
  driver: 'Driver', phone: 'Driver mobile', notes: 'Notes', issue: 'Problem reported', steps: 'Gate and job times',
  forklift: '', 'fk.chep': '', 'fk.seal': '', 'fk.end': '', fin: '', delayed: '', req: '', recEdited: '', carrierBy: '', xd: '',
};
// Saved alongside an office change without making it anything else.
const BESIDE = new Set(['id', 'history', 'docs', 'alloc', 'ack']);
const KEEP_STEPS = 20;
export const DELETED_HOURS = 24;

type Val = { was?: unknown; now?: unknown };
type Step = { k: string; t: number; sub: string; by: string; set: Record<string, Val>; job: string; signed: boolean; papers: string; reset?: boolean; moved?: { id: string; no: unknown } };
type Hist = { t?: number; what?: string; by?: string };
export type UndoView = { k: string; t: number; by: string; changes: { label: string; now: string; was: string }[]; slot: { door: string; date: string; start: string; duration: number } | null; approved: boolean };

const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const read = (a: Doc, f: string) => (f.startsWith('fk.') ? obj(a.fk)[f.slice(3)] : a[f]);
// Blank, missing and "no" all count as the same, the database may reorder keys, and forms turn numbers into text.
function norm(v: unknown): string {
  if (v === undefined || v === null || v === '' || v === false) return '';
  if (Array.isArray(v)) return v.length ? `[${v.map(norm).join(',')}]` : '';
  if (typeof v !== 'object') return String(v);
  const parts = Object.entries(v as object).map(([k, x]) => [k, norm(x)]).filter(([, x]) => x !== '').sort(([a], [b]) => (a < b ? -1 : 1));
  return parts.length ? JSON.stringify(parts) : '';
}
const same = (a: unknown, b: unknown) => norm(a) === norm(b);
const fkRest = (a: Doc) => { const { chep: _c, seal: _s, end: _e, ...rest } = obj(a.fk); return rest; };
// Changing a load's seal numbers drops the saved PDF of a signed sheet, so it's made again with the new ones. The sheet itself is the same.
const sheetOf = (a: Doc, k: string) => { if ((k !== 'tcd' && k !== 'ild') || !a[k]) return a[k]; const { pdf: _p, ...rest } = obj(a[k]); return rest; };
// How far the truck has got, and whether a sheet or the paperwork is signed.
const jobAt = (a: Doc) => norm({ steps: a.steps, start: obj(a.fk).start });
const signedOff = (a: Doc) => !!(obj(a.fk).sheetAt || obj(a.steps).signed || obj(a.pod).name);
// Which signed sheets there are: they name the truck and driver.
const papersOf = (a: Doc) => ['tcd', 'ild', 'decl'].filter((k) => a[k]).join();

// What a save changed, or null if there is nothing of the office's to undo.
export function stepOf(old: Doc, next: Doc, who: { sub: string; name: string }): Step | null {
  // A save that also worked the job (a sheet signed, pallets counted, a photo) is a record of what happened, not an edit.
  if (!same(fkRest(old), fkRest(next))) return null;
  for (const k of new Set([...Object.keys(old), ...Object.keys(next)])) {
    if (k !== 'fk' && !(k in FIELDS) && !BESIDE.has(k) && !same(sheetOf(old, k), sheetOf(next, k))) return null;
  }
  // The recurring pattern updating its own bookings: undoing that would only be redone by the pattern.
  const last = (Array.isArray(next.history) ? (next.history as Hist[]) : []).at(-1);
  if (last?.by === 'Recurring' && (old.history as unknown[] | undefined)?.length !== (next.history as unknown[]).length) return null;
  const set: Record<string, Val> = {};
  for (const f of Object.keys(FIELDS)) if (!same(read(old, f), read(next, f))) set[f] = { was: read(old, f), now: read(next, f) };
  if (!Object.keys(set).some((f) => FIELDS[f])) return null;
  return { k: crypto.randomUUID(), t: Date.now(), sub: who.sub, by: who.name, set, job: jobAt(next), signed: signedOff(next), papers: papersOf(next) };
}

const stepsOf = (d: Doc | null) => (Array.isArray(d?.steps) ? (d.steps as Step[]) : []);
export async function remember(old: Doc, next: Doc, who: { sub: string; name: string }) {
  const step = stepOf(old, next, who);
  if (!step) return;
  const store = dockStore();
  await store.put('undo', next.id, { id: next.id, steps: [...stepsOf(await store.get('undo', next.id)), step].slice(-KEEP_STEPS) });
}

// A job reset (lib/dock-reset.ts) is kept whole, checks and signatures included, so undoing it puts everything back.
export async function rememberReset(old: Doc, next: Doc, who: { sub: string; name: string }) {
  const set: Record<string, Val> = {};
  for (const f of new Set([...Object.keys(old), ...Object.keys(next)])) if (!['id', 'history', 'docs', 'resetAt', 'alloc', 'ack'].includes(f) && !same(old[f], next[f])) set[f] = { was: old[f], now: next[f] };
  const step: Step = { k: crypto.randomUUID(), t: Date.now(), sub: who.sub, by: who.name, set, job: jobAt(next), signed: signedOff(next), papers: papersOf(next), reset: true };
  const store = dockStore();
  await store.put('undo', next.id, { id: next.id, steps: [...stepsOf(await store.get('undo', next.id)), step].slice(-KEEP_STEPS) });
}

// A driver's check-in moved here from the request they made at the tablet (lib/dock-checkin-move.ts). Undoing it brings the request back.
export async function rememberMove(old: Doc, next: Doc, who: { sub: string; name: string }, from: Doc) {
  const set: Record<string, Val> = {};
  for (const f of new Set([...Object.keys(old), ...Object.keys(next)])) if (!BESIDE.has(f) && !same(old[f], next[f])) set[f] = { was: old[f], now: next[f] };
  const step: Step = { k: crypto.randomUUID(), t: Date.now(), sub: who.sub, by: who.name, set, job: jobAt(next), signed: signedOff(next), papers: papersOf(next), moved: { id: from.id, no: from.no } };
  const store = dockStore();
  await store.put('undo', next.id, { id: next.id, steps: [...stepsOf(await store.get('undo', next.id)), step].slice(-KEEP_STEPS) });
}

const dmy = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v).split('-').reverse().join('/') : String(v));
function show(f: string, v: unknown, ops: Map<string, number>): string {
  if (norm(v) === '') return f === 'door' || f === 'dk' ? 'Not set' : 'blank';
  if (f === 'door') return ops.has(String(v)) ? `Operator ${ops.get(String(v))}` : 'an operator no longer in use';
  if (f === 'dk' && /^[A-Z]\d+$/i.test(String(v))) return `Bay ${v}`;
  if (f === 'date' || f === 'dispatch') return dmy(v);
  if (f === 'duration') return `${v} mins`;
  if (f === 'weight') return `${v} kg`;
  if (f === 'status' && v === 'At Door') return 'With operator';
  if (f === 'status' && v === 'On Dock') return 'On dock';
  const s = String(v).replace(/\s+/g, ' ');
  return s.length > 80 ? s.slice(0, 77) + '...' : s;
}
const TIMES: Record<string, string> = { arrived: 'arrived', called: 'called', loading: 'started', loaded: 'finished', signed: 'signed' };
const showTimes = (v: unknown) =>
  Object.keys(TIMES).filter((k) => obj(v)[k]).map((k) => `${TIMES[k]} ${new Date(Number(obj(v)[k])).toLocaleTimeString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`).join(', ') || 'none';

async function view(step: Step, cur: Doc): Promise<UndoView> {
  const ops = opNumbers((await dockStore().window('9999-12-31', '9999-12-31')).docks);
  const changes = Object.entries(step.set)
    .filter(([f]) => FIELDS[f])
    .map(([f, v]) => (f === 'steps' ? { label: FIELDS[f], now: showTimes(v.now), was: showTimes(v.was) } : { label: FIELDS[f], now: show(f, v.now, ops), was: show(f, v.was, ops) }));
  if (step.reset && Object.keys(step.set).some((f) => !FIELDS[f])) changes.push({ label: 'Tablet checks, photos and signatures', now: 'cleared', was: 'as they were' });
  if (step.moved) changes.push({ label: "Driver's check-in", now: 'on this booking', was: `on request #${step.moved.no}` });
  const back = put(cur, step);
  const moves = ['door', 'date', 'start', 'duration', 'status'].some((f) => f in step.set);
  return {
    k: step.k, t: step.t, by: step.by, changes,
    slot: moves && back.door && back.start && !['Cancelled', 'No-show'].includes(String(back.status)) ? { door: String(back.door), date: String(back.date), start: String(back.start), duration: Number(back.duration) || 60 } : null,
    approved: step.set.status?.was === 'Requested',
  };
}

function put(cur: Doc, step: Step): Doc {
  const next: Doc = { ...cur };
  for (const [f, v] of Object.entries(step.set)) {
    const inFk = f.startsWith('fk.');
    if (inFk && !next.fk) continue;
    const on: Record<string, unknown> = inFk ? { ...obj(next.fk) } : next;
    const k = inFk ? f.slice(3) : f;
    if (v.was === undefined) delete on[k];
    else on[k] = v.was;
    if (inFk) next.fk = on;
  }
  // The saved copies print the seal numbers, so they're made again with the old ones.
  if ('seal' in step.set || 'fk.seal' in step.set) for (const k of ['tcd', 'ild']) if (obj(next[k]).pdf) next[k] = { ...obj(next[k]), pdf: null };
  return next;
}

// Why this change can't be taken back any more, or '' if it can.
function blocked(step: Step, cur: Doc): string {
  const moved = Object.entries(step.set).filter(([f, v]) => !same(read(cur, f), v.now)).map(([f]) => FIELDS[f]?.toLowerCase() || (step.reset ? 'the job' : step.moved ? "the driver's check-in" : 'the booking'));
  if (moved.length) return `${[...new Set(moved)].join(', ')} changed again after that`;
  if (signedOff(cur) && !step.signed) return 'the job has been signed off since';
  if (['status', 'door', 'dk', 'date', 'start', 'task', 'steps'].some((f) => f in step.set) && jobAt(cur) !== step.job) return 'the truck has moved on since';
  if (['rego', 'trailer', 'trailer2', 'container', 'seal', 'driver', 'carrier'].some((f) => f in step.set) && papersOf(cur) !== step.papers) return 'a sheet has been signed with these truck and driver details since';
  return '';
}

type Who = { sub: string; name: string; role: string };
// A Booker can take back only their own changes. Supervisors and Super users can take back anyone's.
const mayUndo = (step: Step, who: Who) => who.role === 'super' || who.role === 'supervisor' || (who.role === 'booker' && step.sub === who.sub);

export async function lastChange(id: string, who: Who): Promise<{ undo: UndoView | null; why?: string }> {
  const store = dockStore();
  const [cur, doc] = await Promise.all([store.get('appts', id), store.get('undo', id)]);
  const step = stepsOf(doc).at(-1);
  if (!cur || !step || !mayUndo(step, who)) return { undo: null };
  const why = blocked(step, cur);
  return why ? { undo: null, why: `${step.by}'s last change can't be undone: ${why}.` } : { undo: await view(step, cur) };
}

export async function undoLast(id: string, k: string, who: Who): Promise<{ error: string } | { booking: Doc; what: string }> {
  const store = dockStore();
  await store.restore(id);
  const [cur, doc] = await Promise.all([store.get('appts', id), store.get('undo', id)]);
  if (!cur) return { error: 'That booking no longer exists.' };
  const steps = stepsOf(doc);
  const step = steps.at(-1);
  if (!step || step.k !== k || !mayUndo(step, who)) return { error: 'This booking has changed since you opened it. Close this and check it, then try again.' };
  const why = blocked(step, cur);
  if (why) return { error: `Can't undo: ${why}.` };
  const v = await view(step, cur);
  // The request goes back first, so the check-in is never lost.
  if (step.moved) {
    const r = await undoDelete(step.moved.id, who);
    if ('error' in r) return { error: `Can't undo: request #${step.moved.no} can no longer be brought back.` };
  }
  const what = step.moved ? `Undid ${step.by}'s move: the driver's check-in is back on request #${step.moved.no}` : step.reset ? `Undid ${step.by}'s reset: the job is back as it was` : `Undid ${step.by}'s change: ${v.changes.map((c) => `${c.label} back to ${c.was} (was ${c.now})`).join(', ')}`;
  const booking: Doc = markAlloc(cur, { ...put(cur, step), id, ...(step.reset ? { resetAt: Date.now() } : {}), history: [...(Array.isArray(cur.history) ? cur.history : []), { t: Date.now(), what, by: who.name }] }, who.name);
  await store.put('appts', id, booking);
  await store.put('undo', id, { id, steps: steps.slice(0, -1) });
  return { booking, what };
}

// movedTo: the booking a driver's check-in went to, so pages still open on the old one can follow.
export async function keepDeleted(old: Doc, by: string, movedTo?: string) {
  await dockStore().put('deleted', old.id, { id: old.id, t: Date.now(), by, booking: old, ...(movedTo ? { movedTo } : {}) });
}

export async function undoDelete(id: string, who: Who): Promise<{ error: string } | { booking: Doc; what: string }> {
  const store = dockStore();
  const [kept, live] = await Promise.all([store.get('deleted', id), store.get('appts', id)]);
  if (live) return { error: 'That booking is already back.' };
  if (!kept || Date.now() - Number(kept.t) > DELETED_HOURS * 3600e3) return { error: 'That booking can no longer be brought back.' };
  const old = kept.booking as Doc;
  // A booking made since may have been given the same number.
  const taken = (await store.all()).appts.some((a) => String(a.no) === String(old.no));
  const no = taken ? await nextBookingNo() : old.no;
  const what = `Undid ${String(kept.by)}'s delete: booking put back${taken ? ` as #${no}, because #${old.no} has been used since` : ''}`;
  const booking: Doc = {
    ...old, id, no,
    // Deleting a day of a recurring booking skips that day, so the pattern must leave this one alone or it would remove it again.
    ...(old.rec ? { recEdited: true } : {}),
    history: [...(Array.isArray(old.history) ? old.history : []), { t: Date.now(), what, by: who.name }],
  };
  await store.put('appts', id, booking);
  await store.del('deleted', id);
  return { booking, what };
}
