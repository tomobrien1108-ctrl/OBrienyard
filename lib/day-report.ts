import 'server-only';
import writeXlsx from 'write-excel-file/node';
import { dockStore, opNumbers, type Doc } from './dock';
import { forkliftNames, statusNow, trailers, yardNow } from './tv';

// Bookings as an Excel file, for the file exports (lib/dock-exports.ts). A day's file has every booking dated that day,
// plus any job started or finished that day that was booked for another one.

const TZ = 'Australia/Melbourne';
const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const text = (v: unknown) => String(v ?? '').trim();
const num = (v: unknown) => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));
const dayOf = (t: unknown) => (Number(t) ? new Date(Number(t)).toLocaleDateString('en-CA', { timeZone: TZ }) : '');
const hm = (t: unknown) => (Number(t) ? new Date(Number(t)).toLocaleTimeString('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit' }) : '');
const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));

export const longDay = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
export const dayBefore = (iso: string) => new Date(Date.parse(iso + 'T12:00:00Z') - 864e5).toISOString().slice(0, 10);

// What the bookings list calls the job. A cross-dock load is saved as a Load.
export const taskName = (a: Doc) => (a.task === 'Load' && (a.xd ?? a.xdFrom) ? 'Cross-dock load' : text(a.task));

export type Row = Record<string, string | number | null>;
// Heading, column width, and whether it's a number.
export const COLS: [string, number, 'n'?][] = [
  ['Booking', 11, 'n'], ['Booked date', 13], ['Booked time', 13], ['Task', 18], ['Status', 14], ['Customer / supplier', 26], ['Carrier', 24], ['PO / reference', 20], ['Transport job ref', 18], ['Container', 15], ['Seal', 13], ['Destination', 24],
  ['Bay / dock', 12], ['Operator', 20], ['Driver', 20], ['Truck rego', 12], ['Trailer', 18], ['Arrived', 10], ['Started', 10], ['Finished', 10], ['Minutes', 10, 'n'],
  ['Pallets booked', 15, 'n'], ['Pallets counted', 16, 'n'], ['Damaged', 11, 'n'], ['Pallet type', 13], ['CHEP docket', 14], ['Weight (kg)', 13, 'n'], ['Notes', 50],
];

export function bookingRows(list: Doc[], docks: Doc[]): Row[] {
  const nos = opNumbers(docks);
  const now = yardNow();
  return list.map((a): Row => {
    const fk = obj(a.fk), s = obj(a.steps);
    const task = a.task === 'Task';
    const bay = docks.find((d) => d.id === a.door);
    const status = statusNow(a, docks, now);
    const started = text(fk.start) || hm(s.loading);
    const finished = text(fk.end) || hm(s.loaded);
    const took = started && finished ? (mins(finished) - mins(started) + 1440) % 1440 : null;
    return {
      Booking: num(a.no),
      'Booked date': text(a.date),
      'Booked time': text(a.start),
      Task: taskName(a),
      Status: status === 'At Door' ? 'With operator' : status === 'On Dock' ? 'On dock' : status,
      'Customer / supplier': text(task ? a.title : a.supplier),
      Carrier: text(a.carrier),
      'PO / reference': text(a.ref),
      'Transport job ref': text(a.jobref),
      Container: text(a.container),
      Seal: text(a.seal) || (a.task === 'Load' ? text((a.fk as Doc | undefined)?.seal) : ''), // loads from before seals went on the booking
      Destination: a.task === 'Load' ? text(a.dest) : '',
      'Bay / dock': /^[A-Z]\d+$/i.test(text(a.dk)) ? 'Bay ' + text(a.dk) : text(a.dk),
      Operator: forkliftNames(a, bay, []).join(', ') || (bay && nos.has(bay.id) ? `Operator ${nos.get(bay.id)}` : ''),
      Driver: text(a.driver),
      'Truck rego': text(a.rego),
      Trailer: trailers(a).join(' '),
      Arrived: hm(s.arrived),
      Started: started,
      Finished: finished,
      Minutes: took,
      'Pallets booked': task ? null : num(a.pallets),
      'Pallets counted': num(fk.counted),
      Damaged: num(fk.damaged),
      'Pallet type': task ? '' : text(fk.ptype) || text(a.ptype),
      'CHEP docket': text(a.chep) || text(fk.chep),
      'Weight (kg)': num(a.weight),
      Notes: text(a.notes),
    };
  });
}

// Only the columns asked for, in their usual order.
export async function toExcel(rows: Row[], columns: string[], sheet: string): Promise<Buffer> {
  const cols = COLS.filter(([k]) => columns.includes(k));
  const head = cols.map(([value, , n]) => ({ value, fontWeight: 'bold' as const, backgroundColor: '#1f2933', textColor: '#ffffff', align: n && value !== 'Booking' ? ('right' as const) : ('left' as const) }));
  const cells = rows.map((r) =>
    cols.map(([k, , n]) => {
      const v = r[k];
      if (v === '' || v == null) return null;
      if (n) return { value: Number(v), type: Number, align: k === 'Booking' ? ('left' as const) : ('right' as const) };
      if (k === 'Booked date') return { value: new Date(v + 'T00:00:00Z'), type: Date, format: 'dd/mm/yyyy', align: 'left' as const };
      return { value: String(v), type: String };
    }),
  );
  return writeXlsx([head, ...cells], { sheet, columns: cols.map(([, width]) => ({ width })), stickyRowsCount: 1, autoFilter: { from: { row: 1, column: 1 }, to: { row: cells.length + 1, column: cols.length } }, orientation: 'landscape' }, { fontFamily: 'Calibri', fontSize: 11 }).toBuffer();
}

export async function dayReport(day: string, columns: string[], fits: (a: Doc) => boolean = () => true) {
  const store = dockStore();
  const [{ appts, docks }, old] = await Promise.all([store.all(), store.archived({ date: day })]);
  const onDay = (a: Doc) => {
    const s = obj(a.steps);
    return a.date === day || dayOf(s.loading) === day || dayOf(s.loaded) === day;
  };
  const list = [...appts.filter(onDay), ...old].filter(fits).sort((a, b) => text(a.date || '9').localeCompare(text(b.date || '9')) || (text(a.start) || '99').localeCompare(text(b.start) || '99') || Number(a.no) - Number(b.no));
  const rows = bookingRows(list, docks);
  const done = rows.filter((r) => r.Status === 'Completed');
  return { content: await toExcel(rows, columns, day.split('-').reverse().join('-')), total: rows.length, done: done.length, pallets: done.reduce((t, r) => t + Number(r['Pallets counted'] ?? r['Pallets booked'] ?? 0), 0) };
}
