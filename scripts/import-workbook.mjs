#!/usr/bin/env node
// One-off import of the open containers from the CONTAINERS 2026 workbook (IMPORT sheet).
//
//   node scripts/import-workbook.mjs "CONTAINERS 2026 SOMERTON.xlsx"          -> preview only, writes import-output/preview.csv
//   node scripts/import-workbook.mjs "CONTAINERS 2026 SOMERTON.xlsx" --apply  -> loads them into the database
//
// Rules agreed with Tom:
// - Only open rows (STATUS is not COMPLETE). Completed rows stay in the workbook as history.
// - Customer from column B (MARS -> Mars, GEO -> GEO). Free days come from the app's rules (GEO 7, OOCL 28, others 21).
// - Where it goes:
//     no "AT MIT" date yet, or ETA still in the future  -> On Vessel
//     at MIT, not yet arrived at O'Briens              -> MIT
//     arrived at O'Briens                              -> "To place" (staff drag it to its bay on day one,
//                                                          because the workbook doesn't say which bay)
// - Containers reused or dehired more than 14 days ago are left out (they're almost always gone).
// - Containers already on the board are skipped, so running it twice is safe.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import XLSX from 'xlsx';

const [file, flag] = process.argv.slice(2);
if (!file) {
  console.error('Usage: node scripts/import-workbook.mjs <workbook.xlsx> [--apply]');
  process.exit(1);
}

const wb = XLSX.read(fs.readFileSync(file), { cellDates: true });
const ws = wb.Sheets['IMPORT'];
if (!ws) throw new Error('No IMPORT sheet in this workbook');
const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null });
const head = rows[0].map((h) => (h == null ? '' : String(h).trim().toUpperCase()));
const col = (name) => {
  const i = head.indexOf(name);
  if (i < 0) throw new Error(`Column "${name}" not found in IMPORT sheet`);
  return i;
};
const C = {
  group: 1, // column B: MARS / GEO
  status: col('STATUS'),
  container: col('CONTAINER'),
  eta: col('ETA TO WHARF'),
  mit: col('AT MIT'),
  arrived: col('DATE CONTAINER ARRIVED OBL'),
  line: col('SHIPPING LINE'),
  reuseDate: col('DEHIRE/ REUSE DATE'),
  reuse: head.indexOf('RE-USE / DEHIRE'),
};

const isDate = (v) => v instanceof Date && !isNaN(v);
// SheetJS gives dates at local midnight; format in local time so the day doesn't shift.
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const today = iso(new Date());
const cutoff = iso(new Date(Date.now() - 14 * 864e5));
let skippedOld = 0;
const LINES = { MAERSK: 'MAERSK', 'CMA CGM': 'CMA CGM', CMA: 'CMA CGM', OOCL: 'OOCL', OOC: 'OOCL', ANL: 'ANL', HAPAG: 'HAPAG', MSC: 'MSC', COSCO: 'COSCO', COS: 'COSCO' };

const out = [];
const seen = new Set();
for (const r of rows.slice(1)) {
  const id = String(r[C.container] ?? '').replace(/\s/g, '').toUpperCase();
  if (!/^[A-Z]{4}\d{7}$/.test(id)) continue;
  const status = String(r[C.status] ?? '').trim().toUpperCase();
  if (status === 'COMPLETE') continue;
  if (seen.has(id)) continue;
  seen.add(id);
  if (isDate(r[C.reuseDate]) && iso(r[C.reuseDate]) < cutoff) {
    skippedOld++;
    continue;
  }

  const group = String(r[C.group] ?? '').trim().toUpperCase();
  const customer = group === 'MARS' ? 'Mars' : group === 'GEO' ? 'GEO' : null;
  const lineRaw = String(r[C.line] ?? '').trim().toUpperCase();
  const line = LINES[lineRaw] ?? (lineRaw || null);
  const eta = isDate(r[C.eta]) ? iso(r[C.eta]) : null;
  const atMit = isDate(r[C.mit]);
  const arrived = isDate(r[C.arrived]);
  const reused = C.reuse >= 0 && String(r[C.reuse] ?? '').toUpperCase().includes('REUSE') && isDate(r[C.reuseDate]) ? iso(r[C.reuseDate]) : null;
  const notes = [r[C.mit], r[C.arrived], r[C.status]].filter((v) => v != null && !isDate(v) && String(v).trim() && !['EXPORT'].includes(String(v).trim().toUpperCase())).map((v) => String(v).trim()).join(' · ') || null;

  let zone, slot;
  if (arrived) [zone, slot] = ['tray', 'tray'];
  else if (atMit && !(eta && eta > today)) [zone, slot] = ['mit', 'at-mit'];
  else [zone, slot] = ['on-vessel', 'not-yet-at-mit'];

  out.push({ id, board: 'import-export', zone, slot, customer, line, tag: null, eta, reused_at: reused, notes });
}

const count = (z) => out.filter((c) => c.zone === z).length;
console.log(`Open containers found: ${out.length} (left out ${skippedOld} reused or dehired before ${cutoff})`);
console.log(`  On Vessel: ${count('on-vessel')}   MIT: ${count('mit')}   To place (in the yard): ${count('tray')}`);
console.log(`  Mars: ${out.filter((c) => c.customer === 'Mars').length}   GEO: ${out.filter((c) => c.customer === 'GEO').length}`);

fs.mkdirSync('import-output', { recursive: true });
const csv = ['container,where,customer,line,eta,reused,notes', ...out.map((c) => [c.id, c.zone, c.customer ?? '', c.line ?? '', c.eta ?? '', c.reused_at ?? '', (c.notes ?? '').replace(/,/g, ';')].join(','))].join('\n');
fs.writeFileSync(path.join('import-output', 'preview.csv'), csv);
console.log('Preview written to import-output/preview.csv');

if (flag !== '--apply') {
  console.log('Nothing loaded. Run again with --apply to load into the database.');
  process.exit(0);
}

const { createClient } = await import('@supabase/supabase-js');
const url = process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) throw new Error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY first');
const db = createClient(url, key, { auth: { persistSession: false } });

const { data: existing, error: e1 } = await db.from('containers').select('id').eq('active', true);
if (e1) throw e1;
const have = new Set(existing.map((x) => x.id));
const fresh = out.filter((c) => !have.has(c.id));
console.log(`Already on the board: ${out.length - fresh.length}. Loading: ${fresh.length}`);
if (!fresh.length) process.exit(0);

const now = new Date().toISOString();
const { error: e2 } = await db.from('containers').upsert(fresh.map((c) => ({ ...c, active: true, updated_at: now, updated_by: 'Workbook import' })));
if (e2) throw e2;
const { error: e3 } = await db.from('movements').insert(
  fresh.map((c) => ({ op_id: crypto.randomUUID(), container_id: c.id, board: c.board, action: 'gate-in', from_place: null, to_place: `${c.zone}/${c.slot}`, detail: 'Imported from workbook', staff_name: 'Workbook import', at: now }))
);
if (e3) throw e3;
console.log('Done.');
