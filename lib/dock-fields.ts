import type { Doc } from './dock';

// The fields of a dock booking in plain words, and how to compare and show them. Used by undo and the change log.

// The office's own fields. Signed sheets, photos, documents and pallet counts aren't here, so undo can't touch them.
// An empty label means it goes back along with the others but isn't worth listing.
export const FIELDS: Record<string, string> = {
  status: 'Status', door: 'Operator', who: 'Given to', dk: 'Bay / dock', date: 'Date', start: 'Time', duration: 'Time needed', task: 'Task', title: 'What needs doing',
  carrier: 'Carrier', supplier: 'Supplier / customer', dest: 'Destination', dispatch: 'Dispatch date', ref: 'PO / reference', jobref: 'Transport job reference',
  pallets: 'Pallets', ptype: 'Pallet type', weight: 'Weight', chep: 'CHEP docket', rego: 'Truck rego', trailer: 'Trailer', trailer2: 'To trailer', container: 'Container number', seal: 'Seal number', line: 'Shipping line', ttype: 'Truck type',
  staged: 'In staging bay', driver: 'Driver', phone: 'Driver mobile', notes: 'Notes', issue: 'Problem reported', steps: 'Gate and job times',
  forklift: '', 'fk.chep': '', 'fk.seal': '', 'fk.end': '', fin: '', delayed: '', req: '', recEdited: '', carrierBy: '', xd: '',
};

export const obj = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
export const read = (a: Doc, f: string) => (f.startsWith('fk.') ? obj(a.fk)[f.slice(3)] : a[f]);
// Blank, missing and "no" all count as the same, the database may reorder keys, and forms turn numbers into text.
export function norm(v: unknown): string {
  if (v === undefined || v === null || v === '' || v === false) return '';
  if (Array.isArray(v)) return v.length ? `[${v.map(norm).join(',')}]` : '';
  if (typeof v !== 'object') return String(v);
  const parts = Object.entries(v as object).map(([k, x]) => [k, norm(x)]).filter(([, x]) => x !== '').sort(([a], [b]) => (a < b ? -1 : 1));
  return parts.length ? JSON.stringify(parts) : '';
}
export const same = (a: unknown, b: unknown) => norm(a) === norm(b);

export const dmy = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v).split('-').reverse().join('/') : String(v));
export function show(f: string, v: unknown, ops: Map<string, number>): string {
  if (f === 'staged' && norm(v) !== '') return obj(v).off ? 'No' : 'Yes';
  if (norm(v) === '') return f === 'staged' || f === 'door' || f === 'dk' ? 'Not set' : f === 'who' ? 'anyone' : 'blank';
  if (f === 'who') return String(obj(v).name);
  if (f === 'door') return ops.has(String(v)) ? `Operator ${ops.get(String(v))}` : 'an operator no longer in use';
  if (f === 'dk' && /^[A-Z]\d+$/i.test(String(v))) return `Bay ${v}`;
  if (f === 'date' || f === 'dispatch') return dmy(v);
  if (f === 'duration') return `${v} mins`;
  if (f === 'weight') return `${v} kg`;
  if (f === 'status' && v === 'At Door') return 'With operator';
  if (f === 'status' && v === 'On Dock') return 'On dock';
  const s = String(v).replace(/\s+/g, ' ');
  return s.length > 80 ? s.slice(0, 77) + '...' : s;
}
const TIMES: Record<string, string> = { arrived: 'arrived', called: 'called', loading: 'started', loaded: 'finished', signed: 'signed' };
export const showTimes = (v: unknown) =>
  Object.keys(TIMES).filter((k) => obj(v)[k]).map((k) => `${TIMES[k]} ${new Date(Number(obj(v)[k])).toLocaleTimeString('en-AU', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}`).join(', ') || 'none';
