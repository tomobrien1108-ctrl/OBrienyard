import 'server-only';
import fs from 'node:fs';
import path from 'node:path';
import * as PDFLib from 'pdf-lib';
import { dockStore, type Doc } from './dock';
import { readNestle } from './nestle';
import { GIVEN, papersCode } from './papers-code.mjs';

// Makes the dock app's own PDFs on the server, by running the app's drawing code (lib/papers-code.mjs) on a server-side canvas.
// Everything the code would take from a browser is given to it here.

type Page = { bytes: Uint8Array; w: number; h: number } | { pdf: unknown; keep: number[] };
type Canvas = import('@napi-rs/canvas').Canvas;
type Drawn = Canvas | { pdf: unknown; keep: number[] };
export type Papers = {
  tcdPages(a: Doc): Promise<Canvas[]>;
  tcdName(a: Doc): string;
  sheetPage(a: Doc): Promise<Canvas>;
  paperParts(a: Doc): [string, boolean, () => Promise<Drawn[]>][];
  paperName(a: Doc): string;
  packPdf(p: Page[]): Promise<Blob>;
  carrierPdf(a: Doc): Promise<Blob>;
  carrierName(a: Doc): string;
  bookingPages(a: Doc): Promise<Canvas[]>;
  bookingName(a: Doc): string;
  ildJ(a: Doc): Doc;
  nesBlank(a: Doc): string[];
  nesWrong(a: Doc, d: unknown[]): unknown;
  nesDocs(a: Doc): unknown[];
  nesForms(d: unknown[]): string[];
};

const TZ = 'Australia/Melbourne';
const parts = new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' });
const offset = (t: number) => {
  const p = Object.fromEntries(parts.formatToParts(t).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
};
const fromWall = (utc: number) => utc - offset(utc - offset(utc));

// A browser at the site is on Melbourne time; the server is on UTC. This is Date as that browser has it.
export class SiteDate extends Date {
  constructor(...a: unknown[]) {
    if (a.length > 1) {
      const [y, m, d = 1, h = 0, mi = 0, s = 0, ms = 0] = a as number[];
      super(fromWall(Date.UTC(y, m, d, h, mi, s, ms)));
    } else if (!a.length) super();
    else if (typeof a[0] === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d+)?)?$/.test(a[0])) super(fromWall(Date.parse(a[0] + 'Z')));
    else super(a[0] as string | number | Date);
  }
  private wall() {
    return new Date(this.getTime() + offset(this.getTime()));
  }
  getFullYear() { return this.wall().getUTCFullYear(); }
  getMonth() { return this.wall().getUTCMonth(); }
  getDate() { return this.wall().getUTCDate(); }
  getDay() { return this.wall().getUTCDay(); }
  getHours() { return this.wall().getUTCHours(); }
  getMinutes() { return this.wall().getUTCMinutes(); }
  toLocaleString(l?: Intl.LocalesArgument, o?: Intl.DateTimeFormatOptions) { return super.toLocaleString(l, { timeZone: TZ, ...o }); }
  toLocaleDateString(l?: Intl.LocalesArgument, o?: Intl.DateTimeFormatOptions) { return super.toLocaleDateString(l, { timeZone: TZ, ...o }); }
  toLocaleTimeString(l?: Intl.LocalesArgument, o?: Intl.DateTimeFormatOptions) { return super.toLocaleTimeString(l, { timeZone: TZ, ...o }); }
}

const root = (...p: string[]) => path.join(/* turbopackIgnore: true */ process.cwd(), ...p);
// The font has no ✗.
let made: ((...given: unknown[]) => Papers) | null = null;
const code = () => (made ??= new Function(...GIVEN, papersCode(fs.readFileSync(root('public/dock/app.html'), 'utf8')).code.replaceAll('✗', '×')) as (...given: unknown[]) => Papers);

const FILE = /^\/api\/dock\/files\/([0-9a-f-]{36})(\/nestle)?$/;
// Only the app's own files, so nothing on a booking can make the server fetch from anywhere else.
async function bytesOf(url: string): Promise<Uint8Array | null> {
  if (url === '/dock/asahi-logo.png') return fs.readFileSync(root('public/dock/asahi-logo.png'));
  const data = /^data:image\/[a-z+]+;base64,(.+)$/s.exec(url);
  if (data) return Buffer.from(data[1], 'base64');
  const own = FILE.exec(url);
  return own && !own[2] ? ((await dockStore().getFile(own[1]))?.bytes ?? null) : null;
}

const load = (given: Record<string, unknown>) => code()(...GIVEN.map((k) => given[k]));

// Only the parts that work out what's filled in. Nothing can be drawn with it.
export const paperRules = () => load({ S: { appts: [], docks: [], lists: {} }, Date: SiteDate });

// The app asks for Arial. The server has no fonts of its own, so it uses Liberation Sans, which is the same size letter for letter.
// Each style is a family of its own, because the canvas mixes up the styles of one family.
const FACES = ['Regular', 'Bold', 'Italic', 'BoldItalic'];
let fonts = false;
// Runs `make` with everything it needs to draw. A photo or signature that didn't open stops it, rather than going out without it.
export async function withPapers<T>(docks: Doc[], lists: Record<string, unknown> | null, make: (p: Papers) => Promise<T>): Promise<T> {
  const cv = await import('@napi-rs/canvas');
  if (!fonts) {
    for (const f of FACES) if (!cv.GlobalFonts.registerFromPath(root('lib/fonts', `LiberationSans-${f}.ttf`), `Paper ${f}`)) throw new Error('The font for making PDFs is missing.');
    fonts = true;
  }
  let bad = 0;
  // As a browser's Image: set src, then onload or onerror is called.
  const setSrc = Object.getOwnPropertyDescriptor(cv.Image.prototype, 'src')!.set!;
  class Picture extends cv.Image {}
  Object.defineProperty(Picture.prototype, 'src', {
    set(this: InstanceType<typeof cv.Image>, v: unknown) {
      const fail = () => {
        bad++;
        (this.onerror as (() => void) | undefined)?.();
      };
      bytesOf(String(v ?? ''))
        .then(async (b) => {
          if (!b) return fail();
          await cv.loadImage(Buffer.from(b)); // throws if it isn't a picture
          setSrc.call(this, Buffer.from(b));
        })
        .catch(fail);
    },
  });
  const setFont = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(cv.createCanvas(1, 1).getContext('2d')), 'font')!.set!;
  const sheet = () => {
    const c = cv.createCanvas(1, 1);
    Object.defineProperty(c.getContext('2d'), 'font', {
      set(v: string) {
        const face = (/\bbold\b/.test(v) ? 'Bold' : '') + (/\bitalic\b/.test(v) ? 'Italic' : '') || 'Regular';
        setFont.call(this, `${/[\d.]+px/.exec(v)?.[0]} "Paper ${face}"`);
      },
    });
    return c;
  };
  const fetchFile = async (url: string) => {
    const own = FILE.exec(url);
    const f = own ? await dockStore().getFile(own[1]) : null;
    if (!f) return new Response(null, { status: 404 });
    return own![2] ? Response.json(await readNestle(f.bytes)) : new Response(Buffer.from(f.bytes));
  };
  const p = load({
    S: { appts: [], docks, lists: lists ?? {}, me: '' },
    me: () => 'the dock app',
    route: () => '',
    srvRole: () => '',
    canvasJpeg: jpeg,
    pdfLib: async () => PDFLib,
    document: { createElement: () => sheet() },
    window: { PDFLib },
    Image: Picture,
    fetch: fetchFile,
    Date: SiteDate,
  });
  const out = await make(p);
  if (bad) throw new Error('A photo or signature on the booking did not open.');
  return out;
}

const jpeg = async (c: Canvas, q = 0.9) => ({ bytes: new Uint8Array(await c.encode('jpeg', Math.round(q * 100))), w: c.width, h: c.height });

// Microsoft 365 won't send more than 3 MB, so photos are squeezed harder until it fits. If it never does, sending says so.
export async function toPdf(p: Papers, pages: Drawn[]): Promise<Buffer> {
  let out = Buffer.alloc(0);
  for (const q of [0.9, 0.75, 0.6, 0.45]) {
    const list: Page[] = [];
    for (const c of pages) list.push('pdf' in c ? c : await jpeg(c, q));
    out = Buffer.from(await (await p.packPdf(list)).arrayBuffer());
    if (out.length < 2.9e6) break;
  }
  return out;
}
