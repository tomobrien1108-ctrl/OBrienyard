import type { Doc } from './dock';

// O'Brien's own drivers at the check-in tablet: they press a button, pick their name, pick their load and press Arrived.
// No licence number, induction or declaration (Tom, Dec 2026).
type Rec = Record<string, unknown>;
type Lists = Rec | null | undefined;
const text = (v: unknown) => String(v ?? '').replace(/\s+/g, ' ').trim();
const key = (v: unknown) => text(v).toLowerCase();
const recs = (v: unknown) => (Array.isArray(v) ? (v as Rec[]).filter((x) => x && typeof x === 'object') : []);

// "O'Brien Transport", "OBrien Logistics", "O’Briens" and "OBT" are all us.
export const isOwnCarrier = (v: unknown) => {
  const s = key(v).replace(/[^a-z0-9]/g, '');
  return s.startsWith('obrien') || s === 'obt';
};

// Settings > Drivers and the inducted drivers, where the carrier is O'Brien. Each name once; Settings first.
export function ownDrivers(lists: Lists): { name: string; phone: string; lic: string }[] {
  const out = new Map<string, { name: string; phone: string; lic: string }>();
  const fleet = (lists?.fleet ?? {}) as Rec;
  for (const d of [...recs(fleet.drivers), ...recs(lists?.drivers)]) {
    const name = text(d.name);
    if (!name || !isOwnCarrier(d.carrier)) continue;
    const had = out.get(key(name));
    const phone = text(d.phone), lic = text(d.lic).toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!had) out.set(key(name), { name, phone, lic });
    else out.set(key(name), { ...had, phone: had.phone || phone, lic: had.lic || lic });
  }
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// Today's bookings with O'Brien as the carrier, or with one of our drivers on them, that haven't arrived yet.
export function ownLoads(appts: Doc[], names: string[], date: string): Doc[] {
  const ours = new Set(names.map(key));
  return appts
    .filter((a) => {
      const s = (a.steps ?? {}) as Rec;
      return a.task !== 'Task' && a.date === date && !['Cancelled', 'No-show', 'Completed', 'On Dock'].includes(String(a.status)) && !s.arrived && !s.loading && !s.loaded && !s.signed && (isOwnCarrier(a.carrier) || ours.has(key(a.driver)));
    })
    .sort((a, b) => String(a.start || '99').localeCompare(String(b.start || '99')) || Number(a.no) - Number(b.no));
}

export function ownLoadOut(a: Doc) {
  const out: Rec = {};
  for (const k of ['id', 'no', 'task', 'supplier', 'dest', 'ref', 'pallets', 'start', 'door', 'dk', 'driver', 'rego', 'trailer']) if (a[k] !== undefined) out[k] = a[k];
  return out;
}

export function ownArrive(a: Doc, me: { name: string; phone: string; lic: string }, t: number): Doc {
  const steps = { ...((a.steps as Rec) ?? {}), arrived: t };
  const was = text(a.driver);
  const swap = !!was && key(was) !== key(me.name);
  // The mobile and licence belong to whoever is on the booking, so a different driver's don't stay on it.
  return {
    ...a,
    steps,
    delayed: false,
    status: a.status === 'Requested' ? a.status : (steps as Rec).called ? 'At Door' : 'Arrived',
    driver: me.name,
    phone: (swap ? '' : text(a.phone)) || me.phone,
    lic: (swap ? '' : text(a.lic)) || me.lic,
    history: [...(Array.isArray(a.history) ? a.history : []), { t, what: `Driver ${me.name} checked in at gate with the O'Brien's driver button${swap ? ` (booked driver was ${was})` : ''}`, by: me.name }],
  };
}
