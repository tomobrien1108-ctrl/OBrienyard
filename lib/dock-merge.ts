import 'server-only';
import { dockStore, opNumbers, type Doc } from './dock';
import { markAlloc } from './dock-alert';
import { refParts, wmsRefs } from './dock-mail';
import { WORK } from './dock-reset';
import { keepDeleted } from './dock-undo';

// Two bookings made for one job, joined into one. The one kept stays as it is and only gets what it's missing: blank details,
// the picked pallets, documents, notes, history and .wms order numbers. Where they differ, its own stays and the other's goes in
// the history. The other booking is then deleted, and kept for a day like any delete, so Undo can bring it back.
// A booking someone has started, signed or checked in on is never the one cleared.

const FIELDS: [string, string][] = [
  ['ref', 'PO'], ['date', 'Loading date'], ['start', 'Time'], ['door', 'Operator'], ['dk', 'Bay / dock'], ['carrier', 'Carrier'], ['supplier', 'Customer'], ['dest', 'Destination'], ['dispatch', 'Dispatch date'],
  ['jobref', 'Transport job reference'], ['pallets', 'Pallets'], ['weight', 'Weight'], ['chep', 'CHEP docket'], ['rego', 'Truck rego'], ['ttype', 'Truck type'], ['trailer', 'Trailer'], ['seal', 'Seal number'], ['driver', 'Driver'], ['phone', 'Driver mobile'],
];
type Hist = { t?: number; what?: string; by?: string };
type Pdf = { name?: string; url?: string };
const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []);
const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? Object.values(v).some(Boolean) : !!v);
const worked = (a: Doc) => [...WORK, 'decl', 'pod', 'walkin'].some((k) => has(a[k])) || ['Arrived', 'On Dock', 'At Door', 'In Progress', 'Completed'].includes(String(a.status));

export type Merge = { adds: string[]; differs: string[] };

export function joined(keep: Doc, drop: Doc, by: string, ops: Map<string, number>): { next: Doc } & Merge {
  const next: Doc = { ...keep };
  const adds: string[] = [];
  const differs: string[] = [];
  const show = (k: string, v: unknown) => (k === 'date' || k === 'dispatch' ? String(v).split('-').reverse().join('/') : k === 'door' ? (ops.has(String(v)) ? `Operator ${ops.get(String(v))}` : 'an operator no longer in use') : k === 'weight' ? `${v} kg` : String(v));
  const blank = (v: unknown) => !String(v ?? '').trim() || v === 0 || v === '0';
  // An operator and time only make sense on the day they were for, and a finished job has its own.
  const slot = keep.date === drop.date && !worked(keep);
  for (const [k, label] of FIELDS) {
    const theirs = drop[k];
    if (blank(theirs) || String(theirs) === String(keep[k] ?? '')) continue;
    if (blank(keep[k]) && (slot || !['start', 'door', 'dk'].includes(k))) {
      next[k] = theirs;
      adds.push(`${label}: ${show(k, theirs)}`);
    } else differs.push(`${label}: ${show(k, theirs)}`);
  }
  if (drop.picked && !keep.picked) {
    next.picked = drop.picked;
    const n = (drop.picked as { pallets?: number }).pallets;
    adds.push(`Picked${n ? `, ${n} pallets` : ''}`);
  }
  if (drop.pickStarted && !keep.pickStarted) next.pickStarted = drop.pickStarted;
  const docs = list<Pdf>(drop.docs).filter((d) => !list<Pdf>(keep.docs).some((x) => x.url === d.url));
  if (docs.length) {
    next.docs = [...list<Pdf>(keep.docs), ...docs];
    adds.push(`Documents: ${docs.map((d) => d.name || 'document').join(', ')}`);
  }
  const notes = String(drop.notes ?? '').trim();
  if (notes && !String(keep.notes ?? '').includes(notes)) {
    next.notes = [String(keep.notes ?? '').trim(), notes].filter(Boolean).join('\n');
    adds.push('Notes');
  }
  // A load made from a cross-dock unload stays linked to it.
  if (drop.xdFrom && !keep.xdFrom) next.xdFrom = drop.xdFrom;
  if (drop.xd && !keep.xd) next.xd = true;
  if (drop.staged && !keep.staged) next.staged = drop.staged;
  // Later warehouse emails for either order number find this booking.
  const refs = [...new Set([...wmsRefs(keep), ...wmsRefs(drop)])];
  if (refs.length) next.wmsref = refs[0];
  // The other's own PO too, if it's written differently: it goes when that booking does. Not a name like "Return 2" with no date
  // on it, which is used again.
  const same = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const p = refParts(drop.ref);
  const also = (p.day || p.nums.length) && ![keep.ref, ...refs].some((r) => same(r) === same(drop.ref)) ? [String(drop.ref).trim()] : [];
  if (refs.length > 1 || also.length) next.wmsalso = [...refs.slice(1), ...also];
  // The warehouse's own lines stay as they are, as the status on the Bookings list is read from them. The rest say where they came from.
  const theirs = list<Hist>(drop.history).map((h) => (h.by === 'Warehouse email' ? h : { ...h, what: `#${drop.no}: ${h.what}` }));
  const what = [`Joined with duplicate booking #${drop.no}`, adds.length ? `added ${adds.join(', ')}` : '', differs.length ? `#${drop.no} had ${differs.join(', ')}` : ''].filter(Boolean).join('; ');
  next.history = [...[...list<Hist>(keep.history), ...theirs].sort((a, b) => Number(a.t) - Number(b.t)), { t: Date.now(), what, by }];
  return { next, adds, differs };
}

export async function mergeBookings(keepId: string, dropId: string, by: string, check: boolean): Promise<{ error: string } | (Merge & { booking?: Doc; no?: unknown })> {
  const store = dockStore();
  const [keep, drop] = await Promise.all([store.get('appts', keepId), store.get('appts', dropId)]);
  if (!keep || !drop || keepId === dropId) return { error: 'One of these bookings is no longer there.' };
  if (keep.task !== 'Load' || drop.task !== 'Load') return { error: 'Only Load bookings can be joined.' };
  if (['Cancelled', 'No-show'].includes(String(keep.status))) return { error: `Booking ${keep.no} is ${String(keep.status).toLowerCase()}.` };
  if (worked(drop)) return { error: worked(keep) ? `Both bookings have been started, so they can't be joined. Open them and check which is right.` : `Booking ${drop.no} has been started, so keep that one instead.` };
  if (drop.rec) return { error: `Booking ${drop.no} is part of a recurring booking, which would make it again. Open it and delete it there.` };
  const { docks } = await store.window('9999-12-31', '9999-12-31');
  const { next, adds, differs } = joined(keep, drop, by, opNumbers(docks));
  if (check) return { adds, differs };
  const booking = markAlloc(keep, next, by);
  // In this order, so if anything fails nothing is lost: at worst both bookings are still there.
  await keepDeleted(drop, by, undefined, { id: keepId, refs: wmsRefs(booking).filter((r) => !wmsRefs(keep).includes(r)) });
  await store.put('appts', keepId, booking);
  await store.del('appts', dropId, by);
  return { booking, adds, differs, no: drop.no };
}
