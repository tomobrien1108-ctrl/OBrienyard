import 'server-only';
import crypto from 'node:crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { dockStore, opNumbers, type Doc } from './dock';
import { canSend, getMailSettings } from './dock-mail';
import { supabaseServiceKey, supabaseUrl } from './env';
import { gmailSend } from './gmail';
import { getStore } from './store';

// Notification rules: "when this happens to a booking like this, email these people".
// Every booking save goes through noteChange (see dockStore), which puts an email in the dock_notify table.
// It's sent about a minute later by sendDue, so a few quick changes go out as one email with the final details.
// The table is also the log shown under the rules. Its unique key means each thing is only ever emailed once.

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

// Blank carrier, customer or task means any.
export type NotifyRule = { id: string; carrier: string; customer: string; task: string; events: NotifyEvent[]; to: string[]; notes: boolean; on: boolean };

const RULES_KEY = 'dock_notify_rules';
const SETTLE_MS = 60e3;
const MAX_TRIES = 5;
const GIVE_UP_MS = 24 * 3600e3;
const STUCK_MS = 10 * 60e3;

export const getRules = async () => (await getStore().getSetting<NotifyRule[]>(RULES_KEY)) ?? [];
export const setRules = (r: NotifyRule[]) => getStore().setSetting(RULES_KEY, r);

// ---------------- Which rules a change sets off ----------------

const key = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '');
export const ruleMatches = (r: NotifyRule, a: Doc) => (!r.carrier || key(r.carrier) === key(a.carrier)) && (!r.customer || key(r.customer) === key(a.supplier)) && (!r.task || r.task === a.task);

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
// These also go out when a booking is changed to fit the rule later, e.g. the carrier is filled in after it was booked.
const LATE_MATCH: NotifyEvent[] = ['requested', 'booked', 'confirmed', 'picked'];
// A job started by mistake can be reset (lib/dock-reset.ts). These are then emailed again when they really happen.
const WORK_EVENTS: NotifyEvent[] = ['arrived', 'started', 'finished'];

export function eventsFor(r: NotifyRule, prev: Doc | null, next: Doc): { event: NotifyEvent; key: string }[] {
  if (!r.on || !ruleMatches(r, next)) return [];
  const fitted = !!prev && ruleMatches(r, prev);
  const out: { event: NotifyEvent; key: string }[] = [];
  for (const event of r.events) {
    if (event === 'changed') {
      const moved = prev && fitted && !!prev.date && live(prev) && live(next) && !finished(next) && (['date', 'start', 'door'] as const).some((k) => String(prev[k] ?? '') !== String(next[k] ?? ''));
      if (moved) out.push({ event, key: ['changed', next.date, next.start, next.door].map((x) => String(x ?? '')).join('|') });
      continue;
    }
    const was = !!prev && HOLDS[event](prev);
    // Going straight from Booked to Arrived isn't a confirmation.
    if (!HOLDS[event](next) || (event === 'confirmed' && next.status !== 'Confirmed')) continue;
    // Undoing a reset puts the work back as it was: nothing new has happened.
    if (WORK_EVENTS.includes(event) && prev?.resetAt && prev.resetAt !== next.resetAt) continue;
    // Turning down a request isn't cancelling a booking.
    if (event === 'cancelled' && (!prev || prev.status === 'Requested')) continue;
    if (!was || (!fitted && LATE_MATCH.includes(event) && !finished(next))) out.push({ event, key: WORK_EVENTS.includes(event) && next.resetAt ? `${event}|${next.resetAt}` : event });
  }
  return out;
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
  latest(n: number): Promise<NotifyRow[]>;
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
    // One left at 'sending' means the server stopped part way: try it again.
    const stuck = await this.t().update({ status: 'pending' }).eq('status', 'sending').lt('next_at', iso(Date.now() - STUCK_MS));
    if (stuck.error) throw new Error(stuck.error.message);
    const { data, error } = await this.t().update({ status: 'sending', next_at: iso() }).eq('status', 'pending').lte('next_at', iso()).select();
    if (error) throw new Error(error.message);
    return (data ?? []) as NotifyRow[];
  }
  async mark(ids: string[], patch: Partial<NotifyRow>) {
    const { error } = await this.t().update(patch).in('id', ids);
    if (error) throw new Error(error.message);
  }
  async latest(n: number) {
    const { data, error } = await this.t().select('*').order('created_at', { ascending: false }).limit(n);
    if (error) throw new Error(error.message);
    return (data ?? []) as NotifyRow[];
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
  async latest(n: number) {
    return [...this.rows].reverse().slice(0, n);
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
export const notifyLog = (n = 50) => outbox().latest(n);

// A booking was saved: queue an email for every rule it sets off.
export async function noteChange(rules: NotifyRule[], prev: Doc | null, next: Doc) {
  const rows = rules.flatMap((r) =>
    eventsFor(r, prev, next).map((e): NotifyRow => ({
      id: crypto.randomUUID(),
      rule_id: r.id,
      appt_id: next.id,
      event: e.event,
      dedupe: e.key,
      no: Number(next.no) || null,
      status: 'pending',
      sent_to: r.to.join(', '),
      error: null,
      tries: 0,
      next_at: iso(Date.now() + SETTLE_MS),
      created_at: iso(),
      sent_at: null,
    }))
  );
  if (rows.length) await outbox().add(rows);
}

// ---------------- Sending ----------------

const longDate = (d: unknown) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(d ?? ''));
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], 12)).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '';
};
const clock = (t: unknown) => (typeof t === 'number' ? new Date(t).toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Australia/Sydney' }) : '');
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

function details(a: Doc, operator: string, notes: boolean): [string, string][] {
  const s = steps(a);
  const f = fork(a) ?? {};
  const v = (x: unknown) => String(x ?? '').trim();
  const counted = f.counted != null && v(f.counted) !== '';
  const rows: [string, string][] = [
    ['Carrier', v(a.carrier)],
    ['Customer', v(a.supplier)],
    ['Type', v(a.task)],
    ['What needs doing', a.task === 'Task' ? v(a.title) : ''],
    ['Destination', a.task === 'Load' ? v(a.dest) : ''],
    ['PO / reference', v(a.ref)],
    ['Transport job', v(a.jobref)],
    [a.task === 'Load' ? 'Loading date' : 'Date', longDate(a.date)],
    ['Time', v(a.start) || 'Not set yet'],
    ['Dispatch date', a.task === 'Load' ? longDate(a.dispatch) : ''],
    ['Operator', operator || 'Not set yet'],
    ['Bay / dock', v(a.dk)],
    ['Pallets', counted ? `${v(f.counted)} counted${v(a.pallets) ? ` of ${v(a.pallets)} booked` : ''}` : [v(a.pallets), v(a.pallets) && v(a.ptype)].filter(Boolean).join(' ')],
    ['Weight', Number(a.weight) ? `${Number(a.weight).toLocaleString('en-AU')} kg` : ''],
    ['CHEP docket', v(a.chep) || v(f.chep)],
    ['Truck', [v(a.rego), v(a.ttype)].filter(Boolean).join(', ')],
    ['Trailer', [v(a.trailer), v(a.trailer2)].filter(Boolean).join(', ')],
    ['Container', a.task === 'Container unload' ? v(a.container) : ''],
    ['Shipping line', a.task === 'Container unload' ? v(a.line) : ''],
    ['Driver', v(a.driver)],
    ['Arrived', clock(s.arrived)],
    ['Started', v(f.start) || clock(s.loading)],
    ['Finished', v(f.end) || clock(s.loaded)],
    ['Seal', v(f.seal) || (a.task === 'Container unload' ? v(a.seal) : '')],
    ['Status', v(a.status) === 'At Door' ? 'With operator' : v(a.status) === 'On Dock' ? 'On dock' : v(a.status)],
    ['Notes', notes ? v(a.notes) : ''],
  ];
  return rows.filter(([, x]) => x);
}

const heading = (event: NotifyEvent, a: Doc) => {
  const w = a.task === 'Load' ? 'Loading' : a.task === 'Cross-dock' ? 'Cross-docking' : a.task === 'Task' ? 'Task' : 'Unloading';
  return event === 'started' ? w + ' started' : event === 'finished' ? w + ' finished' : event === 'cancelled' ? String(a.status) : NOTIFY_EVENTS[event];
};

export function compose(event: NotifyEvent, list: Doc[], opName: (id: unknown) => string, notes: boolean) {
  const a = list[0];
  const same = new Set(list.map((x) => key(x.carrier))).size === 1;
  const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 200);
  const subject = oneLine(
    list.length === 1
      ? [heading(event, a) + ':', [a.task === 'Task' ? a.title : a.carrier, a.ref, longDate(a.date) + (a.start ? ' ' + a.start : '')].map((x) => String(x ?? '').trim()).filter(Boolean).join(', '), `(booking ${a.no})`].join(' ')
      : `${NOTIFY_EVENTS[event]}: ${list.length} bookings${same && a.carrier ? ' for ' + a.carrier : ''}`
  );
  const blocks = list.map((x) => ({ title: `${heading(event, x)}: booking ${x.no}`, rows: details(x, opName(x.door), notes) }));
  const foot = "Sent automatically by the O'Brien dock app.";
  const text = blocks.map((b) => b.title + '\n' + b.rows.map(([k, x]) => `${k}: ${x}`).join('\n')).join('\n\n') + '\n\n' + foot;
  const html =
    '<div style="font-family:Arial,sans-serif;font-size:14px;color:#16191d">' +
    blocks
      .map(
        (b) =>
          `<h2 style="font-size:18px;margin:0 0 8px;color:#0f2a44">${esc(b.title)}</h2><table cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin:0 0 24px">` +
          b.rows.map(([k, x]) => `<tr><td style="padding:6px 18px 6px 0;border-bottom:1px solid #d9dee3;color:#5d6670;vertical-align:top;white-space:nowrap">${k}</td><td style="padding:6px 0;border-bottom:1px solid #d9dee3">${esc(x).replace(/\r?\n/g, '<br>')}</td></tr>`).join('') +
          '</table>'
      )
      .join('') +
    `<p style="color:#5d6670;font-size:12px">${foot}</p></div>`;
  return { subject, text, html };
}

export const notifySender = async () => canSend((await getMailSettings(getStore())).mailbox);

async function operatorNames() {
  const { docks } = await dockStore().window('9999-12-31', '9999-12-31'); // just the bays, no bookings
  const nos = opNumbers(docks); // "Operator 1", as the dock app shows it
  return (id: unknown) => {
    const n = nos.get(String(id));
    return n ? `Operator ${n}` : String(docks.find((d) => d.id === id)?.name ?? '');
  };
}

// Send every email that's due. Runs while the dock app is open and from the 5-minute timer.
export async function sendDue(force = false) {
  if (!force && g.__dockNotifyAt && Date.now() - g.__dockNotifyAt < 15e3) return 0;
  g.__dockNotifyAt = Date.now();
  const from = await notifySender();
  if (!from) return 0;
  const box = outbox();
  const due = await box.claim();
  if (!due.length) return 0;
  const [rules, opName] = await Promise.all([getRules(), operatorNames()]);
  const groups = new Map<string, NotifyRow[]>();
  for (const r of due) groups.set(r.rule_id + '|' + r.event, [...(groups.get(r.rule_id + '|' + r.event) ?? []), r]);
  let sent = 0;
  for (const rows of groups.values()) {
    const rule = rules.find((r) => r.id === rows[0].rule_id);
    const event = rows[0].event;
    const skip = (ids: string[], error: string) => (ids.length ? box.mark(ids, { status: 'skipped', error }) : undefined);
    if (!rule || !rule.on || !isEvent(event)) {
      await skip(rows.map((r) => r.id), 'The rule was turned off or deleted before this was sent.');
      continue;
    }
    // Send each booking once, as it is now.
    const send: NotifyRow[] = [];
    const list: Doc[] = [];
    try {
      for (const r of rows) {
        const a = await dockStore().get('appts', r.appt_id);
        if (Date.now() - Date.parse(r.created_at) > GIVE_UP_MS) await skip([r.id], 'Too old to send (more than a day).');
        else if (!a) await skip([r.id], 'The booking was deleted before this was sent.');
        else if (event !== 'cancelled' && OFF.includes(String(a.status))) await skip([r.id], 'The booking was cancelled before this was sent.');
        else if (WORK_EVENTS.includes(event) && !HOLDS[event as 'arrived'](a)) await skip([r.id], 'The job was reset before this was sent.');
        else if (!ruleMatches(rule, a)) await skip([r.id], 'The booking was changed and no longer fits the rule.');
        else {
          send.push(r);
          if (!list.some((x) => x.id === a.id)) list.push(a);
        }
      }
      if (!send.length) continue;
      list.sort((x, y) => `${x.date} ${x.start}`.localeCompare(`${y.date} ${y.start}`));
      await gmailSend(from, { to: rule.to, ...compose(event, list, opName, rule.notes) });
    } catch (e) {
      const error = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      console.error('[dock notify]', error);
      // Wait longer each time: 2, 4, 8, 16 minutes.
      for (const r of send.length ? send : rows) {
        const tries = r.tries + 1;
        await box.mark([r.id], { status: tries >= MAX_TRIES ? 'failed' : 'pending', tries, error, next_at: iso(Date.now() + 2 ** tries * 60e3) });
      }
      continue;
    }
    await box.mark(send.map((r) => r.id), { status: 'sent', sent_at: iso(), sent_to: rule.to.join(', '), error: null });
    sent += send.length;
  }
  return sent;
}

// A sample of what a rule sends, using the newest booking that fits it.
export async function sendTest(rule: NotifyRule) {
  const from = await notifySender();
  if (!from) throw new Error('Gmail isn\'t set up yet, so emails can\'t be sent.');
  const { appts } = await dockStore().all();
  const real = appts.filter((a) => ruleMatches(rule, a)).sort((a, b) => Number(b.no) - Number(a.no))[0];
  const a: Doc = real ?? { id: 'sample', no: 0, carrier: rule.carrier || 'Sample carrier', supplier: rule.customer || 'Sample customer', task: rule.task || 'Load', ref: 'SAMPLE', date: iso().slice(0, 10), start: '10:00', pallets: 24, ptype: 'CHEP', status: 'Booked' };
  const m = compose(rule.events[0], [a], await operatorNames(), rule.notes);
  const line = real ? `This is a test, using booking ${a.no}. Nothing has happened to it.` : 'This is a test with made-up details.';
  await gmailSend(from, { to: rule.to, subject: 'TEST: ' + m.subject, text: line + '\n\n' + m.text, html: `<p style="font-family:Arial,sans-serif;font-size:14px"><b>${line}</b></p>` + m.html });
}
