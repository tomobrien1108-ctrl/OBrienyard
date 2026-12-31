import 'server-only';
import crypto from 'node:crypto';
import * as XLSX from 'xlsx';
import { dockStore, XD_UNLOAD, type Doc } from './dock';
import { graphGet, hasGraph } from './graph';
import { gmailMessages, gmailSender, hasGmail, isGmail, signOut, type EachMail, type Watch } from './gmail';
import { todayISO } from './days';
import { checkNestle, rereadNestle } from './nestle-mail';
import type { Store } from './store';

// Warehouse booking emails -> Load bookings in the Dock bookings app.
// The warehouse system emails a mailbox when a pick is booked. While the dock app (or yard board) is open,
// the server reads that mailbox every couple of minutes and adds a booking per new email.
// A Gmail address is read over IMAP with an app password (lib/gmail.ts). Any other address is read through
// Microsoft Graph: IT grants the board's Microsoft app Mail.Read, limited to that one mailbox.

export type MailSettings = { mailbox: string; subject?: string; from?: string; on: boolean; sendTo?: string }; // sendTo: who emailed PDFs go to unless changed
export type MailStatus = {
  lastTry?: string;
  lastOk?: string;
  ok?: boolean;
  error?: string;
  seenUpTo?: string; // received time of the newest email already read
  recent?: { t: string; subject: string; result: string; booking?: number; k?: string }[];
  done?: string[]; // emails already read (so the one at the boundary isn't read twice)
  fails?: number; // checks in a row that didn't work
  nextTry?: string; // after one of those, the timer and open screens wait until then
  warn?: string; // the booking emails were read, but the paperwork wasn't
  more?: boolean; // ran out of time: the next check carries on from seenUpTo
  opening?: { k: string; n: number }; // the email being read now, and how many checks have tried it
};

const SETTINGS_KEY = 'dock_mail';
const STATUS_KEY = 'dock_mail_status';
const STEP_KEY = 'dock_mail_step';
const EVERY_MS = 2 * 60e3;
// The server stops a check at 5 minutes (maxDuration on every route that runs one). Usually it takes seconds, but when
// Gmail limits the account each answer is slow, and giving up early would mean never getting to the end.
const BUDGET_MS = 170e3; // no email is started after this
const HARD_MS = 240e3; // whatever is still going then is cut off, so there's time to say where it was stuck
const TRIES = 10; // for an email that can't be opened. Plenty, so Gmail being down for a while doesn't lose one
const WHO = 'Warehouse email';

export const getMailSettings = async (store: Store) => (await store.getSetting<MailSettings>(SETTINGS_KEY)) ?? { mailbox: process.env.DOCK_MAILBOX || '', subject: 'Pack', from: 'dotwms.com', on: !!process.env.DOCK_MAILBOX };
export const setMailSettings = (store: Store, s: MailSettings) => store.setSetting(SETTINGS_KEY, s);
// What the check running now is doing, or the last one was when the server stopped it ('' = it finished).
export const getMailStep = async (store: Store) => (await store.getSetting<{ s: string; t: string }>(STEP_KEY))?.s ?? '';
// Only one check at a time: two at once ask Gmail for everything twice. One the server stopped is forgotten after a while.
export async function mailBusy(store: Store) {
  const x = await store.getSetting<{ s: string; t: string }>(STEP_KEY);
  return x?.s && Date.now() - Date.parse(x.t) < 90e3 ? x.s : '';
}
// Minutes to leave Gmail alone after that many failed checks in a row.
const waitMins = (fails: number) => Math.min(15, 5 * fails);
export const getMailStatus = async (store: Store) => (await store.getSetting<MailStatus>(STATUS_KEY)) ?? {};

// ---------------- Reading the email ----------------

export type Parsed = {
  ref: string;
  customer: string;
  carrier: string;
  date: string; // yyyy-mm-dd, '' if not found
  start: string; // HH:MM, '' if not found
  pallets: string;
  rego: string;
  driver: string;
  door: string; // bay name as written in the email
  notes: string;
  dispatch?: string; // yyyy-mm-dd, from the end of a .wms order number
  dest?: string; // from a pack manifest: where the load is going
  picked?: { pallets: number; items: string }; // from a pack manifest: the order has been picked
};

// Labels the warehouse system might use, in order of preference. Matched without case or punctuation.
const LABELS: Record<Exclude<keyof Parsed, 'notes' | 'dispatch' | 'dest' | 'picked'>, string[]> = {
  ref: ['booking reference', 'customer order', 'customer order no', 'order no', 'order number', 'pack job no', 'pack job number', 'pack job', 'job no', 'booking ref', 'booking no', 'booking number', 'pick no', 'pick number', 'pick ref', 'order no', 'order number', 'sales order', 'so number', 'so no', 'po number', 'po no', 'customer po', 'consignment', 'connote', 'reference', 'ref', 'order', 'po', 'booking id', 'job no', 'job number'],
  customer: ['customer name', 'customer', 'consignee', 'deliver to', 'ship to', 'client', 'account', 'supplier'],
  carrier: ['carrier name', 'carrier', 'transport company', 'transporter', 'haulier', 'trucking company', 'transport'],
  date: ['pick date', 'pickup date', 'pack date', 'despatch date', 'ship date', 'required by', 'delivery date', 'due date', 'pick up date', 'collection date', 'booking date', 'dispatch date', 'load date', 'loading date', 'appointment date', 'date required', 'required date', 'date'],
  start: ['pick time', 'pickup time', 'pack time', 'despatch time', 'dispatch time', 'ship time', 'due time', 'pick up time', 'collection time', 'booking time', 'appointment time', 'load time', 'loading time', 'arrival time', 'time slot', 'timeslot', 'slot', 'time', 'eta'],
  pallets: ['number of pallets', 'no of pallets', 'pallet count', 'total pallets', 'pallets', 'pallet qty', 'plts', 'qty', 'quantity'],
  rego: ['truck rego', 'vehicle rego', 'registration', 'rego', 'truck', 'vehicle', 'trailer'],
  driver: ['driver name', 'driver'],
  door: ['dock door', 'dock', 'door', 'bay'],
};

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

function htmlToText(html: string) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(td|th)>\s*<(td|th)[^>]*>/gi, ': ')
    .replace(/<(br|\/p|\/div|\/tr|\/li|\/h\d)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&quot;/g, '"');
}

// "Label: value" (or "Label - value", or a table row turned into "Label: value") -> { label: value }
function pairs(text: string) {
  const out = new Map<string, string>();
  const lines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z][A-Za-z0-9 .#/()'&-]{0,40}?)\s*(?::|\s-\s|\t|=)\s*(.*)$/);
    if (!m) continue;
    const k = norm(m[1]);
    let v = m[2].trim();
    // "Label:" alone on a line, value on the next.
    if (!v && lines[i + 1] && !/:\s*/.test(lines[i + 1])) v = lines[i + 1];
    if (k && v && !out.has(k)) out.set(k, v);
  }
  return out;
}

function pick(map: Map<string, string>, names: string[]) {
  for (const n of names) {
    const v = map.get(n);
    if (v) return v;
  }
  return '';
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');

// Australian dates first: 18/12/2026, 18-12-26, 2026-12-18, 18 Dec 2026, Friday 18 December.
export function parseDate(s: string, today = todayISO()): string {
  const t = s.toLowerCase();
  let m = t.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;
  m = t.match(/(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    if (+m[2] >= 1 && +m[2] <= 12 && +m[1] >= 1 && +m[1] <= 31) return `${y}-${pad(+m[2])}-${pad(+m[1])}`;
  }
  m = t.match(/(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3})[a-z]*\.?,?\s*(\d{4})?/);
  if (m && MONTHS.includes(m[2])) {
    const mo = MONTHS.indexOf(m[2]) + 1;
    let y = m[3] ? +m[3] : +today.slice(0, 4);
    // No year given and the month is well behind today: it means next year.
    if (!m[3] && mo < +today.slice(5, 7) - 2) y++;
    return `${y}-${pad(mo)}-${pad(+m[1])}`;
  }
  m = t.match(/([a-z]{3})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*(\d{4})?/);
  if (m && MONTHS.includes(m[1])) return `${m[3] ?? today.slice(0, 4)}-${pad(MONTHS.indexOf(m[1]) + 1)}-${pad(+m[2])}`;
  if (/\btoday\b/.test(t)) return today;
  if (/\btomorrow\b/.test(t)) return new Date(Date.parse(today + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);
  return '';
}

// 10:30, 1030, 10.30am, 2pm, 14:00 - 15:00 (takes the first time) -> HH:MM
export function parseTime(s: string): string {
  const m = s.toLowerCase().match(/\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\b/g);
  if (!m) return '';
  for (const part of m) {
    const x = part.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
    if (!x) continue;
    let h = +x[1];
    const min = x[2] ? +x[2] : 0;
    const ap = x[3]?.[0];
    if (!x[2] && !ap) continue; // a bare number isn't a time
    if (ap === 'p' && h < 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
    if (h < 24 && min < 60) return `${pad(h)}:${pad(min)}`;
  }
  return '';
}

export function parseBookingEmail(subject: string, body: string, isHtml: boolean, today = todayISO()): Parsed {
  const text = isHtml ? htmlToText(body) : body;
  const map = pairs(text);
  const p: Parsed = { ref: '', customer: '', carrier: '', date: '', start: '', pallets: '', rego: '', driver: '', door: '', notes: '' };
  for (const k of Object.keys(LABELS) as (keyof typeof LABELS)[]) p[k] = pick(map, LABELS[k]).slice(0, 120);
  // A date and time in one field ("Pickup: 18/12/2026 10:30").
  const when = pick(map, ['pickup', 'pick up', 'collection', 'appointment', 'booked for', 'pickup date time', 'date time', 'date and time']);
  p.date = parseDate(p.date || when, today) || '';
  p.start = parseTime(p.start || when) || (p.date ? parseTime(pick(map, LABELS.date)) : '');
  p.pallets = (p.pallets.match(/\d+/) ?? [''])[0];
  p.door = p.door.slice(0, 20);
  // Nothing labelled as a reference: take a number from the subject ("Booking 12345 created").
  if (!p.ref) p.ref = (subject.match(/(?:#|no\.?|number|ref|order|booking|pick|po)\s*[:#]?\s*([A-Z0-9][A-Z0-9/-]{2,})/i) ?? [])[1] ?? '';
  if (!p.date) p.date = parseDate(subject, today);
  if (!p.start) p.start = parseTime(subject);
  p.notes = pick(map, ['notes', 'comments', 'special instructions', 'instructions', 'remarks']).slice(0, 300);
  return p;
}

// A spreadsheet attachment (the warehouse system sends "Pack Job details.XLS") -> "Label: value" lines.
// Handles both layouts: labels down the first column, or a header row with one or more data rows under it.
export function sheetToText(buf: Buffer): string {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const out: string[] = [];
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: false, defval: '' }) as unknown[][];
    const cells = rows.map((r) => r.map((c) => String(c ?? '').trim()));
    const filled = cells.filter((r) => r.some(Boolean));
    if (!filled.length) continue;
    // The header row: the first row with 3+ cells that are mostly words.
    const hi = cells.findIndex((r) => r.filter(Boolean).length >= 3 && r.filter((c) => /^[A-Za-z][A-Za-z0-9 .#/()'&_-]*$/.test(c)).length >= r.filter(Boolean).length * 0.7);
    const under = hi >= 0 ? cells.slice(hi + 1).filter((r) => r.some(Boolean)) : [];
    if (hi >= 0 && under.length) {
      const head = cells[hi];
      // Lines above the header ("Pack Job: 12345") still count.
      for (const r of cells.slice(0, hi)) { const v = r.filter(Boolean); if (v.length >= 2) out.push(`${v[0].replace(/:$/, '')}: ${v.slice(1).join(' ')}`); else if (v.length === 1) out.push(v[0]); }
      // First data row gives the fields; number columns that look like pallets are added up across rows.
      head.forEach((h, i) => { if (h && under[0][i]) out.push(`${h}: ${under[0][i]}`); });
      head.forEach((h, i) => {
        if (!/pallet|plt/i.test(h) || under.length < 2) return;
        const total = under.reduce((n, r) => n + (Number(r[i]) || 0), 0);
        if (total) out.push(`Total pallets: ${total}`);
      });
      if (under.length > 1) out.push(`Lines: ${under.length}`);
    } else {
      for (const r of filled) { const v = r.filter(Boolean); out.push(v.length >= 2 ? `${v[0].replace(/:$/, '')}: ${v.slice(1).join(' ')}` : v[0]); }
    }
  }
  return out.join('\n');
}

// Not a readable spreadsheet: carry on with the email text.
function safeText(buf: Buffer) {
  try {
    return sheetToText(buf);
  } catch {
    return '';
  }
}

// The .wms "Pack Job details" layout: Tenant | Order Slip # | Order Date | ItemCode | ItemName | Quantity | Delivery Address | Carrier | Carrier Service,
// one row per item. Each Order Slip # becomes one Load booking. Returns [] for any other layout.
export function wmsOrders(buf: Buffer, today = todayISO()): Parsed[] {
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const out: Parsed[] = [];
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: true, defval: '' }) as unknown[][];
    const hi = rows.findIndex((r) => r.some((c) => /order\s*slip/i.test(String(c))));
    if (hi < 0) continue;
    const head = rows[hi].map((c) => norm(String(c)));
    const col = (...n: string[]) => head.findIndex((h) => n.includes(h));
    const C = { tenant: col('tenant', 'customer'), slip: col('order slip', 'order slip no', 'order slip number'), date: col('order date', 'pick date', 'despatch date', 'dispatch date'), code: col('itemcode', 'item code'), item: col('itemname', 'item name', 'description'), qty: col('quantity', 'qty'), addr: col('delivery address', 'address'), carrier: col('carrier'), service: col('carrier service') };
    const cell = (r: unknown[], i: number) => {
      if (i < 0) return '';
      const v = r[i];
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      const t = String(v ?? '').replace(/\s+/g, ' ').trim();
      return /^null$/i.test(t) ? '' : t;
    };
    const by = new Map<string, unknown[][]>();
    for (const r of rows.slice(hi + 1)) {
      const slip = cell(r, C.slip);
      if (!slip) continue;
      by.set(slip, [...(by.get(slip) ?? []), r]);
    }
    for (const [slip, rs] of by) {
      const r0 = rs[0];
      const d = cell(r0, C.date);
      const items = rs.filter((r) => cell(r, C.item) || cell(r, C.qty)).map((r) => `${cell(r, C.qty) ? cell(r, C.qty) + ' x ' : ''}${cell(r, C.item) || cell(r, C.code)}`);
      const service = cell(r0, C.service);
      const notes = [cell(r0, C.addr) && 'Deliver to: ' + cell(r0, C.addr), service && 'Carrier service: ' + service, items.length ? 'Items: ' + items.join('; ') : ''].filter(Boolean).join('\n');
      out.push({ ref: slip.slice(0, 60), customer: cell(r0, C.tenant).slice(0, 120), carrier: cell(r0, C.carrier).slice(0, 120), date: /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : parseDate(d, today), start: '', pallets: '', rego: '', driver: '', door: '', notes: notes.slice(0, 1000) });
    }
  }
  return out;
}

// The .wms "Pack Manifest With Source ULDs" layout (sent once an order is picked):
// Packslip Number | Customer | Destination | Item Code | Item Name | Quantity | ULD | Batch | Serial, one row per pallet (ULD).
export function wmsManifest(buf: Buffer): Parsed[] {
  const wb = XLSX.read(buf, { type: 'buffer' });
  const out: Parsed[] = [];
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name], { header: 1, raw: false, defval: '' }) as unknown[][];
    const hi = rows.findIndex((r) => r.some((c) => /pack\s*slip/i.test(String(c))));
    if (hi < 0) continue;
    const head = rows[hi].map((c) => norm(String(c)));
    const col = (...n: string[]) => head.findIndex((h) => n.includes(h));
    const C = { slip: col('packslip number', 'pack slip number', 'packslip', 'pack slip', 'packslip no'), cust: col('customer'), dest: col('destination', 'delivery address'), item: col('item name', 'itemname'), code: col('item code', 'itemcode'), qty: col('quantity', 'qty'), uld: col('uld', 'sscc', 'pallet id') };
    const cell = (r: unknown[], i: number) => (i < 0 ? '' : String(r[i] ?? '').replace(/^'/, '').replace(/\s+/g, ' ').trim());
    const by = new Map<string, unknown[][]>();
    for (const r of rows.slice(hi + 1)) {
      const slip = cell(r, C.slip);
      if (slip) by.set(slip, [...(by.get(slip) ?? []), r]);
    }
    for (const [slip, rs] of by) {
      const ulds = new Set(rs.map((r) => cell(r, C.uld)).filter(Boolean));
      const pallets = ulds.size || rs.length;
      const qty = new Map<string, number>();
      for (const r of rs) {
        const k = cell(r, C.item) || cell(r, C.code);
        if (k) qty.set(k, (qty.get(k) ?? 0) + (Number(cell(r, C.qty)) || 0));
      }
      const items = [...qty].map(([k, n]) => `${n ? n + ' x ' : ''}${k}`).join('; ');
      const r0 = rs[0];
      const dest = cell(r0, C.dest);
      out.push({ ref: slip.slice(0, 60), customer: cell(r0, C.cust).split(' - ')[0].slice(0, 120), carrier: '', date: '', start: '', pallets: String(pallets), rego: '', driver: '', door: '', notes: items ? ('Items: ' + items).slice(0, 1000) : '', dest: dest.slice(0, 200), picked: { pallets, items: items.slice(0, 500) } });
    }
  }
  return out;
}

export const sheetsToOrders = (bufs: Buffer[], today = todayISO()) =>
  bufs.flatMap((b) => {
    try {
      const m = wmsManifest(b);
      return (m.length ? m : wmsOrders(b, today)).map((p) => ({ ...p, dispatch: dispatchOf(p.ref, p.date || today) }));
    } catch {
      return [];
    }
  });

// ---------------- Turning it into a booking ----------------

const idFor = (messageId: string) => 'm' + crypto.createHash('sha256').update(messageId).digest('base64url').slice(0, 22);
const DONE = ['Completed', 'Cancelled', 'No-show'];
const matchName = (list: unknown, v: string) => (Array.isArray(list) ? (list as string[]).find((x) => norm(String(x)) === norm(v)) : undefined) ?? v;

// .wms order numbers end with the dispatch date, the day the load is delivered ("13791773 30-12", "return 1 21-12-26").
// The office often types just the PO.
// -> the numbers in it (5+ characters, "PO" in front ignored) and that day as MM-DD ('' if there isn't one), with its year if given.
export function refParts(v: unknown) {
  let s = String(v ?? '').toUpperCase().trim();
  let day = '';
  let year = '';
  const m = s.match(/^(.*?)[\s_-]+(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{4}|\d{2}))?$/);
  if (m && +m[2] >= 1 && +m[2] <= 31 && +m[3] >= 1 && +m[3] <= 12) {
    s = m[1];
    day = `${pad(+m[3])}-${pad(+m[2])}`;
    if (m[4]) year = m[4].length === 2 ? '20' + m[4] : m[4];
  }
  const nums = [...new Set(s.split(/[^A-Z0-9]+/).map((t) => t.replace(/^PO(?=\d)/, '')).filter((t) => t.length >= 5 && /\d/.test(t)))].sort();
  return { nums, day, year };
}

// The dispatch date on the end of an order number. No year given: the one that puts it closest to `near`.
export function dispatchOf(ref: string, near: string): string {
  const { day, year } = refParts(ref);
  if (!day) return '';
  const real = (d: string) => { const t = Date.parse(d + 'T00:00:00Z'); return !Number.isNaN(t) && new Date(t).toISOString().slice(0, 10) === d; };
  const y = +near.slice(0, 4);
  const away = (d: string) => Math.abs(Date.parse(d) - Date.parse(near));
  return (year ? [year] : [y - 1, y, y + 1]).map((n) => `${n}-${day}`).filter(real).sort((a, b) => away(a) - away(b))[0] ?? '';
}

// The booking a warehouse order belongs to. The .wms order number it came from (or was matched to) wins, even if the
// office has since shortened the PO, then the same reference. Otherwise a Load with the same PO that isn't another order's.
// One PO can be several loads, so when it isn't clear which (another dispatch date, two that fit equally, only some of
// the numbers) nothing is merged: they come back in `maybe`.
// Every .wms order number a booking has: its own, and those of bookings joined into it (lib/dock-merge.ts).
export const wmsRefs = (a: Doc) => [a.wmsref, ...(Array.isArray(a.wmsalso) ? a.wmsalso : [])].filter(Boolean).map(String);
export function findBooking(appts: Doc[], ref: string, dispatch = ''): { same?: Doc; maybe: Doc[] } {
  const n = norm(ref);
  if (!n) return { maybe: [] };
  // .wms orders are for goods going out, so never the unload that brought cross-dock goods in, even with the same PO.
  const open = appts.filter((a) => !DONE.includes(String(a.status)) && a.task !== XD_UNLOAD);
  const exact = open.find((a) => wmsRefs(a).some((v) => norm(v) === n)) ?? open.find((a) => norm(String(a.ref ?? '')) === n);
  if (exact) return { same: exact, maybe: [] };
  const w = refParts(ref);
  // The truck can be loaded and gone before the warehouse's last email for it comes, so a Completed booking counts too, but
  // only by the whole order number, for the same dispatch date and year. An order number with no date on it has to be one
  // .wms gave that booking, and more than a name like "Return 2", which is used again.
  const gone = appts
    .filter((a) => a.status === 'Completed' && a.task === 'Load')
    .filter((a) => {
      const byWms = wmsRefs(a).some((v) => norm(v) === n);
      if (!w.day) return byWms && w.nums.length > 0;
      return (byWms || norm(String(a.ref ?? '')) === n) && (!dispatch || dispatchOf(ref, String(a.date || a.dispatch || dispatch)) === dispatch);
    })
    .sort((a, b) => Number(a.no) - Number(b.no))[0];
  if (gone) return { same: gone, maybe: [] };
  const maybe = open.filter((a) => a.task === 'Load' && refParts(a.ref).nums.some((x) => w.nums.includes(x)));
  const day = (a: Doc) => refParts(a.wmsref).day || String(a.dispatch ?? '').slice(5) || refParts(a.ref).day;
  const free = maybe.filter((a) => {
    // Already another order's booking. The same order can come with its date in one email and without it in the other.
    if (a.wmsref && (refParts(a.wmsref).nums.join() !== w.nums.join() || (!w.day && !refParts(a.wmsref).day))) return false;
    if (refParts(a.ref).nums.join() !== w.nums.join()) return false;
    if (w.day && day(a) && day(a) !== w.day) return false;
    return !dispatch || !!day(a) || String(a.date ?? '') <= dispatch; // can't be loaded after it's delivered
  });
  // Several fit: the one with this dispatch date, else the one loading that day.
  for (const fits of [free.filter((a) => !!w.day && day(a) === w.day), free.filter((a) => !!dispatch && a.date === dispatch), free]) {
    if (fits.length === 1) return { same: fits[0], maybe: [] };
    if (fits.length) break;
  }
  // Still nothing, but one booking has just this PO, no dispatch date, and a loading date after this order's dispatch date:
  // it was put in for the wrong day. Not when another booking, finished ones too, could be the one meant.
  if (!free.length && w.nums.length && dispatch) {
    const po = appts.filter((a) => a.task === 'Load' && !['Cancelled', 'No-show'].includes(String(a.status)) && refParts(a.ref).nums.join() === w.nums.join());
    const [a] = po;
    const days = a ? (Date.parse(String(a.date)) - Date.parse(dispatch)) / 864e5 : NaN;
    if (po.length === 1 && maybe.includes(a) && !day(a) && days > 0 && days <= 7 && (!a.wmsref || refParts(a.wmsref).nums.join() === w.nums.join())) return { same: a, maybe: [] };
  }
  return { maybe };
}
const dmy = (v: unknown) => String(v ?? '').split('-').reverse().join('/');
const fromEmail = (a: Doc) => (a.source as { kind?: string } | undefined)?.kind === 'email';

export type Mail = { id: string; internetMessageId?: string; subject?: string; receivedDateTime: string; hasAttachments?: boolean; from?: { emailAddress?: { address?: string; name?: string } }; body?: { contentType?: string; content?: string }; sheetText?: string; orders?: Parsed[] };
export type Booked = { result: string; booking?: number; ref?: string };

// ---------------- Pick started ----------------

// The .wms "Pick Started" email has no attachment, just a line of text:
//   Subject: ".wms Pick Started 13793846 29-12"
//   Body:    "13793846 29-12 this packjob has started picking by Sam Picker"
// The order number is the same one the Pack Job and Pack Manifest emails use.
export type PickStarted = { ref: string; by: string };
export function parsePickStarted(subject: string, body: string): PickStarted | null {
  const text = htmlToText(body).replace(/\s+/g, ' ').trim();
  if (!/pick(ing)? started/i.test(subject) && !/packjob has started picking/i.test(text)) return null;
  const ref = subject.match(/pick(?:ing)? started\W+(.+)$/i)?.[1] ?? text.match(/(?:^|\s)([A-Z0-9/-]+(?: \d{1,2}[-/.]\d{1,2}(?:[-/.]\d{2,4})?)?) this packjob has started picking/i)?.[1] ?? '';
  const by = text.match(/started picking by (.{2,60}?)\s*(?:This message\b|[.\n]|$)/i)?.[1] ?? '';
  return { ref: ref.trim().slice(0, 60), by: by.trim() };
}

// Marks "Pick started" on the booking for that order. Never makes a booking, and never takes one back from picked or loading.
async function markPickStarted(m: Mail, ps: PickStarted, today: string): Promise<Booked> {
  const ref = ps.ref;
  if (!ref) return { result: 'pick started, but the email has no order number' };
  const store = dockStore();
  const { same, maybe } = findBooking((await store.all()).appts, ref, dispatchOf(ref, today));
  if (!same) return { result: maybe.length ? `pick started, but it isn't clear which booking it's for: ${maybe.map((a) => a.no).join(', ')}` : 'pick started, but no open booking has this order', ref };
  const booking = Number(same.no);
  if (same.status === 'Completed') return { result: `no change to booking ${same.no}, already completed`, booking, ref };
  if (same.picked) return { result: `no change to booking ${same.no}, already picked`, booking, ref };
  if (same.status === 'In Progress') return { result: `no change to booking ${same.no}, already loading`, booking, ref };
  if (same.pickStarted) return { result: `no change to booking ${same.no}, pick already started`, booking, ref };
  // The history gets the time it was read, like Pick Released and Picked, so emails read together stay in order.
  const t = Date.parse(m.receivedDateTime) || Date.now();
  const by = ps.by ? ` by ${ps.by}` : '';
  await store.put('appts', same.id, { ...same, pickStarted: { t, by: ps.by }, history: [...((same.history as unknown[]) ?? []), { t: Date.now(), what: `Pick started${by} (.wms)`, by: WHO }] });
  return { result: `booking ${same.no} marked pick started${by}`, booking, ref };
}

// One email can carry several orders (the .wms attachment has a row per item, maybe across orders).
export async function bookFromEmail(m: Mail, today = todayISO()): Promise<Booked[]> {
  const subject = m.subject ?? '';
  const ps = m.orders?.length ? null : parsePickStarted(subject, m.body?.content ?? '');
  if (ps) return [await markPickStarted(m, ps, today)];
  let orders = m.orders ?? [];
  if (!orders.length) {
    const html = m.body?.contentType === 'html';
    // An attachment's details come first, so they win over anything in the email text.
    const body = m.sheetText ? m.sheetText + '\n' + (html ? htmlToText(m.body?.content ?? '') : m.body?.content ?? '') : m.body?.content ?? '';
    orders = [parseBookingEmail(subject, body, html && !m.sheetText, today)];
  }
  const out: Booked[] = [];
  for (const p of orders) out.push({ ...(await bookOne(m, p, orders.length > 1, today)), ref: p.ref });
  return out;
}

async function bookOne(m: Mail, p: Parsed, many: boolean, today: string): Promise<Booked> {
  const subject = m.subject ?? '';
  const store = dockStore();
  const id = idFor((m.internetMessageId || m.id) + (many ? '|' + p.ref : ''));
  const had = await store.get('appts', id);
  if (had) return { result: 'already booked', booking: Number(had.no) || undefined };
  const { appts, docks, lists } = await store.all();
  const now = Date.now();
  const from = m.from?.emailAddress?.address ?? '';

  // Already booked (by the office, or the warehouse sent a change): update that booking instead.
  const { same, maybe } = findBooking(appts, p.ref, p.dispatch);
  const finished = same?.status === 'Completed'; // stays Completed, and what was recorded when it was loaded stays too
  const bay = p.door ? docks.find((d) => norm(String(d.name)) === norm(p.door) || norm(String(d.name)).replace(/^(bay|dock|door) /, '') === norm(p.door).replace(/^(bay|dock|door) /, '')) : undefined;
  const fill: Record<string, unknown> = {};
  // The .wms Order Date is only the day the order was raised. When the order number gives the dispatch date, a new booking
  // starts with that as its loading date too, and a booking that's already there keeps the loading date it has.
  if (p.dispatch) {
    if (!same?.dispatch) fill.dispatch = p.dispatch;
    if (!same?.date) fill.date = p.dispatch;
  } else if (p.date) fill.date = p.date;
  if (p.start) fill.start = p.start;
  if (p.pallets) fill.pallets = p.pallets;
  if (p.carrier) fill.carrier = matchName(lists?.carriers, p.carrier);
  if (p.customer) fill.supplier = matchName(lists?.suppliers, p.customer);
  if (p.rego) fill.rego = p.rego.toUpperCase();
  if (p.driver) fill.driver = p.driver;
  if (bay) fill.door = bay.id;
  // Booked for a day after the order goes out: it moves to the day it goes out, unless the truck is already here.
  const move: Record<string, unknown> = {};
  let moved = '';
  if (same && !finished && p.dispatch && !same.dispatch && String(same.date ?? '') > p.dispatch && !(same.steps as { arrived?: unknown } | undefined)?.arrived) {
    move.date = p.dispatch;
    moved = `; loading date changed from ${dmy(same.date)} to ${dmy(p.dispatch)}, the day the order goes out`;
    const at = (a: Doc) => { const [h, m] = String(a.start).split(':').map(Number); return h * 60 + m; };
    const len = (a: Doc) => Number(a.duration) || 60;
    // The operator already has a truck at that time on the new day: the office picks again.
    if (same.door && same.start && appts.some((a) => a.id !== same.id && a.door === same.door && a.date === p.dispatch && a.start && !['Cancelled', 'No-show'].includes(String(a.status)) && at(a) < at(same) + len(same) && at(a) + len(a) > at(same))) {
      move.door = '';
      moved += ', and taken off its operator, who is busy then';
    }
  }

  if (p.picked) {
    const t = Date.parse(m.receivedDateTime) || now;
    const what = `Picked: ${p.picked.pallets} pallet${p.picked.pallets === 1 ? '' : 's'} ${finished ? 'on the pack manifest, which came after the job was completed' : 'ready to load (pack manifest)'}${moved}`;
    if (same) {
      if (same.picked) return { result: `booking ${same.no} was already marked picked`, booking: Number(same.no) };
      await store.put('appts', same.id, { ...same, ...move, wmsref: same.wmsref || p.ref, dispatch: same.dispatch || p.dispatch || '', dest: same.dest || p.dest || '', pallets: finished && Number(same.pallets) ? same.pallets : String(p.picked.pallets), picked: { t, pallets: p.picked.pallets, items: p.picked.items }, history: [...((same.history as unknown[]) ?? []), { t: now, what, by: WHO }] });
      return { result: `booking ${same.no} marked picked, ${p.picked.pallets} pallets`, booking: Number(same.no) };
    }
  }

  // A booking the office made, or a finished one: what's on it stays, the email only fills in what's blank.
  if (same && (finished || !fromEmail(same))) {
    const blank = (k: string) => !String(same[k] ?? '').trim() || (k === 'pallets' && !Number(same[k]));
    const add = Object.fromEntries(Object.entries(fill).filter(([k]) => blank(k)));
    const kept = Object.entries(fill).filter(([k, v]) => !blank(k) && String(same[k]) !== String(v));
    const first = !same.wmsref;
    const oldNotes = String(same.notes ?? '');
    if (first && p.notes && !oldNotes.includes(p.notes)) add.notes = [oldNotes, p.notes].filter(Boolean).join('\n');
    const said = kept.map(([k, v]) => `${k} (email says ${k === 'door' ? p.door : v})`).join(', ');
    const what = [`${first ? 'Matched to' : 'Updated from'} warehouse email "${subject.slice(0, 80)}" (order ${p.ref})`, Object.keys(add).length ? `added ${Object.keys(add).join(', ')}` : '', said ? `kept ${said}` : ''].filter(Boolean).join('; ') + moved;
    const history = (same.history as { what?: string }[]) ?? [];
    // Reading the same email again adds nothing.
    if (!first && !Object.keys(add).length && (!said || history.some((h) => String(h.what ?? '').endsWith(`kept ${said}`)))) return { result: `no change to booking ${same.no}`, booking: Number(same.no) };
    await store.put('appts', same.id, { ...same, ...add, ...move, wmsref: same.wmsref || p.ref, history: [...history, { t: now, what, by: WHO }] });
    return { result: `${first ? 'matched to' : 'updated'} booking ${same.no}${said ? `, kept ${said}` : ''}`, booking: Number(same.no) };
  }

  if (same) {
    const changed = Object.entries(fill).filter(([k, v]) => String(same[k] ?? '') !== String(v)).map(([k]) => k);
    if (!changed.length) return { result: `no change to booking ${same.no}`, booking: Number(same.no) };
    const next: Doc = { ...same, ...fill, ...move, history: [...((same.history as unknown[]) ?? []), { t: now, what: `Updated from warehouse email: ${changed.join(', ')} ("${subject.slice(0, 80)}")${moved}`, by: WHO }] };
    await store.put('appts', same.id, next);
    return { result: `updated booking ${same.no} (${changed.join(', ')})`, booking: Number(same.no) };
  }

  const no = Math.max(300, ...appts.map((a) => Number(a.no) || 0)) + 1;
  const missing = [!p.ref && 'reference', p.dispatch ? 'loading date' : !p.date && 'date', !p.start && 'time'].filter(Boolean);
  const twin = maybe.length ? `Same PO as booking ${maybe.map((a) => a.no).join(', ')}: check it isn't the same load.` : '';
  const notes = [p.notes, twin, missing.length ? `Check this booking: the warehouse email didn't give the ${missing.join(', ')}.` : '', p.picked ? 'Made from the pack manifest (no Pack Job email was found for this order).' : ''].filter(Boolean).join('\n');
  const appt: Doc = {
    id,
    no,
    ref: p.ref,
    wmsref: p.ref, // stays when the office edits the PO, so the next email for this order still finds it
    created: now,
    task: 'Load',
    carrier: '',
    supplier: '',
    dest: p.dest ?? '',
    pallets: '',
    ptype: 'CHEP',
    date: today,
    start: '',
    duration: 60,
    door: '',
    driver: '',
    phone: '',
    rego: '',
    trailer: '',
    notes,
    // Arrives as a request so a supervisor approves it (and sets the time and bay) in the approval pop-up.
    status: 'Requested',
    req: { by: WHO, t: now },
    steps: {},
    docs: [],
    pod: null,
    source: { kind: 'email', from, subject: subject.slice(0, 200), received: m.receivedDateTime },
    ...fill,
    history: [{ t: now, what: `Booking created from warehouse email "${subject.slice(0, 80)}"${from ? ' from ' + from : ''}`, by: WHO }],
  };
  if (p.picked) {
    appt.picked = { t: Date.parse(m.receivedDateTime) || now, pallets: p.picked.pallets, items: p.picked.items };
    (appt.history as unknown[]).push({ t: now, what: `Picked: ${p.picked.pallets} pallets ready to load (pack manifest)`, by: WHO });
  }
  await store.put('appts', id, appt);
  return { result: (p.picked ? 'sent for supervisor approval, marked picked' : 'sent for supervisor approval') + (missing.length ? `, needs checking (no ${missing.join(', ')})` : '') + (twin ? `. ${twin}` : ''), booking: no };
}

// ---------------- Reading the mailbox ----------------

// Why an email is left alone ('' = book it).
function skipReason(m: Mail, s: MailSettings) {
  const f = (m.from?.emailAddress?.address ?? '').toLowerCase();
  if (s.from && !s.from.toLowerCase().split(/[,;\s]+/).filter(Boolean).some((x) => f === x || f.endsWith(x.startsWith('@') ? x : '@' + x))) return `skipped: sent by ${f || 'unknown'}, not ${s.from} (clear "Only emails from" to read it)`;
  // "Pick Started" emails from the warehouse are always read, whatever the subject setting says.
  if (s.subject && !norm(m.subject ?? '').includes(norm(s.subject)) && !(s.from && /pick(ing)? started/i.test(m.subject ?? ''))) return `skipped: subject doesn't contain "${s.subject}"`;
  return '';
}

// The spreadsheet attachments of one email, as text.
async function readSheets(mailbox: string, id: string) {
  const r = (await graphGet(`users/${encodeURIComponent(mailbox)}/messages/${encodeURIComponent(id)}/attachments`)) as { value?: { name?: string; contentBytes?: string; size?: number }[] };
  return (r.value ?? []).filter((a) => a.contentBytes && /\.(xls|xlsx|csv)$/i.test(a.name ?? '') && (a.size ?? 0) < 5e6).map((a) => Buffer.from(a.contentBytes!, 'base64'));
}

// "a@x.com, b@y.com; c@z.com" -> list, or null if any doesn't look like an address. At most 10.
export function addresses(s: string): string[] | null {
  const list = [...new Set(s.split(/[,;\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];
  if (list.length > 10 || list.some((x) => !/^[^@\s<>"]+@[^@\s<>"]+\.[a-z]{2,}$/.test(x))) return null;
  return list;
}

// The Gmail address PDFs are emailed from, or '' if sending isn't set up.
export const canSend = (mailbox: string) => (hasGmail() ? gmailSender(mailbox) : '');

// How this mailbox is read, and whether that's set up.
export const mailReader = (mailbox: string) => (isGmail(mailbox) ? { kind: 'gmail' as const, ready: hasGmail() } : { kind: 'microsoft' as const, ready: hasGraph() });

// Hands over the emails in the inbox since `since`, oldest first, until `each` says stop.
async function inbox(mailbox: string, since: string, each: EachMail, w: Watch) {
  if (isGmail(mailbox)) return gmailMessages(mailbox, since, each, w);
  await w.at?.('listing the emails');
  const q = new URLSearchParams({
    $filter: `receivedDateTime ge ${since}`,
    $orderby: 'receivedDateTime asc',
    $select: 'id,internetMessageId,subject,from,receivedDateTime,body,hasAttachments',
    $top: '50',
  });
  const r = (await graphGet(`users/${encodeURIComponent(mailbox)}/mailFolders/inbox/messages?${q}`)) as { value?: Mail[] };
  for (const m of r.value ?? []) {
    if (!(await each(m, async () => ({ body: m.body, hasAttachments: m.hasAttachments, sheets: m.hasAttachments ? await readSheets(mailbox, m.id) : [] })))) break;
  }
}

// Read the last `days` days of the inbox again (emails already booked are listed with their booking, not booked twice).
export async function rereadMailbox(store: Store, days = 3) {
  const status = await getMailStatus(store);
  // Forget which emails were read, so each one is listed again: an email already booked shows its booking and isn't booked twice.
  const from = new Date(Date.now() - days * 864e5).toISOString();
  // Never forward: emails not read yet, from before then, are still to come.
  await store.setSetting(STATUS_KEY, { ...status, seenUpTo: status.seenUpTo && status.seenUpTo < from ? status.seenUpTo : from, done: [], recent: [] });
  await rereadNestle(store, from);
  return checkMailbox(store, true);
}

// Reads new emails for up to `budget`. How far it got is saved as it goes, so if there's too much for one check, or the
// server stops it, the next one carries on from there.
// force: 'timer' is the 5-minute one, true is a person pressing the button.
export async function checkMailbox(store: Store, force: boolean | 'timer' = false, budget = BUDGET_MS, hard = HARD_MS): Promise<MailStatus | null> {
  const began = Date.now();
  const until = began + budget;
  const s = await getMailSettings(store);
  if (!s.on || !s.mailbox || !mailReader(s.mailbox).ready) return null;
  const status = await getMailStatus(store);
  if (!force && status.lastTry && Date.now() - Date.parse(status.lastTry) < EVERY_MS) return null;
  if (force !== true && status.nextTry && Date.now() < Date.parse(status.nextTry)) return null;
  if (await mailBusy(store)) return null;
  const now = new Date().toISOString();
  await store.setSetting(STATUS_KEY, { ...status, lastTry: now });
  // First run: only emails from the last day, so turning it on doesn't book a backlog.
  let seenUpTo = status.seenUpTo ?? new Date(Date.now() - 864e5).toISOString();
  let recent = [...(status.recent ?? [])];
  const done = new Set(status.done ?? []);
  let opening = status.opening;
  let more = false;
  let warn: string | undefined;
  let over = false; // cut off: whatever is still running saves nothing more
  let booked = false; // the booking emails are all read
  const cut = new AbortController();
  let step = 'starting';
  let stepAt = began;
  // Saved before each step, so it's known even if the server stops everything.
  const at = async (s: string) => {
    if (over) throw new Error('Stopped');
    step = s;
    stepAt = Date.now();
    await store.setSetting(STEP_KEY, { s, t: new Date().toISOString() });
  };
  const keep: NonNullable<Watch['keep']> = {};
  const w: Watch = { at, signal: cut.signal, keep };
  const save = async (x: Partial<MailStatus>) => {
    if (over) throw new Error('Stopped');
    return write(x);
  };
  const write = async (x: Partial<MailStatus>) => {
    const next: MailStatus = { lastTry: now, lastOk: status.lastOk, ok: status.ok, error: status.error, fails: status.fails, nextTry: status.nextTry, seenUpTo, recent: recent.slice(0, 15), done: [...done].slice(-300), opening, warn, ...x };
    await store.setSetting(STATUS_KEY, next);
    return next;
  };
  // Nestle's paperwork, whoever it's from. If that goes wrong the booking emails still go ahead.
  const isNestle = new Set<string>();
  const paperwork = async () => {
    if (Date.now() >= until) return void (more = true);
    const nestle = await checkNestle(store, s.mailbox, undefined, until, { ...w, at: (x) => at('Nestle paperwork: ' + x) }).catch((e) => {
      console.error('[nestle email]', e);
      warn = `Nestle paperwork couldn't be read (${step.replace('Nestle paperwork: ', '')}): ${(e instanceof Error ? e.message : String(e)).slice(0, 120)}`;
      return [];
    });
    if (over) throw new Error('Stopped');
    for (const n of nestle) isNestle.add(n.k);
    // In place of any "skipped" line the same email got before.
    recent = [...nestle.map((n) => ({ ...n })).reverse(), ...recent.filter((r) => !(r.k && isNestle.has(r.k) && /^skipped/.test(r.result)))];
  };
  const fine = { fails: 0, nextTry: undefined };
  const run = async () => {
    // Booking emails first, so paperwork can't hold them up. With no "Only emails from" set, any email could be a booking,
    // so the paperwork is picked out before that.
    if (!s.from) await paperwork();
    await inbox(s.mailbox, seenUpTo, async (m, open) => {
      const key = m.internetMessageId || m.id;
      const read = () => {
        if (m.receivedDateTime > seenUpTo) seenUpTo = m.receivedDateTime;
        return true;
      };
      if (done.has(key)) return read();
      if (isNestle.has(key)) {
        done.add(key); // listed already, and never a booking of its own
        return read();
      }
      const skip = skipReason(m, s);
      if (skip) {
        // Shown once, so the office can see why an email in the inbox didn't become a booking.
        if (!recent.some((r) => r.k === key)) recent.unshift({ t: m.receivedDateTime, subject: (m.subject ?? '').slice(0, 120), result: skip, k: key });
        return read();
      }
      if (Date.now() >= until) {
        more = true;
        return false;
      }
      // Saved before it's opened: everything up to here is done, and one that can't be opened is only tried a few times.
      opening = { k: key, n: opening?.k === key ? opening.n + 1 : 1 };
      await save({});
      const line = { t: m.receivedDateTime, subject: (m.subject ?? '').slice(0, 120) };
      if (opening.n > TRIES) recent.unshift({ ...line, result: `failed: this email couldn't be opened after ${TRIES} tries. Save its attachment and add it below.`, k: key });
      else {
        const name = `"${line.subject.slice(0, 60)}"`;
        await at(`opening ${name}`);
        const { sheets, ...rest } = await open(); // if this fails the check stops here, and the next one tries it again
        Object.assign(m, rest);
        await at(`saving the booking from ${name}`);
        try {
          m.sheetText = sheets.map((b) => safeText(b)).join('\n');
          if (m.hasAttachments) m.orders = sheetsToOrders(sheets);
          for (const out of await bookFromEmail(m))
            // "already booked" happens when two checks run at once (two screens open): still list it, once.
            if (out.result !== 'already booked' || !recent.some((r) => r.k === key)) recent.unshift({ ...line, subject: line.subject + (out.ref ? ` (order ${out.ref})` : ''), result: out.result, booking: out.booking, k: key });
        } catch (e) {
          recent.unshift({ ...line, result: 'failed: ' + (e instanceof Error ? e.message : String(e)).slice(0, 160) });
        }
      }
      done.add(key);
      opening = undefined;
      return read();
    }, w);
    booked = true;
    if (s.from) {
      await save({ lastOk: now, ok: true, error: undefined, ...fine, more });
      await paperwork();
    }
    await at('saving how far it got');
    return save({ lastOk: now, ok: true, error: undefined, ...fine, more });
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, no) => {
    timer = setTimeout(() => {
      over = true;
      no(new Error(`Stopped after ${Math.round((Date.now() - began) / 1e3)} seconds, stuck at: ${step} (${Math.round((Date.now() - stepAt) / 1e3)} seconds on that).`));
      cut.abort();
    }, hard);
  });
  const going = run();
  going.catch(() => {}); // cut off: nobody is waiting for it any more
  try {
    return await Promise.race([going, late]);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const said = over ? msg : `${msg} (while ${step})`;
    console.error('[dock mail]', said);
    over = true;
    // Only the paperwork was held up: the booking emails did get read.
    if (booked) return await write({ lastOk: now, ok: true, error: undefined, ...fine, warn: said });
    const fails = (status.fails ?? 0) + 1;
    return await write({ ok: false, error: said, fails, nextTry: new Date(Date.now() + waitMins(fails) * 60e3 - 20e3).toISOString() });
  } finally {
    clearTimeout(timer);
    await signOut(keep.client);
    await store.setSetting(STEP_KEY, { s: '', t: new Date().toISOString() });
  }
}
