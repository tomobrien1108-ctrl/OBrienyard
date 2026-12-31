import 'server-only';
import { carrierEmails, getReceipts, receiptMail, sameCarrier } from './carrier-receipt';
import { longDay } from './day-report';
import { dockStore, type Doc } from './dock';
import type { Outgoing } from './gmail';
import { isNestleLoad } from './nestle';
import { paperRules, toPdf, withPapers, type Papers } from './papers';

// The documents a file export can email when a job is finished. Each goes out once per job, and only when it's complete:
// `missing` says what it's still waiting for. They're the dock app's own PDFs (lib/papers.ts).

const text = (v: unknown) => String(v ?? '').trim();
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const signed = (s: unknown) => text(obj(s).sig).startsWith('data:image/');

const UNLOADS = ['Unload', 'Container unload', 'Cross-dock unload', 'Cross-dock'];
const LOADS = ['Load', 'Cross-dock load'];
const isLoad = (a: Doc) => a.task === 'Load';
const isUnload = (a: Doc) => UNLOADS.includes(text(a.task));
const isTruck = (a: Doc) => isLoad(a) || isUnload(a);
const isAsahi = (a: Doc) => isLoad(a) && /\basahi\b/i.test(text(a.supplier)); // isAsahiLoad in public/dock/app.html

// ---------------- What each one is waiting for ('' when it's complete) ----------------

const isChecklist = (t: unknown) => obj(t).form === 'vci'; // Asahi's own
function sheet(t: Record<string, unknown>) {
  if (t.v !== 2 || !signed(t.op)) return "The load declaration isn't signed.";
  return t.nc && !signed(t.sup) ? "A point on the load declaration is marked NO and the supervisor hasn't signed it off." : '';
}
const unloadDecl = (a: Doc) => sheet(obj(a.tcd));
const outbound = (a: Doc) => obj(isChecklist(a.tcd) ? a.ild : a.tcd);
const loadDecl = (a: Doc) => sheet(outbound(a));
// Asahi loads are only inspected on Asahi's checklist. The ones from 29 to 31/12/2026 have O'Brien's declaration as well.
const hasDecl = (a: Doc) => !isAsahi(a) || obj(outbound(a)).v === 2;
const checkSheet = (a: Doc) => (obj(a.fk).sheetAt && signed(a.fk) ? '' : "The forklift check sheet isn't signed.");
const checklist = (a: Doc) => (isChecklist(a.tcd) && signed(obj(a.tcd).op) ? checkSheet(a) : "Asahi's vehicle and container checklist isn't signed.");
function driver(a: Doc) {
  const d = obj(a.decl);
  if (!signed(d.d)) return "The driver hasn't signed their declaration.";
  // Nestle's sheet has no section E.
  return obj(d.a).form === 'nestle' || signed(d.e) ? '' : "Section E of the driver declaration (our sign-off) isn't signed.";
}
const first = (...why: string[]) => why.find(Boolean) ?? '';
function nestle(a: Doc) {
  const why = first(driver(a), checkSheet(a), loadDecl(a));
  if (why) return why;
  const p = paperRules(), docs = p.nesDocs(a);
  if (!docs.length) return "Nestle's shipment paperwork isn't on the booking.";
  if (p.nesWrong(a, docs)) return "The Nestle paperwork on the booking is for a different shipment.";
  const blank = p.nesForms(docs).length ? p.nesBlank(a) : [];
  if (blank.length) return `Still blank on the Nestle paperwork: ${blank.join(', ')}.`;
  return p.nesForms(docs).includes('header') && !signed(a.nesck) ? "The checker hasn't signed the Nestle load header." : '';
}
const all = (a: Doc) => (isNestleLoad(a) ? nestle(a) : isLoad(a) ? first(driver(a), checkSheet(a), isAsahi(a) && isChecklist(a.tcd) ? checklist(a) : '', hasDecl(a) ? loadDecl(a) : checklist(a)) : first(driver(a), unloadDecl(a)));
// The booking PDF includes the declarations it has, so those have to be finished.
const booking = (a: Doc) => first(a.tcd && obj(a.tcd).v === 2 ? sheet(obj(a.tcd)) : '', a.ild ? sheet(obj(a.ild)) : '', a.decl && !signed(obj(a.decl).d) ? "The driver hasn't signed their declaration." : '');

// ---------------- The list ----------------

type File = { filename: string; content: Buffer };
type DocType = {
  label: string;
  tasks: string[]; // booking types it's made for
  only?: 'Asahi' | 'Nestle'; // customers it's made for
  has?: string; // personal details or internal notes in it, shown when it's picked
  fits(a: Doc): boolean;
  missing(a: Doc): string;
  make(p: Papers, a: Doc): Promise<File>;
};

const safe = (s: string) => s.replace(/[\\/:*?"<>|\p{C}]/gu, '-');
const named = (what: string, a: Doc) => safe(`${what} - booking ${text(a.no)}${a.date ? ` - ${text(a.date)}` : ''}.pdf`);
const buffer = async (b: Blob) => Buffer.from(await b.arrayBuffer());
const pages = async (p: Papers, a: Doc) => {
  const out = [];
  for (const [, on, make] of p.paperParts(a)) if (on) out.push(...(await make()));
  return out;
};
const pack = async (p: Papers, a: Doc): Promise<File> => ({ filename: p.paperName(a), content: await toPdf(p, await pages(p, a)) });
const decl = async (p: Papers, a: Doc): Promise<File> => {
  const b = isChecklist(a.tcd) && a.ild ? p.ildJ(a) : a;
  return { filename: p.tcdName(b), content: await toPdf(p, await p.tcdPages(b)) };
};
// The Asahi paperwork leaves out O'Brien's own load declaration, so "All paperwork" adds it when there is one.
const packAll = async (p: Papers, a: Doc): Promise<File> =>
  isAsahi(a) && hasDecl(a) ? { filename: named('All paperwork', a), content: await toPdf(p, [...(await pages(p, a)), ...(await p.tcdPages(isChecklist(a.tcd) ? p.ildJ(a) : a))]) } : pack(p, a);
const DRIVER = "the driver's name, signature, induction number and answers about their fitness to drive";

export const DOCS = {
  'doc-unload': { label: "O'Brien's inbound load declaration", tasks: UNLOADS, fits: isUnload, missing: unloadDecl, make: decl },
  'doc-load': { label: "O'Brien's outbound load declaration", tasks: LOADS, fits: (a) => isLoad(a) && hasDecl(a), missing: loadDecl, make: decl },
  'doc-sheet': { label: 'Outbound load check sheet', tasks: LOADS, has: "the forklift operator's pallet note and comments", fits: isLoad, missing: checkSheet, make: async (p, a) => ({ filename: named('Outbound load check sheet', a), content: await toPdf(p, [await p.sheetPage(a)]) }) },
  'doc-driver': { label: 'Driver declaration', tasks: [...LOADS, ...UNLOADS], has: DRIVER, fits: isTruck, missing: driver, make: async (p, a) => ({ filename: named('Driver declaration', a), content: await toPdf(p, await p.paperParts(a)[0][2]()) }) },
  'doc-confirm': { label: 'Load confirmation (carrier copy)', tasks: LOADS, fits: isLoad, missing: checkSheet, make: async (p, a) => ({ filename: p.carrierName(a), content: await buffer(await p.carrierPdf(a)) }) },
  'doc-receipt': { label: 'Loaded / unloaded receipt', tasks: [...LOADS, ...UNLOADS], fits: isTruck, missing: () => '', make: async (_p, a) => (await receiptMail(a, (await dockStore().window('9999-12-31', '9999-12-31')).docks)).attachments![0] as File },
  'doc-asahi-check': { label: "Asahi's vehicle and container checklist", tasks: LOADS, only: 'Asahi', fits: isAsahi, missing: checklist, make: async (p, a) => ({ filename: p.tcdName(a), content: await toPdf(p, await p.tcdPages(a)) }) },
  'doc-asahi': { label: 'Asahi paperwork, all in one', tasks: LOADS, only: 'Asahi', has: `${DRIVER}, and the forklift operator's comments`, fits: isAsahi, missing: (a) => first(driver(a), checklist(a)), make: pack },
  'doc-nestle': { label: 'Nestle paperwork, all in one', tasks: LOADS, only: 'Nestle', has: `${DRIVER}, and the forklift operator's comments`, fits: isNestleLoad, missing: nestle, make: pack },
  'doc-all': { label: 'All paperwork, in one PDF', tasks: [...LOADS, ...UNLOADS], has: `${DRIVER}, and the forklift operator's comments`, fits: isTruck, missing: all, make: packAll },
  'doc-booking': { label: 'Full booking details', tasks: [...LOADS, ...UNLOADS, 'Task'], has: `our notes, the booking's full history (which can show the driver's licence number), the driver's mobile, and ${DRIVER}`, fits: () => true, missing: booking, make: async (p, a) => ({ filename: p.bookingName(a), content: await toPdf(p, await p.bookingPages(a)) }) },
} satisfies Record<string, DocType>;
export type DocEvent = keyof typeof DOCS;
export const isDoc = (t: unknown): t is DocEvent => typeof t === 'string' && Object.hasOwn(DOCS, t);
export const docType = (t: DocEvent): DocType => DOCS[t];

// For the form: what to offer, and for whom.
export const docList = () => Object.entries<DocType>(DOCS).map(([key, { label, tasks, only, has }]) => ({ key, label, tasks, only: only ?? '', has: has ?? '' }));
// Why an export for these bookings could never send anything, or ''.
export function docMisfit(t: DocEvent, customer: string, tasks: string[]) {
  const d = docType(t);
  if (d.only && customer && !(d.only === 'Asahi' ? isAsahi : isNestleLoad)({ id: '', task: 'Load', supplier: customer })) return `That document is only made for ${d.only} loads. Pick an ${d.only} customer, or All customers.`.replace('an Nestle', 'a Nestle');
  if (t === 'doc-load' && isAsahi({ id: '', task: 'Load', supplier: customer })) return "Asahi loads don't have O'Brien's load declaration. Pick Asahi's vehicle and container checklist.";
  return tasks.length && !tasks.some((x) => d.tasks.includes(x)) ? `That document is only made for these booking types: ${d.tasks.join(', ')}.` : '';
}

export async function docMail(t: DocEvent, a: Doc): Promise<Omit<Outgoing, 'to'>> {
  const d = docType(t);
  const [{ docks }, lists] = await Promise.all([dockStore().window('9999-12-31', '9999-12-31'), dockStore().get('settings', 'docklists')]);
  const file = await withPapers(docks, lists, (p) => d.make(p, a));
  const ref = text(a.ref), con = text(a.container);
  const what = [ref && `PO / reference ${ref}`, con && `container ${con}`].filter(Boolean).join(', ');
  const job = isLoad(a) ? 'load' : isUnload(a) && a.task !== 'Cross-dock' ? 'unload' : 'job';
  return {
    subject: [d.label, con ? `Container ${con}` : ref && `PO ${ref.replace(/^PO\s*/i, '')}`, `Booking ${text(a.no)}`].filter(Boolean).join(' - ').replace(/\s+/g, ' ').slice(0, 200),
    text: `The ${job} for booking ${text(a.no)}${what ? ` (${what})` : ''}${a.date ? ` on ${longDay(text(a.date))}` : ''} is complete. The document is attached: ${file.filename.replace(/\.pdf$/, '')}.`,
    attachments: [file],
  };
}

// Carrier receipts (its own Settings page) may already email a carrier the receipt: don't send that address a second copy.
export async function withoutReceipts(to: string[], a: Doc) {
  const { carriers } = await getReceipts();
  if (!carriers.some((c) => sameCarrier(c, a.carrier))) return to;
  const has = (await carrierEmails(a.carrier)).map((x) => x.toLowerCase());
  return to.filter((x) => !has.includes(x.toLowerCase()));
}
