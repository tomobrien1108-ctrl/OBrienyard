import 'server-only';
import { bayOps, dockStore, type Doc } from './dock';

// The new-job alert on the forklift tablets. The server marks a booking each time it goes to an operator (alloc), and the
// tablet of everyone on that operator pops it up until they acknowledge it (ack). Both are only ever written here on the
// server, so an office screen or a tablet saving an older copy of the booking can't wipe them.

type Alloc = { t: number; by: string };
type Ack = { by: string; t: number };
type Hist = { t?: number; what?: string; by?: string };
const allocOf = (a: Doc | null) => a?.alloc as Alloc | undefined;
const acksOf = (a: Doc | null) => (Array.isArray(a?.ack) ? (a.ack as Ack[]) : []);
const histOf = (a: Doc | null) => (Array.isArray(a?.history) ? (a.history as Hist[]) : []);
const whoOf = (a: Doc | null) => a?.who as { name: string; door: string } | null | undefined; // the person the office picked on the booking
const ACKED = 'Job acknowledged';

// The booking as it should be saved: marked as a new job if it has gone to a different operator or been given to someone else by name, otherwise with its mark as it was.
export function markAlloc(old: Doc | null, sent: Doc, by: string): Doc {
  const { alloc: _alloc, ack: _ack, ...next } = sent as Doc & { alloc?: unknown; ack?: unknown };
  const out: Doc = next as Doc;
  // Someone picked for one operator number doesn't follow the booking to another.
  if (!whoOf(out) || whoOf(out)!.door !== out.door) delete out.who;
  const given = whoOf(out)?.name;
  if (out.door && (out.door !== old?.door || (given && given !== whoOf(old)?.name))) out.alloc = { t: Date.now(), by } satisfies Alloc;
  else if (out.door && old) {
    if (old.alloc) out.alloc = old.alloc;
    if (old.ack) out.ack = old.ack;
  }
  // An acknowledgement this screen hadn't seen yet stays in the history.
  const had = histOf(out);
  const lost = histOf(old).filter((h) => h.what === ACKED && !had.some((x) => x.what === ACKED && x.t === h.t && x.by === h.by));
  if (lost.length) out.history = [...had, ...lost].sort((a, b) => Number(a.t) - Number(b.t));
  return out;
}

// Someone tapped Acknowledge. t is the allocation they saw: if the job has moved since, there is nothing to acknowledge.
export async function acknowledge(id: string, t: number, names: string[]) {
  const store = dockStore();
  const cur = await store.get('appts', id);
  if (!cur || typeof cur.door !== 'string' || !cur.door || allocOf(cur)?.t !== t) return;
  const bay = await store.get('docks', cur.door);
  if (!bayOps(bay).some((n) => names.includes(n)) || acksOf(cur).some((a) => names.includes(a.by))) return;
  const ack: Ack = { by: names[0], t: Date.now() };
  await store.put('appts', id, { ...cur, ack: [...acksOf(cur), ack], history: [...histOf(cur), { t: ack.t, what: ACKED, by: ack.by }] });
}
