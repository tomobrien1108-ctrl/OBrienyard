import 'server-only';
import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { senders } from './carrier-mail';
import { carrierEmails, RECEIPT, receiptMail, receiptSample, sameCarrier } from './carrier-receipt';
import { bookingRows, COLS, dayBefore, longDay, taskName, toExcel, type Row } from './day-report';
import { dockStore, type Doc } from './dock';
import { docMail, docType, isDoc, withoutReceipts, type DocEvent } from './dock-docs';
import { DAILY, dailyMail, eventRules, isDailySlot, onThisDay, queueDaily, type ExportDef } from './dock-exports';
import { supabaseServiceKey, supabaseUrl } from './env';
import type { Outgoing } from './gmail';
import { yardNow } from './tv';

// File exports sent when something happens to a booking, and the queue every file export goes through (see lib/dock-exports.ts).
// Every booking save goes through noteChange (see dockStore), which puts an email in the dock_notify table.
// It's sent about a minute later by sendDue, so a few quick changes go out as one email with the final details.
// The table is also the log shown under the exports. Its unique key means each thing is only ever emailed once.

export const NOTIFY_EVENTS = {
  requested: 'Booking requested',
  booked: 'Booked',
  confirmed: 'Confirmed',
  changed: 'Date, time or operator changed',
  picked: 'Picked',
  arrived: 'Truck arrived',
  started: 'Loading / unloading started',
  finished: 'Loading / unloading finished',
  cancelled: 'Cancelled or no-show',
} as const;
export type NotifyEvent = keyof typeof NOTIFY_EVENTS;
export const isEvent = (e: unknown): e is NotifyEvent => typeof e === 'string' && Object.hasOwn(NOTIFY_EVENTS, e);

const SETTLE_MS = 60e3;
const SETTLE_RECEIPT_MS = 5 * 60e3; // time to fix a count or a seal number before the carrier gets it
const MAX_TRIES = 5;
const MAX_TRIES_DAILY = 9; // about 8 hours: nothing else will send that day's file
const GIVE_UP_MS = 24 * 3600e3;
const STUCK_MS = 10 * 60e3;
const DOC_DAYS = 7; // a job older than this is only being tidied up, so its documents aren't sent

// ---------------- Which rules a change sets off ----------------

const key = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
// Blank carrier or customer, or no tasks, means any. A customer's file must only ever have that customer's bookings.
export const ruleMatches = (r: Pick<ExportDef, 'carrier' | 'carriers' | 'customer' | 'tasks'>, a: Doc) => (!r.carriers || (a.task !== 'Task' && r.carriers.some((c) => sameCarrier(c, a.carrier)))) && (!r.carrier || key(r.carrier) === key(a.carrier)) && (!r.customer || key(r.customer) === key(a.supplier)) && (!r.tasks.length || r.tasks.includes(taskName(a)));

const OFF = ['Cancelled', 'No-show'];
const live = (a: Doc) => a.status !== 'Requested' && !OFF.includes(String(a.status));
const steps = (a: Doc) => (a.steps ?? {}) as Record<string, unknown>;
const fork = (a: Doc) => a.fk as Record<string, unknown> | undefined;
const finished = (a: Doc) => a.status === 'Completed' || !!steps(a).signed || !!(steps(a).loaded && (!fork(a) || fork(a)!.sheetAt));

const HOLDS: Record<Exclude<NotifyEvent, 'changed'>, (a: Doc) => boolean> = {
  requested: (a) => a.status === 'Requested',
  // A load made from a cross-dock unload waits with no date. It counts as booked once it's given one.
  booked: (a) => live(a) && !!a.date,
  confirmed: (a) => live(a) && a.status !== 'Booked',
  picked: (a) => !!a.picked && !OFF.includes(String(a.status)),
  arrived: (a) => !!steps(a).arrived,
  started: (a) => !!steps(a).loading,
  finished: (a) => finished(a) && !OFF.includes(String(a.status)),
  cancelled: (a) => OFF.includes(String(a.status)),
};
// A document (lib/dock-docs.ts) goes out when the job is finished and it's complete, whichever comes last.
const holds = (e: NotifyEvent | DocEvent, a: Doc) => (isDoc(e) ? HOLDS.finished(a) && docType(e).fits(a) && !docType(e).missing(a) : e !== 'changed' && HOLDS[e](a));
// These also go out when a booking is changed to fit the rule later, e.g. the carrier is filled in after it was booked.
const LATE_MATCH: (NotifyEvent | DocEvent)[] = ['requested', 'booked', 'confirmed', 'picked'];
// A job started by mistake can be reset (lib/dock-reset.ts). These are then emailed again when they really happen.
const isWork = (e: string) => ['arrived', 'started', 'finished'].includes(e) || isDoc(e);

const tooOld = (a: Doc) => Date.parse(String(a.date)) < Date.parse(yardNow().date) - DOC_DAYS * 864e5;

export function eventsFor(r: ExportDef, prev: Doc | null, next: Doc): { event: NotifyEvent | DocEvent; key: string }[] {
  if (!r.on || !(isEvent(r.type) || isDoc(r.type)) || !ruleMatches(r, next)) return [];
  // The office tidying up old bookings mustn't send carriers receipts for them.
  if (r.id === RECEIPT && String(next.date ?? '') < dayBefore(dayBefore(yardNow().date))) return [];
  if (isDoc(r.type) && tooOld(next)) return [];
  const fitted = !!prev && ruleMatches(r, prev);
  const out: { event: NotifyEvent | DocEvent; key: string }[] = [];
  for (const event of [r.type]) {
    if (event === 'changed') {
      const moved = prev && fitted && !!prev.date && live(prev) && live(next) && !finished(next) && (['date', 'start', 'door'] as const).some((k) => String(prev[k] ?? '') !== String(next[k] ?? ''));
      if (moved) out.push({ event, key: ['changed', next.date, next.start, next.door].map((x) => String(x ?? '')).join('|') });
      continue;
    }
    const was = !!prev && holds(event, prev);
    // Going straight from Booked to Arrived isn't a confirmation.
    if (!holds(event, next) || (event === 'confirmed' && next.status !== 'Confirmed')) continue;
    // Undoing a reset puts the work back as it was: nothing new has happened.
    if (isWork(event) && prev?.resetAt && prev.resetAt !== next.resetAt) continue;
    // Turning down a request isn't cancelling a booking.
    if (event === 'cancelled' && (!prev || prev.status === 'Requested')) continue;
    if (!was || (!fitted && LATE_MATCH.includes(event) && !finished(next))) out.push({ event, key: isWork(event) && next.resetAt ? `${event}|${next.resetAt}` : event });
  }
  return out;
}

// The job finished but the document isn't complete: nothing is sent, and the log says what it's waiting for.
function waiting(r: ExportDef, prev: Doc | null, next: Doc): NotifyRow[] {
  if (!r.on || !isDoc(r.type) || !ruleMatches(r, next) || tooOld(next) || !HOLDS.finished(next) || (prev && HOLDS.finished(prev))) return [];
  const d = docType(r.type);
  const why = d.fits(next) && d.missing(next);
  return why ? [{ ...newRow(r, { appt_id: next.id, event: r.type, dedupe: `waiting|${next.resetAt ?? ''}`, no: Number(next.no) || null }), status: 'skipped', error: `${why} It's sent once that's done.` }] : [];
}

// ---------------- The queue and log ----------------

export type NotifyRow = {
  id: string;
  rule_id: string;
  appt_id: string;
  event: string;
  dedupe: string;
  no: number | null;
  status: 'pending' | 'sending' | 'sent' | 'failed' | 'skipped';
  sent_to: string | null;
  error: string | null;
  tries: number;
  next_at: string;
  created_at: string;
  sent_at: string | null;
};

type Outbox = {
  add(rows: NotifyRow[]): Promise<void>;
  // Takes the emails that are due. Two servers asking at once never get the same one.
  claim(): Promise<NotifyRow[]>;
  mark(ids: string[], patch: Partial<NotifyRow>): Promise<void>;
  // The log: the carrier receipts, or everything else.
  latest(n: number, receipts: boolean): Promise<NotifyRow[]>;
  get(id: string): Promise<NotifyRow | null>;
};

const iso = (ms = Date.now()) => new Date(ms).toISOString();

class SupabaseOutbox implements Outbox {
  constructor(private db: SupabaseClient) {}
  private t() {
    return this.db.from('dock_notify');
  }
  async add(rows: NotifyRow[]) {
    const { error } = await this.t().upsert(rows, { onConflict: 'rule_id,appt_id,dedupe', ignoreDuplicates: true });
    if (error) throw new Error(error.message);
  }
  async claim() {
    // One left at 'sending' means the server stopped part way: try it again. A receipt or document may have gone out, so it isn't.
    const old = iso(Date.now() - STUCK_MS);
    const stuck = await this.t().update({ status: 'pending' }).eq('status', 'sending').neq('rule_id', RECEIPT).not('event', 'like', 'doc-%').lt('next_at', old);
    if (stuck.error) throw new Error(stuck.error.message);
    const unsure = await this.t().update({ status: 'failed', error: MAYBE_SENT }).eq('status', 'sending').or(`rule_id.eq.${RECEIPT},event.like.doc-*`).lt('next_at', old);
    if (unsure.error) throw new Error(unsure.error.message);
    const { data, error } = await this.t().update({ status: 'sending', next_at: iso() }).eq('status', 'pending').lte('next_at', iso()).select();
    if (error) throw new Error(error.message);
    return (data ?? []) as NotifyRow[];
  }
  async mark(ids: string[], patch: Partial<NotifyRow>) {
    const { error } = await this.t().update(patch).in('id', ids);
    if (error) throw new Error(error.message);
  }
  async latest(n: number, receipts: boolean) {
    const q = this.t().select('*');
    const { data, error } = await (receipts ? q.eq('rule_id', RECEIPT) : q.neq('rule_id', RECEIPT)).order('created_at', { ascending: false }).limit(n);
    if (error) throw new Error(error.message);
    return (data ?? []) as NotifyRow[];
  }
  async get(id: string) {
    const { data, error } = await this.t().select('*').eq('id', id).maybeSingle();
    if (error) throw new Error(error.message);
    return data as NotifyRow | null;
  }
}

// Demo mode (no database).
class MemoryOutbox implements Outbox {
  private rows: NotifyRow[] = [];
  async add(rows: NotifyRow[]) {
    for (const r of rows) if (!this.rows.some((x) => x.rule_id === r.rule_id && x.appt_id === r.appt_id && x.dedupe === r.dedupe)) this.rows.push(r);
  }
  async claim() {
    const due = this.rows.filter((r) => r.status === 'pending' && r.next_at <= iso());
    due.forEach((r) => (r.status = 'sending'));
    return due.map((r) => ({ ...r }));
  }
  async mark(ids: string[], patch: Partial<NotifyRow>) {
    this.rows.filter((r) => ids.includes(r.id)).forEach((r) => Object.assign(r, patch));
  }
  async latest(n: number, receipts: boolean) {
    return [...this.rows].reverse().filter((r) => (r.rule_id === RECEIPT) === receipts).slice(0, n);
  }
  async get(id: string) {
    return this.rows.find((r) => r.id === id) ?? null;
  }
}

const g = globalThis as unknown as { __dockOutbox?: Outbox; __dockNotifyAt?: number };
function outbox(): Outbox {
  if (g.__dockOutbox) return g.__dockOutbox;
  const url = supabaseUrl();
  const k = supabaseServiceKey();
  g.__dockOutbox = url && k ? new SupabaseOutbox(createClient(url, k, { auth: { persistSession: false } })) : new MemoryOutbox();
  return g.__dockOutbox;
}
export const notifyLog = (receipts = false, n = 50) => outbox().latest(n, receipts);
export const queue = (rows: NotifyRow[]) => outbox().add(rows);

export const newRow = (r: ExportDef, x: Pick<NotifyRow, 'appt_id' | 'event' | 'dedupe' | 'no'>, wait = 0): NotifyRow => ({ id: crypto.randomUUID(), rule_id: r.id, ...x, status: 'pending', sent_to: r.to.join(', '), error: null, tries: 0, next_at: iso(Date.now() + wait), created_at: iso(), sent_at: null });

// A booking was saved: queue an email for every rule it sets off.
export async function noteChange(rules: ExportDef[], prev: Doc | null, next: Doc) {
  const rows = rules.filter((r) => onThisDay(r)).flatMap((r) => [
    ...eventsFor(r, prev, next).map((e) => newRow(r, { appt_id: next.id, event: e.event, dedupe: e.key, no: Number(next.no) || null }, r.id === RECEIPT || isDoc(r.type) ? SETTLE_RECEIPT_MS : SETTLE_MS)),
    ...waiting(r, prev, next),
  ]);
  if (rows.length) await outbox().add(rows);
}

// ---------------- Sending ----------------

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

const heading = (event: NotifyEvent, a: Doc) => {
  const w = a.task === 'Load' ? 'Loading' : a.task === 'Cross-dock' ? 'Cross-docking' : a.task === 'Task' ? 'Task' : 'Unloading';
  return event === 'started' ? w + ' started' : event === 'finished' ? w + ' finished' : event === 'cancelled' ? String(a.status) : NOTIFY_EVENTS[event];
};

// The email has the same columns as the file, so nothing left out of one is in the other.
async function compose(r: ExportDef, event: NotifyEvent, list: Doc[], docks: Doc[]): Promise<Omit<Outgoing, 'to'>> {
  const rows = bookingRows(list, docks);
  const show = (row: Row) =>
    COLS.map(([k]) => k)
      .filter((k) => r.columns.includes(k) && row[k] != null && row[k] !== '')
      .map((k): [string, string] => [k, k === 'Booked date' ? longDay(String(row[k])) : k === 'Weight (kg)' ? Number(row[k]).toLocaleString('en-AU') : String(row[k])]);
  const one = list.length === 1;
  const subject = (one ? `${heading(event, list[0])}: booking ${list[0].no}` : `${NOTIFY_EVENTS[event]}: ${list.length} bookings`) + (r.customer ? ` for ${r.customer}` : '');
  const blocks = list.map((a, i) => ({ title: `${heading(event, a)}: booking ${a.no}`, rows: show(rows[i]) }));
  const foot = "Sent automatically by the O'Brien dock app. The same details are in the attached Excel file.";
  const text = blocks.map((b) => b.title + '\n' + b.rows.map(([k, x]) => `${k}: ${x}`).join('\n')).join('\n\n') + '\n\n' + foot;
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:14px;color:#16191d">' +
    blocks
      .map(
        (b) =>
          `<h2 style="font-size:18px;margin:0 0 8px;color:#0f2a44">${esc(b.title)}</h2><table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 24px">` +
          b.rows.map(([k, x]) => `<tr><td style="padding:6px 18px 6px 0;border-bottom:1px solid #d9dee3;color:#5d6670;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:6px 0;border-bottom:1px solid #d9dee3">${esc(x).replace(/\r?\n/g, '<br>')}</td></tr>`).join('') +
          '</table>',
      )
      .join('') +
    `<p style="color:#5d6670;font-size:12px">${foot}</p></div>`;
  return { subject: subject.replace(/\s+/g, ' ').slice(0, 200), text, html, attachments: [{ filename: one ? `Booking ${list[0].no}.xlsx` : 'Bookings.xlsx', content: await toExcel(rows, r.columns, 'Bookings') }] };
}

// The dock app's Microsoft 365 mailbox if it can send, otherwise its Gmail account.
// once: stop if a send may have gone through, rather than risk the same email twice.
const MAYBE_SENT = "It may have been sent: the mail server didn't confirm. Check the mailbox's Sent folder before sending it again.";
class MaybeSent extends Error {}
// It definitely didn't go: turned down, or never connected.
const refused = (e: unknown) => e instanceof Error && /^Gmail said no|^Microsoft sign-in failed|^Microsoft 365 couldn't send it|over 3 MB|ENOTFOUND|EAI_AGAIN|ECONNREFUSED/.test(e.message);
async function send(m: Outgoing, once = false) {
  let error: unknown = new Error("Emailing isn't set up yet. Check the mailbox under Warehouse booking emails.");
  for (const s of await senders()) {
    try {
      return await s.send(m);
    } catch (e) {
      if (once && !refused(e)) throw new MaybeSent(`${MAYBE_SENT}${e instanceof Error ? ` (${e.message.slice(0, 80)})` : ''}`);
      error = e;
    }
  }
  throw error;
}

const allDocks = async () => (await dockStore().window('9999-12-31', '9999-12-31')).docks; // just the bays, no bookings

// Send every email that's due. Runs while the dock app is open and from the 5-minute timer.
export async function sendDue(force = false) {
  if (!force && g.__dockNotifyAt && Date.now() - g.__dockNotifyAt < 15e3) return 0;
  g.__dockNotifyAt = Date.now();
  if (force) await queueDaily();
  if (!(await senders()).length) return 0;
  const box = outbox();
  const due = await box.claim();
  if (!due.length) return 0;
  const [rules, docks] = await Promise.all([eventRules(), allDocks()]);
  const groups = new Map<string, NotifyRow[]>();
  for (const r of due) {
    const k = [r.rule_id, r.event, r.event === DAILY ? r.dedupe : r.rule_id === RECEIPT || isDoc(r.event) ? r.appt_id : ''].join('|');
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  let sent = 0;
  for (const rows of groups.values()) {
    const rule = rules.find((r) => r.id === rows[0].rule_id);
    const event = rows[0].event;
    const skip = (ids: string[], error: string) => (ids.length ? box.mark(ids, { status: 'skipped', error }) : undefined);
    if (!rule || !rule.on || rule.type !== event) {
      await skip(rows.map((r) => r.id), 'The export was changed, turned off or deleted before this was sent.');
      continue;
    }
    // Send each booking once, as it is now.
    const go: NotifyRow[] = [];
    const list: Doc[] = [];
    const receipt = rule.id === RECEIPT;
    const once = receipt || isDoc(event);
    let to: string[] = [];
    try {
      let mail: Omit<Outgoing, 'to'>;
      to = rule.to;
      if (isDailySlot(rows[0].dedupe) && event === DAILY) {
        go.push(...rows);
        mail = await dailyMail(rule, rows[0].dedupe);
      } else {
        const ev = event as NotifyEvent | DocEvent;
        for (const r of rows) {
          const a = await dockStore().get('appts', r.appt_id);
          if (Date.now() - Date.parse(r.created_at) > GIVE_UP_MS) await skip([r.id], 'Too old to send (more than a day).');
          else if (!a) await skip([r.id], 'The booking was deleted before this was sent.');
          else if (ev !== 'cancelled' && OFF.includes(String(a.status))) await skip([r.id], 'The booking was cancelled before this was sent.');
          else if (isWork(ev) && !holds(ev, a)) await skip([r.id], 'The job was reset or changed before this was sent.');
          else if (!ruleMatches(rule, a)) await skip([r.id], 'The booking was changed and no longer fits the export.');
          else {
            go.push(r);
            if (!list.some((x) => x.id === a.id)) list.push(a);
          }
        }
        if (!go.length) continue;
        list.sort((x, y) => `${x.date} ${x.start}`.localeCompare(`${y.date} ${y.start}`));
        if (receipt) {
          to = await carrierEmails(list[0].carrier);
          if (!to.length) {
            await skip(go.map((r) => r.id), `No email address for ${list[0].carrier}. Add one under Carriers & customers.`);
            continue;
          }
          mail = await receiptMail(list[0], docks);
        } else if (isDoc(ev)) {
          if (ev === 'doc-receipt') to = await withoutReceipts(to, list[0]);
          if (!to.length) {
            await skip(go.map((r) => r.id), `${list[0].carrier} already gets this from Carrier receipts.`);
            continue;
          }
          mail = await docMail(ev, list[0]);
        } else mail = await compose(rule, ev, list, docks);
      }
      await send({ to, ...mail }, once);
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      console.error('[dock export]', error);
      // Wait longer each time: 2, 4, 8, 16 minutes…
      for (const r of go.length ? go : rows) {
        const tries = r.tries + 1;
        await box.mark([r.id], { status: e instanceof MaybeSent || tries >= (event === DAILY ? MAX_TRIES_DAILY : MAX_TRIES) ? 'failed' : 'pending', tries, error, next_at: iso(Date.now() + 2 ** tries * 60e3) });
      }
      continue;
    }
    await box.mark(go.map((r) => r.id), { status: 'sent', sent_at: iso(), sent_to: to.join(', '), error: null });
    if (once) await noteSent(list[0].id, `${isDoc(event) ? docType(event).label : 'Receipt'} emailed${receipt ? ' to the carrier' : ''} (${to.join(', ')})`).catch((e) => console.error('[dock export] history', e));
    sent += go.length;
  }
  return sent;
}

// The booking's history says the receipt or document was sent.
async function noteSent(id: string, what: string) {
  const cur = await dockStore().get('appts', id); // read again: sending takes a few seconds
  if (cur) await dockStore().put('appts', id, { ...cur, history: [...((cur.history as unknown[]) ?? []), { t: Date.now(), what, by: 'Automatic' }] });
}

// Someone checked, and wants a receipt that failed (or had no address) sent after all.
export async function resendReceipt(id: string) {
  const r = await outbox().get(id);
  if (r?.rule_id !== RECEIPT || !['failed', 'skipped'].includes(r.status)) return false;
  await outbox().mark([id], { status: 'pending', tries: 0, error: null, next_at: iso(), created_at: iso() });
  return true;
}

// A sample receipt, sent only to the address given, never to the carrier.
export async function testReceipt(carrier: string, to: string[]) {
  const { booking, docks, real } = await receiptSample(carrier);
  const mail = await receiptMail(booking, docks);
  const line = real ? `This is a test, using booking ${booking.no}. It was not sent to ${carrier}.` : `This is a test with made-up details. It was not sent to ${carrier}.`;
  await send({ ...mail, to, subject: 'TEST: ' + mail.subject, text: line + '\n\n' + mail.text, html: `<p style="font-family:Arial,sans-serif;font-size:14px"><b>${line.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</b></p>` + mail.html }, true);
}

// A sample of what an export sends: the latest daily file, or the newest booking that fits it.
export async function sendTest(r: ExportDef) {
  let mail: Omit<Outgoing, 'to'>;
  let line = 'This is a test.';
  if (isDoc(r.type)) {
    const t = r.type;
    const real = (await dockStore().all()).appts.filter((a) => ruleMatches(r, a) && holds(t, a)).sort((a, b) => String(b.date).localeCompare(String(a.date)) || Number(b.no) - Number(a.no))[0];
    if (!real) throw new Error('No finished booking that fits this export has that document complete yet, so there is nothing to test with.');
    mail = await docMail(t, real);
    line = `This is a test, using booking ${real.no}. Nothing has happened to it.`;
  } else if (isEvent(r.type)) {
    const { appts, docks } = await dockStore().all();
    const real = appts.filter((a) => ruleMatches(r, a)).sort((a, b) => Number(b.no) - Number(a.no))[0];
    const a: Doc = real ?? { id: 'sample', no: 0, carrier: r.carrier || 'Sample carrier', supplier: r.customer || 'Sample customer', task: r.tasks[0] === 'Cross-dock load' ? 'Load' : r.tasks[0] || 'Load', xd: r.tasks[0] === 'Cross-dock load', ref: 'SAMPLE', date: iso().slice(0, 10), start: '10:00', pallets: 24, ptype: 'CHEP', status: 'Booked' };
    mail = await compose(r, r.type, [a], docks);
    line = real ? `This is a test, using booking ${a.no}. Nothing has happened to it.` : 'This is a test with made-up details.';
  } else mail = await dailyMail(r);
  await send({ ...mail, to: r.to, subject: 'TEST: ' + mail.subject, text: line + '\n\n' + mail.text, ...(mail.html ? { html: `<p style="font-family:Arial,sans-serif;font-size:14px"><b>${line}</b></p>` + mail.html } : {}) });
}
