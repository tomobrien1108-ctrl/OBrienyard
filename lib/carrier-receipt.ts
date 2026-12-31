import 'server-only';
import { PDFDocument, StandardFonts, rgb, type PDFFont } from 'pdf-lib';
import { bookingRows, longDay } from './day-report';
import { dockStore, type Doc } from './dock';
import type { ExportDef } from './dock-exports';
import { addresses } from './dock-mail';
import type { Outgoing } from './gmail';
import { LOGO_PNG } from './logo-png';
import { siteAddress } from './site';
import { getStore } from './store';

// The receipt emailed to a carrier when their truck has been loaded or unloaded, with a PDF attached.
// Off until a Super user turns a carrier on (Settings > Carrier receipts). It goes through the file exports' queue
// (lib/dock-notify.ts), which is what makes sure a finished job is only ever emailed once.

export const RECEIPT = 'receipt'; // the rule's id in that queue

export type ReceiptSettings = {
  carriers: string[]; // turned on
  name: string;
  phone: string;
  email: string;
  abn: string;
  loaded: string; // the disclaimers
  unloaded: string;
};
export const RECEIPT_DEFAULTS: ReceiptSettings = {
  carriers: [],
  // From obrienlogistics.com.au (contact details and privacy policy).
  name: "O'Brien Transport Services Pty Ltd, trading as O'Brien Logistics",
  phone: '02 6051 2000',
  email: 'operations@obrientransport.com.au',
  abn: '29 002 905 722',
  loaded: 'The goods listed were loaded onto the vehicle shown. The driver is responsible for checking that the load is restrained and within legal weight limits before leaving the site.',
  unloaded: 'The goods listed were unloaded from the vehicle shown. The contents of the pallets were not checked. Shortages or damage found later will be reported separately.',
};

const KEY = 'dock_receipts';
export const getReceipts = async (): Promise<ReceiptSettings> => ({ ...RECEIPT_DEFAULTS, ...((await getStore().getSetting<Partial<ReceiptSettings>>(KEY)) ?? {}) });
export const setReceipts = (s: ReceiptSettings) => getStore().setSetting(KEY, s);

// As a file export rule: "finished", for the carriers that are turned on. Who it goes to is looked up when it's sent.
export async function receiptRule(): Promise<ExportDef[]> {
  const { carriers } = await getReceipts();
  return carriers.length ? [{ id: RECEIPT, carriers, customer: '', carrier: '', task: '', type: 'finished', time: '', to: [], dow: null, dom: null, columns: [], on: true }] : [];
}

const text = (v: unknown) => String(v ?? '').trim();
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
export const sameCarrier = (a: unknown, b: unknown) => {
  const k = (v: unknown) => text(v).toLowerCase().replace(/[^a-z0-9]+/g, '');
  return !!k(a) && k(a) === k(b);
};

// The carrier's email addresses under Carriers & customers.
export async function carrierEmails(carrier: unknown): Promise<string[]> {
  const contacts = obj(obj((await dockStore().get('settings', 'docklists'))?.contacts).carriers);
  const hit = Object.entries(contacts).find(([name, c]) => sameCarrier(name, carrier) && text(obj(c).email));
  return (hit && addresses(text(obj(hit[1]).email))) || [];
}

const verb = (a: Doc) => (a.task === 'Load' ? 'Loaded' : a.task === 'Cross-dock' ? 'Cross-docked' : 'Unloaded');
const TZ = 'Australia/Melbourne';
const ymd = (t: number) => new Date(t).toLocaleDateString('en-CA', { timeZone: TZ });

function facts(a: Doc, docks: Doc[]) {
  const [r] = bookingRows([a], docks);
  const fk = obj(a.fk), s = obj(a.steps), v = verb(a);
  const counted = r['Pallets counted'], booked = r['Pallets booked'], damaged = Number(r.Damaged) || 0;
  const day = Number(s.loaded) ? ymd(Number(s.loaded)) : text(a.date);
  const pallets = counted ?? booked;
  const type = text(r['Pallet type']);
  const left: [string, unknown][] = [
    ['Booking', a.no],
    ['PO / reference', a.ref],
    ['Your job reference', a.jobref],
    ['Carrier', a.carrier],
    ['Customer', a.supplier],
    ['Destination', r.Destination],
    ['Container', a.container],
    [counted == null ? 'Pallets booked' : `Pallets ${v.toLowerCase()}`, pallets == null ? '' : `${pallets}${type ? ' ' + type : ''}`],
    ['CHEP docket', r['CHEP docket']],
    [a.task === 'Load' ? 'Seal numbers' : 'Seal number', a.task === 'Load' ? text(a.seals) || fk.seal : a.seal],
  ];
  const right: [string, unknown][] = [
    ['Date', day ? longDay(day) : ''],
    ['Arrived', r.Arrived],
    ['Started', r.Started],
    ['Finished', r.Finished],
    ['Truck rego', r['Truck rego']],
    ['Trailer', r.Trailer],
    ['Driver', r.Driver],
    [`${v} by`, fk.by],
    ['Status', 'Complete'],
  ];
  // Only facts about the load. Notes and comments typed in the app are for the office, so they never go out.
  const comments: string[] = [];
  if (counted != null && booked != null && counted !== booked) comments.push(`${booked} pallets were booked and ${counted} were counted.`);
  if (damaged) comments.push(`${damaged} damaged pallet${damaged === 1 ? ' was' : 's were'} recorded.`);
  const has = (l: [string, unknown][]) => l.map(([k, x]): [string, string] => [k, text(x)]).filter(([, x]) => x);
  return { v, day, finished: text(r.Finished), left: has(left), right: has(right), comments };
}

// The built-in PDF fonts only have Western European letters. Anything else would stop the PDF being made.
function printable(f: PDFFont, s: string) {
  let out = '';
  for (const c of s.replace(/\s+/g, ' ')) {
    try {
      f.encodeText(c);
      out += c;
    } catch {
      const plain = c.normalize('NFKD').replace(/[^\x20-\x7e]/g, '');
      out += plain || '?';
    }
  }
  return out;
}

export async function receiptPdf(a: Doc, docks: Doc[], c: ReceiptSettings, address: string): Promise<Buffer> {
  const x = facts(a, docks);
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595.28, 841.89]);
  const [reg, bold] = [await pdf.embedFont(StandardFonts.Helvetica), await pdf.embedFont(StandardFonts.HelveticaBold)];
  const M = 50, W = 595.28 - 2 * M;
  const ink = rgb(0.09, 0.1, 0.11);
  let y = 841.89 - M;

  const wrap = (s: string, f: PDFFont, size: number, width: number) => {
    const lines: string[] = [];
    let cur = '';
    for (let w of printable(f, s).split(' ')) {
      // One long word with no spaces, e.g. a run of seal numbers.
      while (f.widthOfTextAtSize(w, size) > width) {
        let n = w.length;
        while (n > 1 && f.widthOfTextAtSize(w.slice(0, n), size) > width) n--;
        if (cur) lines.push(cur);
        cur = '';
        lines.push(w.slice(0, n));
        w = w.slice(n);
      }
      const next = cur ? cur + ' ' + w : w;
      if (cur && f.widthOfTextAtSize(next, size) > width) {
        lines.push(cur);
        cur = w;
      } else cur = next;
    }
    if (cur) lines.push(cur);
    return lines;
  };
  const para = (s: string, f = reg, size = 10, gap = 4) => {
    for (const l of wrap(s, f, size, W)) {
      page.drawText(l, { x: M, y: y - size, size, font: f, color: ink });
      y -= size + gap;
    }
  };

  const logo = await pdf.embedPng(Buffer.from(LOGO_PNG, 'base64'));
  const lw = 190, lh = (lw * logo.height) / logo.width;
  page.drawImage(logo, { x: M, y: y - lh, width: lw, height: lh });
  y -= lh + 16;
  for (const l of [c.name, address, c.phone && `Phone: ${c.phone}`, c.email && `Email: ${c.email}`, c.abn && `ABN: ${c.abn}`]) if (l) para(l, bold, 10, 6);

  y -= 34;
  const title = `${x.v.toUpperCase()} RECEIPT`;
  const tw = bold.widthOfTextAtSize(title, 14), tx = (595.28 - tw) / 2;
  page.drawText(title, { x: tx, y: y - 14, size: 14, font: bold, color: ink });
  page.drawLine({ start: { x: tx, y: y - 17 }, end: { x: tx + tw, y: y - 17 }, thickness: 1, color: ink });
  y -= 44;

  const column = (rows: [string, string][], x0: number, width: number) => {
    const label = 104;
    let yy = y;
    for (const [k, v] of rows) {
      page.drawText(k + ':', { x: x0, y: yy - 10, size: 10, font: bold, color: ink });
      const lines = wrap(v, reg, 10, width - label).slice(0, 6);
      lines.forEach((l, i) => page.drawText(l, { x: x0 + label, y: yy - 10 - i * 13, size: 10, font: reg, color: ink }));
      yy -= Math.max(1, lines.length) * 13 + 5;
    }
    return yy;
  };
  y = Math.min(column(x.left, M, W / 2 - 10), column(x.right, M + W / 2 + 10, W / 2 - 10)) - 26;

  para('Comments:', bold);
  para(x.comments.join(' ') || 'None.');
  y -= 26;
  const small = a.task === 'Load' ? c.loaded : c.unloaded;
  if (small) {
    para('Disclaimer:', bold);
    y -= 2;
    para(small);
  }
  pdf.setTitle(`${x.v} receipt, booking ${a.no}`);
  pdf.setAuthor("O'Brien Logistics");
  return Buffer.from(await pdf.save());
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);

export async function receiptMail(a: Doc, docks: Doc[]): Promise<Omit<Outgoing, 'to'>> {
  const [c, lists] = await Promise.all([getReceipts(), dockStore().get('settings', 'docklists')]);
  const address = siteAddress(lists);
  const x = facts(a, docks);
  const ref = text(a.ref), con = text(a.container);
  const when = [x.finished && `at ${x.finished}`, x.day && `on ${longDay(x.day)}`].filter(Boolean).join(' ');
  const body = `Please find attached the ${x.v.toLowerCase()} receipt for booking ${text(a.no)}${ref ? `, PO / reference ${ref}` : ''}${con ? `, container ${con}` : ''}.${when ? ` The job was finished ${when}.` : ''}`;
  const contact = [c.phone, c.email].filter(Boolean).join(' or ');
  const foot = `This is an automatic email.${contact ? ` If something on the receipt isn't right, contact us on ${contact}.` : ''} If you received it by mistake, please tell us and delete it.`;
  const file = `${x.v} receipt ${con || ref || text(a.no)} - booking ${text(a.no)}.pdf`.replace(/[\\/:*?"<>|\p{C}]/gu, '-').slice(0, 150);
  return {
    subject: [`${x.v} Receipt`, con ? `Container ${con}` : ref && `PO ${ref.replace(/^PO\s*/i, '')}`, `Booking ${text(a.no)}`].filter(Boolean).join(' - ').replace(/\s+/g, ' ').slice(0, 200),
    text: `${body}\n\n${foot}\n\nO'Brien Logistics\n${address}`,
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#16191d"><p>${esc(body)}</p><p style="color:#5d6670;font-size:12px">${esc(foot)}</p><p><b>O'Brien Logistics</b><br>${esc(address)}</p></div>`,
    attachments: [{ filename: file.endsWith('.pdf') ? file : file + '.pdf', content: await receiptPdf(a, docks, c, address) }],
  };
}

// For a preview or test: the carrier's last finished job, or made-up details if they haven't had one.
export async function receiptSample(carrier: string): Promise<{ booking: Doc; docks: Doc[]; real: boolean }> {
  const { appts, docks } = await dockStore().all();
  const real = appts.filter((a) => a.status === 'Completed' && a.task !== 'Task' && sameCarrier(a.carrier, carrier)).sort((a, b) => text(b.date).localeCompare(text(a.date)) || Number(b.no) - Number(a.no))[0];
  if (real) return { booking: real, docks, real: true };
  const now = Date.now();
  const booking: Doc = { id: 'sample', no: 0, task: 'Load', status: 'Completed', carrier, supplier: 'Sample customer', ref: 'SAMPLE', jobref: 'SAMPLE-1', dest: 'Sample destination', date: ymd(now), start: '09:00', pallets: 24, ptype: 'CHEP', rego: 'ABC123', trailer: '110', driver: 'Sample driver', steps: { arrived: now - 90 * 60e3, loading: now - 60 * 60e3, loaded: now - 15 * 60e3 }, fk: { counted: 24, ptype: 'CHEP', seal: 'SL10442', by: 'Sample operator' } };
  return { booking, docks, real: false };
}
