import 'server-only';
import crypto from 'node:crypto';
import { dockStore, nextBookingNo, type Doc } from './dock';

// A "Cross-dock unload" is an Unload whose goods go straight out again. Once it is Completed the server makes the load for them:
// a Load booking with no date, which waits under All future jobs on Bookings until the office gives it one.
// The load points back to its unload (xdFrom) and the unload to its load (xdLoad). (The older "Cross-dock" task, trailer to
// trailer in one booking, has nothing to do with this.)
export const XD_UNLOAD = 'Cross-dock unload';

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

// A screen that opened the unload before its load was made doesn't know about it: saving mustn't lose the link.
export const keepXdLoad = (old: Doc | null, next: Doc): Doc => (old?.xdLoad && !next.xdLoad ? { ...next, xdLoad: old.xdLoad } : next);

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
  let load = await store.get('appts', lid);
  if (!load) {
    const fk = obj(a.fk);
    const notes = [`From cross-dock unload #${a.no}.`, fk.staging ? `Staging bay: ${fk.staging}.` : '', Number(fk.damaged) ? `${fk.damaged} damaged when unloaded.` : ''].filter(Boolean).join(' ');
    // The weight was for what was booked, so it only holds if that's what came.
    const whole = String(pallets) === String(a.pallets ?? '');
    load = {
      id: lid, no: await nextBookingNo(), created: t, task: 'Load',
      supplier: a.supplier ?? '', ref: a.ref ?? '', pallets, ptype: a.ptype ?? '', weight: whole ? (a.weight ?? '') : '', notes,
      // The truck, driver and where it's going are the outgoing load's own.
      carrier: '', dest: '', dispatch: '', jobref: '', chep: '', rego: '', ttype: '', trailer: '', driver: '', phone: '',
      date: '', start: '', duration: 60, door: '', dk: '', status: 'Booked', steps: {}, docs: [], pod: null,
      xdFrom: { id, no: a.no, pallets } satisfies From,
      history: [{ t, what: `Booking created from cross-dock unload #${a.no}, no date yet`, by }],
    };
    await store.put('appts', lid, load);
  }
  // Read again: the tablet may have saved the unload in the meantime.
  const cur = (await store.get('appts', id)) ?? a;
  await store.put('appts', id, { ...cur, xdLoad: { id: lid, no: load.no }, history: [...hist(cur), { t, what: `Cross-dock load #${load.no} created, no date yet`, by }] });
}
