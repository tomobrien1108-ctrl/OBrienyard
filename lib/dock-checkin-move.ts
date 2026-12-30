import 'server-only';
import { dockStore, type Doc } from './dock';
import { keepDeleted, rememberMove } from './dock-undo';
import { isNestleLoad } from './nestle';
import { WORK } from './dock-reset';

// A driver at the check-in tablet said they had no booking, but the office has one. This moves their check-in onto it: who they
// are, their truck, when they arrived, and the declaration they signed. The booking keeps its own PO, carrier, customer, operator
// and time, and any work the forklift has done: it can already be loading, or finished. The request is then deleted (kept for a day), and pages the driver still has open follow to the booking (movedTo).

type Hist = { t?: number; what?: string; by?: string };
const list = <T>(v: unknown) => (Array.isArray(v) ? (v as T[]) : []);
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const has = (v: unknown) => (Array.isArray(v) ? v.length > 0 : v && typeof v === 'object' ? Object.values(v).some(Boolean) : !!v);
const text = (v: unknown) => String(v ?? '').trim();
const blank = (v: unknown) => !text(v) || Number(v) === 0;
const worked = (a: Doc) => WORK.some((k) => k !== 'steps' && k !== 'delayed' && has(a[k])) || ['called', 'loading', 'loaded', 'signed'].some((k) => obj(a.steps)[k]);

// The driver and truck that are here win. For the rest the booking's own stays.
const DRIVER: [string, string][] = [['driver', 'Driver'], ['lic', 'Licence'], ['phone', 'Driver mobile'], ['rego', 'Truck rego'], ['ttype', 'Truck type'], ['trailer', 'Trailer'], ['trailer2', 'Second trailer']];
const OTHER: [string, string][] = [['carrier', 'Carrier'], ['supplier', 'Customer'], ['ref', 'PO'], ['dest', 'Destination'], ['pallets', 'Pallets']];

// redo: the driver filled in the standard declaration but this is a Nestle load, and there is still time to sign Nestle's own.
export type Move = { adds: string[]; differs: string[]; redo: boolean };

export function movedCheckin(req: Doc, to: Doc, by: string, redo: boolean): { next: Doc } & Move {
  const next: Doc = { ...to };
  const adds: string[] = [];
  const differs: string[] = [];
  // Once the forklift has the truck, the regos on the booking are the ones they checked it against.
  const begun = worked(to) || to.status === 'Completed';
  for (const [k, label] of DRIVER) {
    if (blank(req[k])) continue;
    if (begun && !['driver', 'lic', 'phone'].includes(k) && !blank(to[k])) {
      if (text(req[k]).toUpperCase() !== text(to[k]).toUpperCase()) differs.push(`${label}: ${text(req[k])}`);
      continue;
    }
    if (text(req[k]) !== text(to[k])) next[k] = req[k];
    adds.push(`${label}: ${text(req[k])}${!blank(to[k]) && text(to[k]) !== text(req[k]) ? ` (was ${text(to[k])})` : ''}`);
  }
  for (const [k, label] of OTHER) {
    if (blank(req[k]) || text(req[k]).toLowerCase() === text(to[k]).toLowerCase()) continue;
    if (blank(to[k])) {
      next[k] = req[k];
      if (k === 'carrier' && req.carrierBy) next.carrierBy = req.carrierBy;
      adds.push(`${label}: ${text(req[k])}`);
    } else differs.push(`${label}: ${text(req[k])}`);
  }
  const came = Number(obj(req.steps).arrived) || Number(req.created) || Date.now();
  const arrived = Math.min(came, Number(obj(to.steps).arrived) || came);
  next.steps = { ...obj(to.steps), arrived };
  next.delayed = false;
  if (!begun && !['Requested', 'At Door', 'In Progress'].includes(String(to.status))) next.status = 'Arrived';
  next.movedIn = Date.now();
  adds.push(`Arrived ${new Date(arrived).toLocaleTimeString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`);
  const decl = obj(req.decl);
  const canRedo = has(req.decl) && isNestleLoad(to) && obj(decl.a).form !== 'nestle' && to.status !== 'Completed';
  if (canRedo && redo) {
    // Kept on the booking, out of the way, until they sign the right one.
    next.declWas = req.decl;
  } else if (has(req.decl)) {
    next.decl = req.decl;
    adds.push(`${obj(decl.d).sig ? 'Signed declaration' : 'Declaration'}${isNestleLoad(to) && obj(decl.a).form !== 'nestle' ? " (the standard one, not Nestle's)" : ''}`);
  }
  // The driver's own lines stay as they are (other screens look for them). The office's say which booking they were on.
  const theirs = list<Hist>(req.history).map((h) => (/^Driver /.test(String(h.what ?? '')) ? h : { ...h, what: `#${req.no}: ${h.what}` }));
  const what = [`Driver's check-in moved here from request #${req.no}: ${adds.join(', ')}`, canRedo && redo ? "the driver still has to sign Nestle's declaration" : '', differs.length ? `the driver had put ${differs.join(', ')}` : ''].filter(Boolean).join('; ');
  next.history = [...[...list<Hist>(to.history), ...theirs].sort((a, b) => Number(a.t) - Number(b.t)), { t: Date.now(), what, by }];
  return { next, adds, differs, redo: canRedo };
}

export async function moveCheckin(fromId: string, toId: string, who: { sub: string; name: string }, check: boolean, redo = false): Promise<{ error: string } | (Move & { booking?: Doc; no?: unknown })> {
  const store = dockStore();
  const [req, to] = await Promise.all([store.get('appts', fromId), store.get('appts', toId)]);
  if (!req || !to || fromId === toId) return { error: 'One of these bookings is no longer there.' };
  if (!req.walkin) return { error: `Booking ${req.no} wasn't made by a driver at the check-in tablet.` };
  if (['Cancelled', 'No-show', 'Completed'].includes(String(req.status)) || worked(req)) return { error: `Booking ${req.no} has already been started or closed.` };
  if (req.task !== to.task) return { error: `Booking ${to.no} is ${to.task === 'Unload' ? 'an unload' : `a ${String(to.task).toLowerCase()}`}, but the driver is here for ${req.task === 'Unload' ? 'an unload' : `a ${String(req.task).toLowerCase()}`}.` };
  if (['Cancelled', 'No-show'].includes(String(to.status))) return { error: `Booking ${to.no} is ${String(to.status).toLowerCase()}.` };
  if (to.walkin || has(to.decl) || has(to.lic) || obj(to.steps).signed || obj(to.pod).name) return { error: `A driver has already checked in on booking ${to.no}.` };
  const { next, adds, differs, redo: canRedo } = movedCheckin(req, to, who.name, redo);
  if (check) return { adds, differs, redo: canRedo };
  // In this order, so if anything fails the check-in is never lost: at worst it's on both.
  await keepDeleted(req, who.name, toId);
  await store.put('appts', toId, next);
  await store.del('appts', fromId, who.name);
  await rememberMove(to, next, who, req).catch((e) => console.error('[dock undo]', e));
  return { booking: next, adds, differs, redo: canRedo, no: req.no };
}

// A save from a screen (or a forklift tablet that was offline) that hadn't seen the driver arrive on the booking yet: put them back.
export function keepMovedIn(cur: Doc | null, sent: Doc): Doc {
  if (!cur?.movedIn || cur.movedIn === sent.movedIn) return sent;
  const next: Doc = { ...sent, movedIn: cur.movedIn, steps: { ...obj(sent.steps), arrived: obj(cur.steps).arrived } };
  for (const k of ['driver', 'lic', 'phone', 'decl', 'declWas']) if (cur[k] !== undefined) next[k] = cur[k];
  for (const k of ['rego', 'ttype', 'trailer', 'trailer2', 'carrier']) if (blank(sent[k]) && !blank(cur[k])) next[k] = cur[k];
  const had = new Set(list<Hist>(sent.history).map((h) => `${h.t}|${h.what}`));
  next.history = [...list<Hist>(sent.history), ...list<Hist>(cur.history).filter((h) => !had.has(`${h.t}|${h.what}`))].sort((a, b) => Number(a.t) - Number(b.t));
  return next;
}

// Where a driver's request went, for the check-in tablet that still has it open. null if it wasn't moved.
export async function movedTo(id: string): Promise<Doc | null> {
  if (!id.startsWith('wk-')) return null;
  const store = dockStore();
  const to = (await store.get('deleted', id))?.movedTo;
  return typeof to === 'string' ? store.get('appts', to) : null;
}
