import 'server-only';
import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { cookies } from 'next/headers';
import { newCode } from './pair-code';
import { sessionKey, type OnTablet } from './session';
import { getStore } from './store';
import { bayOps, jobDone, opNumbers, type Doc, type DockData } from './dock';

// The bookings TV (/tv): shows today's bookings on a wall screen, with nobody signed in.
// A new TV shows a short code. A Super user types it in under Settings > TV screens, and the TV gets its own cookie.
// That cookie only works on /api/tv, which only reads: a TV can't open the dock app or change anything.
// Removing a TV from the list cuts it off within about 30 seconds.

const COOKIE = 'tv_screen';
const PAIR = 'tv_pair';
const DAYS = 395; // browsers cap cookies at 400 days; renewed while the TV is in use
const RENEW_MS = 30 * 86400e3;
const PAIR_MINS = 15;
const KEY = 'tv-screens';
const SEEN = 'tv-seen'; // kept apart from the list, so a TV checking in can never put back one that was just removed
const SEEN_EVERY_MS = 2 * 60e3;

export type Screen = { id: string; name: string; code: string; by: string; at: string };
type Seen = Record<string, string>;

export async function screens(): Promise<Screen[]> {
  const v = await getStore().getSetting<Screen[]>(KEY);
  return Array.isArray(v) ? v : [];
}
export const screensSeen = async (): Promise<Seen> => (await getStore().getSetting<Seen>(SEEN)) ?? {};

const fresh = (s: Screen) => Date.now() - Date.parse(s.at) < PAIR_MINS * 60e3;

export async function addScreen(code: string, name: string, by: string) {
  const seen = await screensSeen();
  // Leave out any whose code ran out before a TV used it (a mistyped code).
  const list = (await screens()).filter((s) => seen[s.id] || (fresh(s) && s.code !== code));
  await getStore().setSetting(KEY, [...list, { id: crypto.randomUUID(), name, code, by, at: new Date().toISOString() }]);
}

export async function removeScreen(id: string) {
  const list = await screens();
  await getStore().setSetting(KEY, list.filter((s) => s.id !== id));
  return list.find((s) => s.id === id) ?? null;
}

// ---- The TV's side ----

async function setCookie(name: string, claims: Record<string, unknown>, seconds: number, path: string) {
  const token = await new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) + seconds).sign(sessionKey());
  (await cookies()).set(name, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path, maxAge: seconds });
}
async function readCookie(name: string) {
  const token = (await cookies()).get(name)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionKey());
    return payload.typ === name ? payload : null;
  } catch {
    return null;
  }
}

async function markSeen(id: string, seen: Seen, known: Screen[]) {
  if (seen[id] && Date.now() - Date.parse(seen[id]) < SEEN_EVERY_MS) return;
  const next = Object.fromEntries(Object.entries(seen).filter(([k]) => known.some((s) => s.id === k)));
  await getStore().setSetting(SEEN, { ...next, [id]: new Date().toISOString() });
}

// Is this a connected TV? If not, the code to show on it.
export async function thisScreen(): Promise<{ name: string } | { code: string }> {
  const [list, seen] = await Promise.all([screens(), screensSeen()]);
  const mine = await readCookie(COOKIE);
  const known = mine && list.find((s) => s.id === mine.id);
  if (known) {
    if (Date.now() - Number(mine.iat) * 1000 > RENEW_MS) await setCookie(COOKIE, { typ: COOKIE, id: known.id }, DAYS * 86400, '/api/tv');
    await markSeen(known.id, seen, list);
    return { name: known.name };
  }
  const pair = await readCookie(PAIR);
  if (pair) {
    const code = String(pair.code);
    // Each code connects one TV, once.
    const ok = list.find((s) => s.code === code && fresh(s) && !seen[s.id]);
    if (!ok) return { code };
    await setCookie(COOKIE, { typ: COOKIE, id: ok.id }, DAYS * 86400, '/api/tv');
    (await cookies()).delete({ name: PAIR, path: '/api/tv' });
    await markSeen(ok.id, seen, list);
    return { name: ok.name };
  }
  const code = newCode();
  await setCookie(PAIR, { typ: PAIR, code }, PAIR_MINS * 60, '/api/tv');
  return { code };
}

// ---- What the TV shows ----

const TZ = 'Australia/Melbourne';
export const yardNow = (d = new Date()) => ({
  date: d.toLocaleDateString('en-CA', { timeZone: TZ }),
  mins: toMins(d.toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' })),
});
function toMins(t: unknown) {
  const [h, m] = String(t || '0:0').split(':').map(Number);
  return h * 60 + (m || 0);
}

// One status per booking, worked out the same way as nowSt() in public/dock/app.html. Change both together.
const ALLOCATED = /^(Allocated to|Moved to|Confirmed for|Request approved for) .+ at \d\d:\d\d$|^Request adjusted to .*\d\d:\d\d for (?!.*\(no )/;
// Same as stagedAt() in public/dock/app.html, which explains it.
function stagedAt(j: Doc): number {
  if (j.task !== 'Load' || !(j.xd ?? j.xdFrom)) return 0;
  const s = j.staged as { t?: unknown; off?: boolean } | undefined;
  if (s) return s.off ? 0 : Number(s.t) || 0;
  if (!j.xdFrom) return 0;
  const h = ((Array.isArray(j.history) ? j.history : []) as { t?: unknown; what?: string }[]).find((x) => /^(Booking created from|Linked to) cross-dock unload #/.test(x.what || ''));
  return Number(h?.t) || Number(j.created) || 0;
}
// What a status is called on screen and in files.
export const statusName = (s: string) => ({ 'At Door': 'With operator', 'On Dock': 'On dock', 'In Staging': 'In staging bay' })[s] ?? s;
export function statusNow(j: Doc, docks: Doc[], now: { date: string; mins: number }): string {
  const st = String(j.status);
  if ((st === 'Booked' || st === 'Confirmed') && j.date === now.date && j.start && now.mins > toMins(j.start) + 15) return 'Late';
  if (!['Booked', 'Confirmed', 'Arrived'].includes(st)) return st;
  const born = Number(j.created) || 0;
  let al = 0, pk = 0, ps = 0, rel = 0;
  const history = (Array.isArray(j.history) ? [...j.history] : []) as { t: number; what?: string }[];
  for (const h of history.sort((a, b) => a.t - b.t)) {
    const w = String(h.what || '');
    if (/^Taken off |^Moved to no operator/.test(w)) al = 0;
    else if (!al && ALLOCATED.test(w)) al = h.t;
    if (/^Picked:/.test(w)) pk = h.t;
    if (/^Pick started/.test(w)) ps = h.t;
    if (!rel && /^(Booking created from|Matched to) warehouse email/.test(w)) rel = h.t;
  }
  const time = (v: unknown) => Number((v as { t?: unknown } | undefined)?.t) || 0;
  const c: [string, number][] = [];
  if (rel) c.push(['Pick Released', rel]);
  if (j.start && docks.some((d) => d.id === j.door)) c.push(['Allocated', al || born]);
  if (st !== 'Arrived' && stagedAt(j)) c.push(['In Staging', stagedAt(j)]);
  if (st === 'Arrived') c.push(['Arrived', Number((j.steps as Record<string, unknown> | undefined)?.arrived) || born]);
  if (j.picked) c.push(['Picked', Math.max(time(j.picked), pk) || born]);
  else if (j.pickStarted) c.push(['Pick Started', Math.max(time(j.pickStarted), ps) || born]);
  return c.length ? c.reduce((a, b) => (b[1] >= a[1] ? b : a))[0] : st;
}

// The forklift operator the office picked on the booking, while it's still under that operator number and they're still ticked there. Same test as whoOf() in app.html.
const pickedFor = (j: Doc, bay: Doc | undefined) => {
  const w = j.who as { name: string; door: string; t: number } | null | undefined;
  return w && w.door === j.door && bayOps(bay).includes(w.name) ? w : null;
};

// Who is on a booking now, worked out the same way as fkNames() in public/dock/app.html (the rule is explained there). Change both together.
export function forkliftNames(j: Doc, bay: Doc | undefined, on: OnTablet[], appts: Doc[]): string[] {
  const started = (j.fk as { by?: unknown } | undefined)?.by;
  const ops = bayOps(bay);
  const only = ops.length === 1 ? ops : [];
  const over = jobDone(j);
  const latest = String(j.forklift || '');
  const by = !over && (ops.includes(latest) || on.some((x) => x.name === latest)) ? latest : String(started || latest);
  const hand = j.fkHand as { from?: unknown; t?: unknown } | undefined;
  const owner = !hand && by && by !== 'Forklift' && (started || ops.includes(by)) ? by : '';
  const w = pickedFor(j, bay);
  const wt = w && !(hand && hand.from === w.name && Number(hand.t) > w.t) ? w.t : 0;
  if (over) return owner ? [owner] : w ? [w.name] : only;
  const here = on.filter((x) => ops.includes(x.name) && x.name !== hand?.from).sort((a, b) => Math.max(b.at, b.jobAt ?? 0) - Math.max(a.at, a.jobAt ?? 0));
  const open = here.filter((x) => x.job === j.id).sort((a, b) => b.jobAt! - a.jobAt!);
  if (!owner) return wt ? [w!.name] : open.length ? [open[0].name] : here.length ? [here[0].name] : only;
  const own = on.filter((x) => x.name === owner);
  const last = Math.max(
    0,
    ...((Array.isArray(j.history) ? j.history : []) as { t?: unknown; by?: unknown }[]).filter((h) => h.by === owner).map((h) => Number(h.t) || 0),
    ...own.map((x) => (x.job === j.id ? x.jobAt! : x.at)),
  );
  const busy = (n: string) => on.some((x) => x.name === n && x.job && x.job !== j.id) || appts.some((a) => a.id !== j.id && a.date === j.date && a.forklift === n && !a.fkHand && !jobDone(a));
  if (wt > last && !(open.length && open[0].jobAt! > wt)) return [w!.name];
  if (open.length && open[0].jobAt! > last) return [open[0].name];
  const next = here.find((x) => x.name !== owner && x.at > last && !busy(x.name));
  if (next) return [next.name];
  return [!own.length && ops.includes(owner) && here.length ? here[0].name : owner];
}

// Every trailer on a booking: both on a B-double, or the from and to trailers on a cross-dock. Saving a booking in the
// office clears a B-double's rear trailer, so it falls back to the driver's declaration if that is for the same lead trailer.
// A pair of fleet numbers goes on one line (102/103), and a pair typed in the Trailer box is already both trailers, so the rear rego the driver gave isn't added to it.
export function trailers(j: Doc): string[] {
  const plate = (v: unknown) => String(v ?? '').trim().toUpperCase();
  const given = ((j.decl as { a?: Doc } | undefined)?.a ?? {}) as Record<string, unknown>;
  const lead = plate(j.trailer);
  if (j.task !== 'Cross-dock' && /\d\s*[/&+,]\s*\d/.test(lead)) return [lead.replace(/\s*([/&+,])\s*/g, '$1')];
  const rear = plate(j.trailer2) || (j.task !== 'Cross-dock' && lead && plate(given.trailer) === lead ? plate(given.trailer2) : '');
  if (j.task !== 'Cross-dock' && /^\d{1,4}$/.test(lead) && /^\d{1,4}$/.test(rear)) return [`${lead}/${rear}`];
  return [lead, rear && j.task === 'Cross-dock' ? `to ${rear}` : rear].filter(Boolean);
}

// Visitors and drivers can see the TV, so this is all it is ever sent. The only names are the forklift operators', and the only regos are the trailers': no driver names, phones, licences, truck regos or notes.
export function tvBoard({ appts, docks }: DockData, on: OnTablet[] = [], d = new Date()) {
  const now = yardNow(d);
  const nos = opNumbers(docks);
  const text = (v: unknown) => String(v ?? '').trim();
  const day = appts
    .filter((j) => j.date === now.date && j.status !== 'Cancelled')
    .sort((a, b) => (text(a.start) || '99').localeCompare(text(b.start) || '99') || Number(a.no) - Number(b.no))
    .map((j) => ({ j, status: statusNow(j, docks, now) }));
  // Completed jobs go below everything still to do, so they never push an open one down the screen.
  const open = day.filter((x) => x.status !== 'Completed' && x.status !== 'No-show');
  const completed = day.filter((x) => x.status === 'Completed');
  return {
    date: now.date,
    total: day.length,
    onSite: day.filter(({ j }) => j.task !== 'Task' && ['Arrived', 'On Dock', 'At Door', 'In Progress'].includes(String(j.status))).length,
    done: completed.length,
    late: day.filter((x) => x.status === 'Late').length,
    noShows: day.length - open.length - completed.length,
    rows: [...open, ...completed].map(({ j, status }) => {
      const bay = docks.find((x) => x.id === j.door);
      const isTask = j.task === 'Task';
      return {
        time: text(j.start),
        customer: isTask ? text(j.title) || 'Task' : text(j.supplier),
        line: j.task === 'Container unload' ? text(j.line) : '', // the shipping line, under the container number
        po: (j.task === 'Container unload' && text(j.container)) || text(j.ref), // a container job goes by its container number
        status: statusName(status),
        operator: forkliftNames(j, bay, on, appts).join(', ') || (bay ? (nos.has(bay.id) ? `Operator ${nos.get(bay.id)}` : text(bay.name)) : ''),
        dock: text(j.dk).replace(/^[A-Z]\d+$/i, 'Bay $&'),
        trailers: isTask ? [] : trailers(j),
        carrier: text(j.carrier),
        task: text(j.task),
        pallets: isTask ? '' : String(Number(j.pallets) || 0),
      };
    }),
  };
}
