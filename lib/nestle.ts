// Nestle's load paperwork: a PDF with (usually) a blank driver CoR sheet, the load header, packing list, CHEP docket and
// transport consignment note. Often a scan, so the words come from the scanner's own text reading and can be patchy.
// This works out what each page is, how it sits on the paper compared with the sample the boxes were measured on
// (scans shift and stretch a little), and which shipment it's for. The dock app then fills the boxes in (public/dock/app.html).
import { getDocumentProxy } from 'unpdf';

export const isNestleLoad = (a: Record<string, unknown>) => a.task === 'Load' && /\bnestl[eé]/i.test(String(a.supplier ?? ''));

export type NestleKind = 'cor' | 'header' | 'chep' | 'note';
// map: a point on the sample (points from the top left, page the right way up) sits at x*map[0]+map[1], y*map[2]+map[3] here.
// sy (load header): how far the Sign boxes are up or down from there, as a crooked scan lifts one side of the page.
// dy (consignment note): how far down the truck and driver lines have moved from the sample, null if they couldn't be found.
export type NestlePage = { kind: NestleKind | ''; map?: [number, number, number, number]; blank?: true; dy?: number | null; sy?: number };
export type NestleRead = { pages: NestlePage[]; ship: string; nos?: string[] }; // nos: every shipment number seen on it, trusted or not
type Word = { s: string; x: number; y: number };

// Printed words on each form and where they start on the sample.
const FORMS: Record<NestleKind, [string, number, number][]> = {
  cor: [['WEARING', 55, 329], ['SUFFICIENT', 325, 328], ['SITESAFETY', 49, 447], ['CORRECT', 50, 492], ['FORKLIFT', 51, 586], ['DEPARTURE', 325, 741], ['ACCESSIBLE', 45, 686], ['APPLICABLE', 46, 699], ['REFERENCE', 329, 162], ['MISSES', 313, 305], ['DIRECTIONS', 43, 306]],
  header: [['WAHGUNYAH', 149, 84], ['SHIPMENT', 310, 100], ['REFRIDGERATED', 414, 136], ['VEHICLE', 113, 138], ['CUSTOMER', 99, 220], ['CHECKERS', 58, 339], ['FORKLIFT', 58, 371], ['CARRIERS', 58, 403], ['COMMENCED', 67, 447], ['COMPLETED', 315, 446], ['DIRECT', 122, 200]],
  chep: [['DOCKET', 53, 142], ['SENDER', 52, 175], ['RECEIVER', 53, 213], ['MOVEMENT', 53, 338], ['DELIVERYDATE', 235, 337], ['EFFECTIVE', 404, 336], ['EQUIPMENT', 145, 385], ['TRANSPORT', 52, 448], ['VEHICLE', 314, 446], ['DRIVERSSIG', 53, 503], ['RECEIVERSSIG', 315, 502], ['DATERECEIVED', 315, 530], ['COMMENTS', 53, 603], ['PLEASE', 53, 621]],
  note: [['CONSIGNMENTNO', 563, 44], ['SHUTTLE', 226, 125], ['GROSS', 226, 172], ['RECEIVERDATA', 429, 100], ['ADDRESS', 429, 123], ['RECEIVERS', 430, 182], ['TRANSPORT', 36, 114], ['DESPATCHDATE', 36, 162], ['DEPART', 654, 96], ['LUNCH', 645, 129], ['TRAVEL', 657, 193], ['SPECIAL', 49, 537], ['DESPATCHCLERK', 578, 518], ['COMMENT', 638, 244]],
};

// The consignment note's truck and driver lines sit under text that wraps (carrier, truck type), so they move up and down
// from load to load while the rest of the page stays put. Their labels, and where they start on the sample.
const NOTE_LINES: [string, number, number][] = [['TRUCKREG', 36, 185], ['REGISTRATION', 67, 185], ['DRIVERNAME', 37, 197], ['DRIVERSIG', 37, 220]];

const SIGN_AT = [354, 385.4, 416.6]; // the word SIGN beside each box on the load header, at x 326

const letters = (v: string) => v.toUpperCase().replace(/[^A-Z0-9]/g, '');
// The same word at the start of the text, allowing one misread letter in the longer ones ("FORKTIFT").
function starts(text: string, word: string) {
  if (text.length < word.length) return false;
  let off = 0;
  for (let i = 0; i < word.length; i++) if (text[i] !== word[i] && ++off > (word.length >= 7 ? 1 : 0)) return false;
  return true;
}
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
// Straight-line fit of where words are against where the sample has them. Only a shift when they're too bunched to judge size.
function fit(p: [number, number][]): [number, number] {
  const n = p.length, mx = p.reduce((s, a) => s + a[0], 0) / n, my = p.reduce((s, a) => s + a[1], 0) / n;
  const xx = p.reduce((s, a) => s + (a[0] - mx) ** 2, 0), xy = p.reduce((s, a) => s + (a[0] - mx) * (a[1] - my), 0);
  const spread = Math.max(...p.map((a) => a[0])) - Math.min(...p.map((a) => a[0]));
  let k = spread > 150 && n >= 4 ? xy / xx : 1;
  if (k < 0.93 || k > 1.07) k = 1;
  return [k, my - k * mx];
}

export function readPage(words: Word[]): NestlePage {
  let best: { kind: NestleKind; hits: [number, number, number, number][] } | null = null;
  for (const kind of Object.keys(FORMS) as NestleKind[]) {
    const near = FORMS[kind].flatMap(([w, x, y]) => {
      const c = words.filter((t) => starts(t.s, w)).map((t) => [x, y, t.x, t.y, Math.hypot(t.x - x, t.y - y)]).sort((a, b) => a[4] - b[4])[0];
      return c && c[4] < 70 ? [c.slice(0, 4) as [number, number, number, number]] : [];
    });
    if (!near.length) continue;
    const dx = median(near.map((h) => h[2] - h[0])), dy = median(near.map((h) => h[3] - h[1]));
    const hits = near.filter((h) => Math.abs(h[2] - h[0] - dx) < 14 && Math.abs(h[3] - h[1] - dy) < 14);
    if (hits.length >= 5 && (!best || hits.length > best.hits.length)) best = { kind, hits };
  }
  if (!best) return { kind: '', ...(words.length ? {} : { blank: true as const }) };
  const [ax, bx] = fit(best.hits.map((h) => [h[0], h[2]])), [ay, by] = fit(best.hits.map((h) => [h[1], h[3]]));
  const map = [ax, bx, ay, by].map((v) => Math.round(v * 1e4) / 1e4) as [number, number, number, number];
  if (best.kind === 'header') {
    const off = SIGN_AT.flatMap((y) => {
      const X = 326.5 * ax + bx, Y = y * ay + by;
      const c = words.filter((t) => /^S[I1L]GN$/.test(t.s) && Math.abs(t.x - X) < 20 && Math.abs(t.y - Y) < 12);
      return c.length === 1 ? [c[0].y - Y] : [];
    });
    return { kind: best.kind, map, sy: off.length ? Math.round(median(off) * 10) / 10 : 0 };
  }
  if (best.kind !== 'note') return { kind: best.kind, map };
  const moved = NOTE_LINES.flatMap(([w, x, y]) => {
    const X = x * ax + bx, Y = y * ay + by;
    const c = words.filter((t) => starts(t.s, w) && Math.abs(t.x - X) < 25 && t.y > Y - 50 && t.y < Y + 110);
    return c.length === 1 ? [c[0].y - Y] : [];
  });
  return { kind: best.kind, map, dy: moved.length ? Math.round(median(moved) * 10) / 10 : null };
}

// Shipment numbers look like A100220016. Scans turn some digits into letters (AL00220016), so read every copy on the
// paperwork and only trust a number seen at least twice, and at least twice as often as any other.
function countNos(texts: string[]) {
  const seen = new Map<string, number>();
  for (const t of texts) {
    for (const m of t.toUpperCase().matchAll(/(?<![A-Z0-9])A([0-9OQILS]{9})(?![A-Z0-9])/g)) {
      const no = 'A' + m[1].replace(/[OQ]/g, '0').replace(/[IL]/g, '1').replace(/S/g, '5');
      seen.set(no, (seen.get(no) ?? 0) + 1);
    }
  }
  return [...seen].sort((x, y) => y[1] - x[1]);
}
export const shipmentNos = (texts: string[]) => countNos(texts).map(([no]) => no);
export function shipmentNo(texts: string[]) {
  const [a, b] = countNos(texts);
  return a && a[1] >= 2 && a[1] >= 2 * (b?.[1] ?? 0) ? a[0] : '';
}

export async function readNestle(bytes: Uint8Array): Promise<NestleRead> {
  const doc = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const pages: NestlePage[] = [], texts: string[] = [];
    for (let i = 1; i <= Math.min(doc.numPages, 40); i++) {
      const page = await doc.getPage(i);
      const view = page.getViewport({ scale: 1 });
      const words: Word[] = [];
      for (const t of (await page.getTextContent()).items) {
        if (!('str' in t) || !t.str.trim()) continue;
        texts.push(t.str);
        const [x, y] = view.convertToViewportPoint(t.transform[4], t.transform[5]);
        words.push({ s: letters(t.str), x, y });
      }
      // Scans often split a phrase into words: also try each word joined to the next ones on its line.
      const joined = words.map((w, n) => {
        let s = w.s;
        for (let k = n + 1; k < words.length && k < n + 4 && Math.abs(words[k].y - w.y) < 4 && words[k].x > words[k - 1].x; k++) s += words[k].s;
        return { ...w, s };
      });
      pages.push(readPage(joined));
    }
    return { pages, ship: shipmentNo(texts), nos: shipmentNos(texts) };
  } finally {
    await doc.loadingTask.destroy();
  }
}
