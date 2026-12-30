import 'server-only';
import { dockStore, type Doc } from './dock';
import { rememberReset } from './dock-undo';

// Reset for a job started on the wrong booking. Everything done on the job is cleared (arrival, call-in, start, checks, photos,
// signatures) and the booking's own details stay, so it can be started again. The Undo button can put it all back.

// What working a job puts on a booking. The driver's own declaration and the paperwork aren't here: a reset leaves them alone.
export const WORK = ['steps', 'fk', 'tcd', 'ild', 'vciWas', 'forklift', 'fkHand', 'photoSkip', 'shipPhotos', 'loadPhotos', 'tcdPhotos', 'nesck', 'fin', 'delayed', 'issue', 'issuePhotos'];

type Hist = { t?: number; what?: string; by?: string };
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const hist = (a: Doc) => (Array.isArray(a.history) ? (a.history as Hist[]) : []);
// The driver checked in on their own phone or the check-in tablet, so the truck really is here. Same test as rsDriver in app.html.
const driverIn = (a: Doc) => !!a.decl || !!a.walkin || hist(a).some((h) => /^Driver .*checked in at gate/.test(String(h.what ?? '')));
const time = (v: unknown) => new Date(Number(v)).toLocaleTimeString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

export async function resetJob(id: string, who: { sub: string; name: string }): Promise<{ error: string } | { booking: Doc; what: string }> {
  const store = dockStore();
  await store.restore(id);
  const cur = await store.get('appts', id);
  if (!cur) return { error: 'That booking no longer exists.' };
  const steps = obj(cur.steps), fk = obj(cur.fk);
  if (steps.signed || obj(cur.pod).name) return { error: "The driver has signed the paperwork and left, so this job can't be reset." };
  const arrived = driverIn(cur) ? steps.arrived : undefined;
  if (!WORK.some((k) => k !== 'steps' && k !== 'delayed' && cur[k]) && !Object.keys(steps).some((k) => steps[k] && !(k === 'arrived' && arrived))) return { error: "This job hasn't been started, so there is nothing to reset." };

  const next: Doc = { ...cur, id };
  for (const k of WORK) delete next[k];
  next.steps = arrived ? { arrived } : {};
  // Regos, driver, container and the like that the tablet typed over go back, unless the office has changed them since.
  for (const [k, v] of Object.entries(obj(fk.was))) {
    const { was, now } = obj(v);
    if (['trailer', 'rego', 'driver', 'container', 'seal', 'chep'].includes(k) && String(cur[k] ?? '') === String(now ?? '')) next[k] = was;
  }
  next.status = cur.status === 'Requested' ? 'Requested' : arrived ? 'Arrived' : 'Confirmed';
  // Tablets and office screens still holding the job as it was can't save it back over this (see /api/dock).
  next.resetAt = Date.now();
  const began = [fk.start || steps.loading ? `started ${fk.start || time(steps.loading)}` : steps.called ? `called in ${time(steps.called)}` : steps.arrived ? `marked as here ${time(steps.arrived)}` : '', fk.by || cur.forklift ? `by ${fk.by || cur.forklift}` : ''].filter(Boolean).join(' ');
  const what = `Job reset to not started${began ? ` (was ${began})` : ''}`;
  next.history = [...hist(cur), { t: Date.now(), what, by: who.name }];
  // Kept first: if this fails, nothing has been cleared.
  await rememberReset(cur, next, who);
  await store.put('appts', id, next);
  return { booking: next, what };
}

// A save from a screen that still had the job from before a reset: the office's edits go in, the cleared work stays cleared.
export function keepReset(cur: Doc, sent: Doc): Doc {
  const next: Doc = { ...sent, resetAt: cur.resetAt, status: cur.status };
  for (const k of WORK) if (cur[k] === undefined) delete next[k]; else next[k] = cur[k];
  const had = hist(cur).map((h) => `${h.t}|${h.what}`);
  next.history = [...hist(cur), ...hist(sent).filter((h) => !had.includes(`${h.t}|${h.what}`))];
  return next;
}
export const beforeReset = (cur: Doc | null, sent: Doc) => !!cur?.resetAt && cur.resetAt !== sent.resetAt;
