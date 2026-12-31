import 'server-only';
import crypto from 'node:crypto';
import { dockStore, MAX_FILE, type Doc } from './dock';
import { gmailPdfs, isGmail, type WantPdf, type Watch } from './gmail';
import { graphPdfs } from './graph';
import { isNestleLoad, readNestle, shipmentNos, type NestleRead } from './nestle';
import type { Store } from './store';

// Nestle emails its load paperwork (PDFs) to the dock bookings mailbox. Each time that mailbox is checked, this looks at the
// emails with a PDF on them, whoever sent them, and puts Nestle's paperwork on the booking with the same shipment number.
// Anything it can't be sure of goes on a waiting list for the office to place (the Bookings page, /api/dock/nestle).
// It never makes a booking, and other PDFs are left alone.

export type PdfMail = { key: string; subject: string; from: string; t: string; pdfs: { name: string; bytes: Uint8Array }[] };
// name: '' of url means the PDF was too big to keep.
export type Waiting = { k: string; name: string; url: string; subject: string; from: string; t: string; why: string; nos: string[]; nes?: NestleRead; sure?: boolean; suggest?: string };
type State = { seenUpTo?: string; done?: string[]; waiting?: Waiting[]; gone?: string[]; failed?: Record<string, number>; v?: number };
export type NestleOut = { k: string; t: string; subject: string; result: string; booking?: number };

const KEY = 'dock_nestle_mail';
const WHO = 'Nestle email';
const FIRST_DAYS = 7; // the first time, look this far back for paperwork that has already arrived
const RULES = 2; // goes up when emails that were passed over should be looked at again
const AGAIN_DAYS = 3; // how far back for that
const TRIES = 5; // for an email that went wrong
const KEEP_DAYS = 21; // waiting paperwork nobody placed drops off after this
const BUDGET_MS = 25e3; // the rest waits for the next check, so booking emails are never held up

const FORMS = ['header', 'chep', 'note'];
const kindsOf = (n?: NestleRead) => [...new Set((n?.pages ?? []).map((p) => p.kind).filter((k) => FORMS.includes(k)))];
type NesDoc = { name: string; url: string; t: number; mail?: string; nes?: NestleRead & { add?: true } };
const docsOf = (a: Doc) => (Array.isArray(a.docs) ? (a.docs as NesDoc[]) : []);
// The paperwork in use: the last PDF that replaced what was there, and any added to it since (nesDocs in public/dock/app.html).
export function nestleDocs(a: Doc) {
  const all = docsOf(a).filter((d) => d.nes);
  let i = all.length - 1;
  while (i > 0 && all[i].nes!.add) i--;
  return all.slice(Math.max(0, i));
}

// A save from a screen that hadn't seen the emailed paperwork yet: put it, and its history line, back.
export function keepEmailed(cur: Doc | null, next: Doc): Doc {
  const lost = cur ? docsOf(cur).filter((d) => d.mail && !docsOf(next).some((x) => x.mail === d.mail)) : [];
  if (!lost.length) return next;
  type H = { t?: number; what?: string };
  const hist = (a: Doc) => (Array.isArray(a.history) ? (a.history as H[]) : []);
  const lines = hist(cur!).filter((h) => /^Nestle paperwork attached from email/.test(String(h.what ?? '')) && !hist(next).some((x) => x.t === h.t && x.what === h.what));
  const byTime = <T extends { t?: number }>(l: T[]) => [...l].sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
  return { ...next, docs: byTime([...docsOf(next), ...lost]), history: byTime([...hist(next), ...lines]) };
}

async function change(store: Store, fn: (s: State) => State) {
  // Read just before writing, as another screen's check or the office may have changed it.
  await store.setSetting(KEY, fn((await store.getSetting<State>(KEY)) ?? {}));
}

const numbersOn = (a: Doc) => shipmentNos([`${a.ref ?? ''} ${a.wmsref ?? ''}`]);
const live = (a: Doc) => !['Cancelled', 'No-show'].includes(String(a.status));

// Which booking a shipment number belongs to, or why it isn't clear.
function bookingFor(appts: Doc[], no: string, alsoOn: string[]): { a?: Doc; why?: string; suggest?: string } {
  const hits = appts.filter((a) => live(a) && a.task === 'Load' && numbersOn(a).includes(no));
  if (!hits.length) return { why: `No booking has ${no} as its PO yet. It goes on by itself once one does.` };
  if (hits.length > 1) return { why: `Bookings ${hits.map((a) => a.no).join(' and ')} both have ${no}.` };
  const [a] = hits;
  if (!isNestleLoad(a)) return { why: `Booking ${a.no} has ${no}, but its customer isn't Nestle.` };
  // Both loads' paperwork in one PDF: one of them would get the other's pages.
  const other = appts.find((b) => b.id !== a.id && live(b) && isNestleLoad(b) && numbersOn(b).some((n) => alsoOn.includes(n)));
  if (other) return { why: `It has the numbers of booking ${a.no} and booking ${other.no} on it.`, suggest: a.id };
  return { a };
}

const same = (x: Uint8Array, y: Uint8Array) => x.length === y.length && Buffer.compare(x, y) === 0;
const idOf = (url: string) => url.split('/').pop() ?? '';

// Puts one PDF on a booking. Unless told to by the office, it won't add pages the booking already has.
async function attach(id: string, w: Waiting, bytes: Uint8Array | null, by: string, mode: 'auto' | 'add' | 'replace'): Promise<{ no: number; result: string } | { why: string; suggest?: string }> {
  const db = dockStore();
  let a = await db.get('appts', id);
  if (!a) return { why: 'That booking is no longer there.' };
  const no = Number(a.no);
  if (docsOf(a).some((d) => d.mail === w.k)) return { no, result: `paperwork already on booking ${no}` };
  const had = nestleDocs(a);
  if (mode === 'auto' && had.length) {
    for (const d of had) {
      const f = bytes && (await db.getFile(idOf(d.url)));
      if (f && same(f.bytes, bytes)) return { no, result: `the same PDF is already on booking ${no}` };
    }
    const kinds = kindsOf(w.nes), old = had.flatMap((d) => kindsOf(d.nes));
    if (!kinds.length || kinds.some((k) => old.includes(k))) return { why: `Booking ${no} already has paperwork, and this PDF is different.`, suggest: id };
  }
  const url = w.url || '/api/dock/files/' + (await db.saveFile(bytes!, 'application/pdf'));
  a = (await db.get('appts', id)) ?? a; // saving the file takes a moment: don't undo a change made meanwhile
  const nes = { pages: w.nes?.pages ?? [], ship: w.nes?.ship ?? '', ...(mode !== 'replace' && nestleDocs(a).length ? { add: true as const } : {}) };
  const what = `Nestle paperwork attached from email "${w.subject.slice(0, 80)}"${w.from ? ' from ' + w.from : ''}: ${w.name}${nes.ship ? ` (shipment ${nes.ship})` : ''}`;
  await db.put('appts', id, { ...a, docs: [...docsOf(a), { name: w.name, url, t: Date.now(), mail: w.k, nes }], history: [...((a.history as unknown[]) ?? []), { t: Date.now(), what, by }] });
  return { no, result: `Nestle paperwork put on booking ${no}` };
}

// One email's PDFs. Returns what happened to each that is Nestle's paperwork, [] if none are.
async function takeMail(store: Store, m: PdfMail): Promise<NestleOut[]> {
  const out: NestleOut[] = [];
  const say = (result: string, booking?: number) => out.push({ k: m.key, t: m.t, subject: m.subject.slice(0, 120), result, booking });
  const nestle = /nestl[eé]/i.test(`${m.from} ${m.subject}`);
  const fromSubject = shipmentNos([m.subject]);
  const gone = new Set(((await store.getSetting<State>(KEY)) ?? {}).gone ?? []);
  for (const [i, f] of m.pdfs.entries()) {
    const k = crypto.createHash('sha256').update(`${m.key}|${i}|${f.name}`).digest('base64url').slice(0, 22);
    if (gone.has(k)) continue; // the office already dealt with it
    const name = (f.name || 'Nestle paperwork.pdf').slice(0, 120);
    const big = f.bytes.length > MAX_FILE;
    const nes = big ? null : await readNestle(f.bytes).catch(() => null);
    const inName = shipmentNos([name]);
    const inPdf = nes?.nos ?? [];
    // A plain picture of the page, with no words the app can read: it could be anything, so the office looks at it.
    const picture = !!nes?.pages.length && nes.pages.every((p) => p.blank);
    const isForm = !!nes && kindsOf(nes).length > 0;
    // Nestle's own forms, or something else that points to a Nestle shipment. Any other PDF isn't ours to touch.
    if (!isForm && !picture && !nes?.ship && !inName.length && !(nestle || fromSubject.length)) continue;
    // The number printed on it, else the one in the file name, else the only one in the subject.
    const typed = inName.length ? inName : fromSubject;
    const no = nes?.ship || (typed.length === 1 ? typed[0] : '');
    const w: Waiting = { k, name, url: '', subject: m.subject.slice(0, 200), from: m.from, t: m.t, why: '', nos: [...new Set([...(no ? [no] : []), ...typed, ...inPdf])].slice(0, 6), ...(nes ? { nes: { pages: nes.pages, ship: nes.ship } } : {}) };
    const { appts } = await dockStore().all();
    if (big) w.why = `It's too big for the app (${(f.bytes.length / 1048576).toFixed(1)} MB, the most is 8). Open it from the mailbox.`;
    else if (!nes) w.why = 'The PDF could not be opened. It may be damaged or password protected.';
    else if (picture) w.why = "It's a scan with no text the app can read, so it can't tell which load it's for. If you attach it, it won't be filled in.";
    else if (!isForm) w.why = "It doesn't look like Nestle's usual forms.";
    else if (!no) w.why = w.nos.length > 1 ? `It has more than one shipment number: ${w.nos.join(', ')}.` : w.nos.length ? `The shipment number wasn't clear. It might be ${w.nos[0]}.` : "The app couldn't read a shipment number on it.";
    else if (nes.ship && inName.length && !inName.includes(nes.ship)) w.why = `The PDF says ${nes.ship}, but its file name says ${inName.join(', ')}.`;
    else if (!nes.ship && inPdf.length && !inPdf.includes(no)) w.why = `The email says ${no}, but the PDF looks like ${inPdf.join(', ')}.`;
    else {
      w.sure = true;
      const b = bookingFor(appts, no, inPdf);
      const r = b.a ? await attach(b.a.id, w, f.bytes, WHO, 'auto') : { why: b.why!, suggest: b.suggest };
      if ('no' in r) {
        say(r.result, r.no);
        continue;
      }
      w.why = r.why;
      w.suggest = r.suggest;
    }
    if (!w.suggest) {
      const hits = appts.filter((a) => live(a) && isNestleLoad(a) && numbersOn(a).some((n) => w.nos.includes(n)));
      if (hits.length === 1) w.suggest = hits[0].id;
    }
    if (((await store.getSetting<State>(KEY))?.waiting ?? []).some((x) => x.k === k)) continue; // read before, or by another screen
    if (!big) w.url = '/api/dock/files/' + (await dockStore().saveFile(f.bytes, 'application/pdf'));
    await change(store, (s) => ({ ...s, waiting: [...(s.waiting ?? []).filter((x) => x.k !== k), w].slice(-60) }));
    say(`Nestle paperwork waiting on the Bookings page: ${w.why}`);
  }
  return out;
}

// Paperwork that came before its booking: try again now there may be one.
async function retry(store: Store): Promise<NestleOut[]> {
  const st = (await store.getSetting<State>(KEY)) ?? {};
  const old = new Date(Date.now() - KEEP_DAYS * 864e5).toISOString();
  if ((st.waiting ?? []).some((w) => w.t < old)) await change(store, (s) => ({ ...s, waiting: (s.waiting ?? []).filter((w) => w.t >= old) }));
  const again = (st.waiting ?? []).filter((w) => w.t >= old && w.sure && w.url && !w.suggest);
  if (!again.length) return [];
  const { appts } = await dockStore().all();
  const out: NestleOut[] = [];
  for (const w of again) {
    const b = bookingFor(appts, w.nos[0], w.nos);
    if (!b.a) {
      if (b.why !== w.why) await change(store, (s) => ({ ...s, waiting: (s.waiting ?? []).map((x) => (x.k === w.k ? { ...x, why: b.why!, suggest: b.suggest } : x)) }));
      continue;
    }
    const f = await dockStore().getFile(idOf(w.url));
    if (!f) continue;
    const r = await attach(b.a.id, w, f.bytes, WHO, 'auto');
    if ('no' in r) {
      await finish(store, w.k);
      out.push({ k: w.k, t: w.t, subject: w.subject.slice(0, 120), result: r.result, booking: r.no });
    } else await change(store, (s) => ({ ...s, waiting: (s.waiting ?? []).map((x) => (x.k === w.k ? { ...x, why: r.why, suggest: r.suggest } : x)) }));
  }
  return out;
}

const finish = (store: Store, k: string) => change(store, (s) => ({ ...s, waiting: (s.waiting ?? []).filter((x) => x.k !== k), gone: [...(s.gone ?? []).filter((x) => x !== k), k].slice(-200) }));

// Called on every mailbox check (lib/dock-mail.ts). `read` is only swapped in tests.
export type PdfReader = (mailbox: string, since: string, want: WantPdf, each: (m: PdfMail) => Promise<boolean>, w?: Watch) => Promise<{ upTo: string }>;
export async function checkNestle(store: Store, mailbox: string, read: PdfReader = isGmail(mailbox) ? gmailPdfs : graphPdfs, until = Infinity, w: Watch = {}): Promise<NestleOut[]> {
  let st = (await store.getSetting<State>(KEY)) ?? {};
  if (st.seenUpTo && st.v !== RULES) await rereadNestle(store, new Date(Date.now() - AGAIN_DAYS * 864e5).toISOString());
  if (st.v !== RULES) await change(store, (s) => ({ ...s, v: RULES }));
  st = (await store.getSetting<State>(KEY)) ?? {};
  const since = st.seenUpTo ?? new Date(Date.now() - FIRST_DAYS * 864e5).toISOString();
  const done = new Set(st.done ?? []);
  const stop = Math.min(until, Date.now() + BUDGET_MS);
  await w.at?.('placing paperwork that was waiting');
  const out = await retry(store);
  let from = ''; // the first email to try again: the next check starts there
  const settle = (key: string) => change(store, (s) => ({ ...s, done: [...(s.done ?? []), key].slice(-300), failed: Object.fromEntries(Object.entries(s.failed ?? {}).filter(([k]) => k !== key)) }));
  const giveUp = (k: string, t: string, subject: string) => out.push({ k, t, subject: subject.slice(0, 120), result: 'failed: the PDF on it could not be saved. "Re-read last 3 days" tries it again.' });
  let n = 0; // tries of the email being read
  // Counted before it's downloaded, so one that takes so long it ends the whole check isn't tried for ever.
  const want: WantPdf = async (key, m) => {
    if (done.has(key)) return false;
    n = (((await store.getSetting<State>(KEY)) ?? {}).failed?.[key] ?? 0) + 1;
    if (n > TRIES) {
      giveUp(key, m.t, m.subject);
      await settle(key);
      return false;
    }
    await change(store, (s) => ({ ...s, failed: { ...s.failed, [key]: n } }));
    return true;
  };
  const { upTo } = await read(mailbox, since, want, async (m) => {
    try {
      out.push(...(await takeMail(store, m)));
    } catch (e) {
      console.error('[nestle email]', e);
      if (n < TRIES) {
        from ||= m.t;
        return Date.now() < stop;
      }
      giveUp(m.key, m.t, m.subject);
    }
    await settle(m.key);
    return Date.now() < stop;
  }, w);
  const next = from && from < upTo ? from : upTo;
  if (next > since || !st.seenUpTo) await change(store, (s) => ({ ...s, seenUpTo: next > since ? next : since }));
  return out;
}

// "Re-read last 3 days": look at those emails again. Paperwork already placed, or dismissed, stays as it is.
export const rereadNestle = (store: Store, since: string) => change(store, (s) => ({ ...s, seenUpTo: s.seenUpTo && s.seenUpTo < since ? s.seenUpTo : since, done: [] }));

export const waitingPaperwork = async (store: Store) => ((await store.getSetting<State>(KEY)) ?? {}).waiting ?? [];

// The office's choice for one waiting PDF.
export async function placeWaiting(store: Store, k: string, id: string, mode: 'add' | 'replace', by: string) {
  const w = (await waitingPaperwork(store)).find((x) => x.k === k);
  if (!w || !w.url) return { why: 'That paperwork is no longer waiting. Someone else may have placed it.' };
  const a = await dockStore().get('appts', id);
  if (!a || !isNestleLoad(a)) return { why: 'Pick a Nestle load.' };
  const r = await attach(id, w, null, by, mode);
  if ('no' in r) await finish(store, k);
  return r;
}
export const dismissWaiting = finish;
