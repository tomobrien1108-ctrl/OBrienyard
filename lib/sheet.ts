import 'server-only';
import crypto from 'node:crypto';
import * as XLSX from 'xlsx';
import type { Container, Op } from './types';

// Reads the IMPORT tab of the CONTAINERS 2026 workbook and works out what to change on the board.
// Staff keep updating the sheet, so this runs again and again:
// - A new open container (STATUS not COMPLETE) is added.
// - ETA, shipping line, customer and reuse date follow the sheet.
// - On Vessel -> MIT -> yard moves follow the sheet, but a container staff have already
//   put somewhere in the yard is never moved by the sheet. The board is the truth for where things sit.
// - Containers reused or dehired more than 14 days ago are left out (almost always gone).
// - Nothing is ever removed by the sheet; staff gate containers out on the board, and a container
//   gated out isn't added back unless it comes back on a new trip (different ETA).

export type SheetRow = {
  id: string;
  customer: string | null;
  line: string | null;
  eta: string | null;
  reused_at: string | null;
  stage: 'on-vessel' | 'mit' | 'yard';
};

const LINES: Record<string, string> = { MAERSK: 'MAERSK', 'CMA CGM': 'CMA CGM', CMA: 'CMA CGM', OOCL: 'OOCL', OOC: 'OOCL', ANL: 'ANL', HAPAG: 'HAPAG', MSC: 'MSC', COSCO: 'COSCO', COS: 'COSCO' };
const isDate = (v: unknown): v is Date => v instanceof Date && !isNaN(+v);
// SheetJS dates come out at local midnight; take the nearest whole day in UTC to avoid timezone slips.
const iso = (d: Date) => new Date(Math.round(+d / 864e5) * 864e5).toISOString().slice(0, 10);

export function parseSheet(buf: ArrayBuffer | Buffer, today: string): { rows: SheetRow[]; complete: Set<string>; skippedOld: number } {
  const wb = XLSX.read(buf, { cellDates: true, type: 'buffer' });
  const ws = wb.Sheets['IMPORT'];
  if (!ws) throw new Error('No IMPORT tab in this workbook');
  const all = XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: null });
  const head = (all[0] ?? []).map((h) => (h == null ? '' : String(h).trim().toUpperCase()));
  const col = (name: string) => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`Column "${name}" is missing from the IMPORT tab`);
    return i;
  };
  const C = {
    group: 1,
    status: col('STATUS'),
    container: col('CONTAINER'),
    eta: col('ETA TO WHARF'),
    mit: col('AT MIT'),
    arrived: col('DATE CONTAINER ARRIVED OBL'),
    line: col('SHIPPING LINE'),
    reuseDate: col('DEHIRE/ REUSE DATE'),
    reuse: head.indexOf('RE-USE / DEHIRE'),
  };
  const cutoff = new Date(Date.parse(today) - 14 * 864e5).toISOString().slice(0, 10);
  const rows: SheetRow[] = [];
  const complete = new Set<string>();
  const seen = new Set<string>();
  let skippedOld = 0;
  for (const r of all.slice(1)) {
    const id = String(r[C.container] ?? '').replace(/\s/g, '').toUpperCase();
    if (!/^[A-Z]{4}\d{7}$/.test(id)) continue;
    if (String(r[C.status] ?? '').trim().toUpperCase() === 'COMPLETE') {
      complete.add(id);
      continue;
    }
    if (seen.has(id)) continue;
    seen.add(id);
    const rd = r[C.reuseDate];
    if (isDate(rd) && iso(rd) < cutoff) {
      skippedOld++;
      continue;
    }
    const group = String(r[C.group] ?? '').trim().toUpperCase();
    const lineRaw = String(r[C.line] ?? '').trim().toUpperCase();
    const eta = isDate(r[C.eta]) ? iso(r[C.eta] as Date) : null;
    const reused = C.reuse >= 0 && String(r[C.reuse] ?? '').toUpperCase().includes('REUSE') && isDate(rd) ? iso(rd) : null;
    const stage = isDate(r[C.arrived]) ? 'yard' : isDate(r[C.mit]) && !(eta && eta > today) ? 'mit' : 'on-vessel';
    rows.push({ id, customer: group === 'MARS' ? 'Mars' : group === 'GEO' ? 'GEO' : null, line: LINES[lineRaw] ?? (lineRaw || null), eta, reused_at: reused, stage });
  }
  return { rows, complete, skippedOld };
}

const STAGE_PLACE = { 'on-vessel': ['on-vessel', 'not-yet-at-mit'], mit: ['mit', 'at-mit'], yard: ['tray', 'tray'] } as const;
const STAGE_RANK: Record<string, number> = { 'on-vessel': 0, mit: 1 }; // anything else = already in the yard or beyond

export type SyncPlan = { ops: Op[]; added: number; moved: number; updated: number; completeStillOnBoard: string[] };

export function planSync(rows: SheetRow[], complete: Set<string>, board: Container[], gatedOut: { id: string; eta: string | null }[] = []): SyncPlan {
  const out = new Set(gatedOut.map((g) => `${g.id}|${g.eta ?? ''}`));
  const at = new Date().toISOString();
  const op = () => ({ opId: crypto.randomUUID(), at });
  const have = new Map(board.map((c) => [c.id, c]));
  const plan: SyncPlan = { ops: [], added: 0, moved: 0, updated: 0, completeStillOnBoard: [] };
  for (const r of rows) {
    const c = have.get(r.id);
    const [zone, slot] = STAGE_PLACE[r.stage];
    if (!c) {
      // Already gated out on the board for this same trip (same ETA): the sheet just hasn't been marked COMPLETE.
      if (out.has(`${r.id}|${r.eta ?? ''}`)) continue;
      plan.ops.push({ ...op(), type: 'gate-in', container: r.id, board: 'import-export', zone, slot, customer: r.customer, line: r.line, eta: r.eta });
      plan.added++;
      continue;
    }
    if (c.board !== 'import-export') continue;
    // Only move forward, and only while it's still at sea or at MIT.
    const cur = STAGE_RANK[c.zone];
    const next = r.stage === 'yard' ? 2 : STAGE_RANK[r.stage];
    if (cur !== undefined && next > cur) {
      plan.ops.push({ ...op(), type: 'move', container: r.id, board: c.board, zone, slot });
      plan.moved++;
    }
    const fields: Extract<Op, { type: 'update' }>['fields'] = {};
    if (r.eta && r.eta !== c.eta) fields.eta = r.eta;
    if (r.line && r.line !== c.line) fields.line = r.line;
    if (r.customer && r.customer !== c.customer) fields.customer = r.customer;
    // Reused on the sheet: the container becomes an export.
    if (r.reused_at && !c.reused_at) fields.reused_at = r.reused_at;
    if (Object.keys(fields).length) {
      plan.ops.push({ ...op(), type: 'update', container: r.id, fields });
      plan.updated++;
    }
  }
  for (const id of complete) if (have.get(id)?.board === 'import-export') plan.completeStillOnBoard.push(id);
  return plan;
}
