import 'server-only';
import crypto from 'node:crypto';
import { dockStore, nextBookingNo, XD_UNLOAD, type Doc } from './dock';
import { refParts } from './dock-mail';

// A "Cross-dock unload" is an Unload whose goods go straight out again. Once it is Completed the server makes the load for them:
// a Load booking with no date, which waits under All future jobs on Bookings until the office gives it one.
// The load points back to its unload (xdFrom) and the unload to its load (xdLoad). (The older "Cross-dock" task, trailer to
// trailer in one booking, has nothing to do with this.)
//
// The office can also book the load itself first (a Load with xd: true, "Cross-dock load" on the form). A completed unload then
// links to the one with its PO rather than making another.

type From = { id: string; no: unknown; pallets: unknown };
type Hist = { t?: number; what?: string; by?: string };
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const hist = (a: Doc) => (Array.isArray(a.history) ? (a.history as Hist[]) : []);
// Always the same id for one unload, so a save sent twice can't make two loads.
const loadId = (unloadId: string) => 'xd' + crypto.createHash('sha256').update(unloadId).digest('hex').slice(0, 22);
const counted = (a: Doc) => {
  const c = obj(a.fk).counted;
  return c === undefined || c === null || c === '' ? undefined : c;
};

// A screen that opened either booking before they were linked doesn't know about it: saving mustn't lose the link.
export const keepXdLink = (old: Doc | null, next: Doc): Doc => ({
  ...next,
  ...(old?.xdLoad && !next.xdLoad ? { xdLoad: old.xdLoad } : {}),
  ...(old?.xdFrom && !next.xdFrom ? { xdFrom: old.xdFrom, ...(old.staged ? { staged: old.staged } : {}) } : {}),
});

// The unload is done, so the pallets are on the floor: the load shows as In staging bay (stagedAt in lib/tv.ts) until something
// later happens to it. The history line is the milestone.
const inStaging = (a: Doc, pallets: unknown) => {
  const bay = String(obj(a.fk).staging ?? '').trim();
  return `In staging bay${bay ? ` ${bay}` : ''}: ${pallets || 0} pallets`;
};
const plain = (v: unknown) => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
// The same PO, whatever is written around the number. Same rule as xdSame in public/dock/app.html.
function sameGoods(a: Doc, b: Doc) {
  const x = refParts(a.ref).nums.join(), y = refParts(b.ref).nums.join();
  return x || y ? x === y : !!plain(a.ref) && plain(a.ref) === plain(b.ref);
}
// A cross-dock load the office booked for these goods, that no unload has yet. One that has already gone only counts by a real
// number, as a name like "Return 2" is used again.
const waiting = (appts: Doc[], unload: Doc) =>
  appts
    .filter((l) => l.task === 'Load' && l.xd === true && !l.xdFrom && !['Cancelled', 'No-show'].includes(String(l.status)) && sameGoods(l, unload))
    .filter((l) => l.status !== 'Completed' || refParts(l.ref).nums.length > 0)
    .sort((p, q) => Number(p.status === 'Completed') - Number(q.status === 'Completed') || Number(p.no) - Number(q.no))[0];

// Ties a load the office booked to its unload, and fills in only what they left blank.
function linked(load: Doc, a: Doc, pallets: unknown, notes: string, weight: unknown, by: string, t: number): Doc {
  const next: Doc = { ...load, xdFrom: { id: a.id, no: a.no, pallets } satisfies From };
  let what = `Linked to cross-dock unload #${a.no}, ${pallets || 0} pallets unloaded`;
  if (load.status !== 'Completed') {
    if (!Number(load.pallets)) next.pallets = pallets;
    else if (String(load.pallets) !== String(pallets)) what += ` (this load keeps its ${load.pallets})`;
    if (!String(load.supplier ?? '').trim()) next.supplier = a.supplier ?? '';
    if (!load.weight && String(next.pallets) === String(pallets)) next.weight = weight;
    next.notes = [String(load.notes ?? '').trim(), notes].filter(Boolean).join('\n');
  }
  next.history = [...hist(load), { t, what, by }];
  if (!['Completed', 'In Progress'].includes(String(load.status))) {
    next.staged = { t, by };
    next.history = [...(next.history as Hist[]), { t, what: inStaging(a, pallets), by }];
  }
  return next;
}

// Call after saving a booking. Does nothing unless it's a completed cross-dock unload. Once a load has been made for it another
// never is, even if the office deletes that load or the unload is reset and done again; a new count goes on the load instead.
export async function crossDockLoad(id: string, by: string): Promise<void> {
  const store = dockStore();
  const a = await store.get('appts', id);
  if (!a || a.task !== XD_UNLOAD || a.status !== 'Completed') return;
  const pallets = counted(a) ?? a.pallets ?? '';
  const t = Date.now();

  if (a.xdLoad) {
    const load = await store.get('appts', String(obj(a.xdLoad).id));
    const from = obj(load?.xdFrom) as Partial<From>;
    // Only while nobody has changed the pallets on the load, or started it.
    if (!load || from.id !== id || String(from.pallets ?? '') === String(pallets) || String(load.pallets ?? '') !== String(from.pallets ?? '')) return;
    if (!['Booked', 'Confirmed'].includes(String(load.status)) || Object.values(obj(load.steps)).some(Boolean)) return;
    await store.put('appts', load.id, {
      ...load, pallets, xdFrom: { ...from, pallets },
      history: [...hist(load), { t, what: `Pallets changed from ${from.pallets || 0} to ${pallets || 0} to match cross-dock unload #${a.no}`, by }],
    });
    return;
  }

  const lid = loadId(id);
  const { appts } = await store.all();
  let load = appts.find((l) => obj(l.xdFrom).id === id) ?? null;
  const booked = load ? undefined : waiting(appts, a);
  const made = !load && !booked;
  if (!load) {
    const fk = obj(a.fk);
    const notes = [`From cross-dock unload #${a.no}.`, fk.staging ? `Staging bay: ${fk.staging}.` : '', Number(fk.damaged) ? `${fk.damaged} damaged when unloaded.` : ''].filter(Boolean).join(' ');
    // The weight was for what was booked, so it only holds if that's what came.
    const whole = String(pallets) === String(a.pallets ?? '');
    const weight = whole ? (a.weight ?? '') : '';
    load = booked ? linked(booked, a, pallets, notes, weight, by, t) : {
      id: lid, no: await nextBookingNo(), created: t, task: 'Load', xd: true,
      supplier: a.supplier ?? '', ref: a.ref ?? '', pallets, ptype: a.ptype ?? '', weight, notes,
      // The truck, driver and where it's going are the outgoing load's own.
      carrier: '', dest: '', dispatch: '', jobref: '', chep: '', rego: '', ttype: '', trailer: '', driver: '', phone: '',
      date: '', start: '', duration: 60, door: '', dk: '', status: 'Booked', steps: {}, docs: [], pod: null,
      xdFrom: { id, no: a.no, pallets } satisfies From,
      history: [{ t, what: `Booking created from cross-dock unload #${a.no}, no date yet`, by }, { t, what: inStaging(a, pallets), by }],
      staged: { t, by },
    };
    await store.put('appts', load.id, load);
  }
  // Read again: the tablet may have saved the unload in the meantime.
  const cur = (await store.get('appts', id)) ?? a;
  await store.put('appts', id, { ...cur, xdLoad: { id: load.id, no: load.no }, history: [...hist(cur), { t, what: made ? `Cross-dock load #${load.no} created, no date yet` : `Linked to cross-dock load #${load.no}`, by }] });
}
