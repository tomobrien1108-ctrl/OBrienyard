import 'server-only';
import crypto from 'node:crypto';
import * as XLSX from 'xlsx';
import { isValidPlace, type TagKey } from './config';
import type { Container, Op } from './types';

// Reads the "Bunker daily operations" workbook: one tab per day (named like 15-12-26), each with a
// CONTAINER STATUS layout of boxes (Import full Bay 3, Export full Bay 2, Unloaded Bay 1,
// Asphalt 1 and 2, Docks 1-5, GEO, Linfox, Export, Visy 20'). We take the latest day's tab
// (not a future one) and put each container in the matching spot on the board.

export type BunkerSpot = { id: string; board: string; zone: string; slot: string; line: string | null; tag: TagKey | null; cell: string };
export type BunkerParse = { tab: string; spots: BunkerSpot[] };

const SUFFIX_LINE: Record<string, string> = { OC: 'OOCL', OOCL: 'OOCL', CMA: 'CMA CGM', MSK: 'MAERSK', MAERSK: 'MAERSK', ANL: 'ANL' };

// Tab name "15-12-26" or "1-12-26" -> 2026-12-15
export function tabDate(name: string): string | null {
  const m = name.trim().match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{2}|\d{4})$/);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
  const mo = +m[2], d = +m[1];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export function pickTab(names: string[], today: string): string | null {
  const dated = names.map((n) => ({ n, d: tabDate(n) })).filter((x): x is { n: string; d: string } => !!x.d);
  const past = dated.filter((x) => x.d <= today).sort((a, b) => a.d.localeCompare(b.d));
  return past.at(-1)?.n ?? null;
}

// Cell fill colour -> loading colour (green this week, blue next week, orange dehire).
function tagFromRgb(rgb: string | undefined): TagKey | null {
  if (!rgb || !/^[0-9A-F]{6,8}$/i.test(rgb)) return null;
  const h = rgb.slice(-6);
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max - min < 40) return null; // white / grey / black
  let hue = 0;
  if (max === r) hue = ((g - b) / (max - min)) * 60;
  else if (max === g) hue = (2 + (b - r) / (max - min)) * 60;
  else hue = (4 + (r - g) / (max - min)) * 60;
  if (hue < 0) hue += 360;
  // Orange (dehire) is no longer a loading colour on the board.
  if (hue >= 65 && hue < 160) return 'this'; // green
  if (hue >= 180 && hue < 250) return 'next'; // blue
  return null;
}

const INTERSTATE_ONLY = new Set(['visy']); // spots that only exist on the Interstate/Rail board
const norm = (v: unknown) => String(v ?? '').trim().toUpperCase().replace(/\s+/g, ' ');

// The spot named in the cell next to a container (ASPHALT 1, DOCK 4, LINFOX, GEO, EXPORT, VISY 20").
function spotFromLabel(t: string): [string, string] | null {
  let m;
  if ((m = t.match(/^ASPHALT\s*([12])$/))) return ['asphalt', `asphalt-${m[1]}`];
  if ((m = t.match(/^DOCK\s*([1-5])$/))) return ['dock', `dock-${m[1]}`];
  if (t === 'LINFOX') return ['at-customer', 'linfox'];
  if (t === 'GEO') return ['at-customer', 'geofabrics'];
  if (t === 'EXPORT') return ['export', 'packed'];
  if (/VISY|^20['"”’]*$/.test(t)) return ['visy', 'visy-20']; // interstate
  return null;
}

// The spot named by a box's header (IMPORT FULL | BAY 3, UNLOADED | BAY 1, LINFOX, VISY 20' ...).
function spotFromHeader(left: string, right: string): [string, string] | null {
  const bay = right.match(/^BAY\s*([1-3])$/);
  if (bay) return ['import', `bay-${bay[1]}`]; // Bay 1: QUBU go interstate, see below
  if (right === 'M/T' || right === 'MT') return ['asphalt', ''];
  if (right === 'DOCK') return ['dock', ''];
  return spotFromLabel(left);
}

export function parseBunker(buf: ArrayBuffer | Buffer, today: string): BunkerParse {
  const wb = XLSX.read(buf, { type: 'buffer', cellStyles: true });
  const tab = pickTab(wb.SheetNames, today);
  if (!tab) throw new Error('No day tab (like 15-12-26) found in the Bunker workbook');
  const ws = wb.Sheets[tab];
  const range = XLSX.utils.decode_range(ws['!ref'] ?? 'A1:A1');
  const text = (r: number, c: number) => norm(ws[XLSX.utils.encode_cell({ r, c })]?.v);

  // Box headers per column, top to bottom.
  const headers = new Map<number, { r: number; spot: [string, string] | null }[]>();
  for (let r = range.s.r; r <= range.e.r; r++)
    for (let c = range.s.c; c <= range.e.c; c++) {
      const t = text(r, c);
      if (!t || /^[A-Z]{4}\d{7}/.test(t.replace(/\s/g, ''))) continue;
      const right = text(r, c + 1);
      const isHeader = /^(IMPORT FULL|EXPORT FULL|UNLOADED|CONTAINER|LINFOX|GEO|EXPORT|VISY)/.test(t) && (!!right.match(/^(BAY|M\/T|MT|DOCK)/) || /^(LINFOX|GEO|EXPORT|VISY)/.test(t));
      if (!isHeader) continue;
      // A label cell in a list (e.g. "EXPORT" to the right of a container) isn't a header.
      const leftCell = text(r, c - 1);
      if (/^[A-Z]{4}\d{7}/.test(leftCell.replace(/\s/g, ''))) continue;
      if (!headers.has(c)) headers.set(c, []);
      headers.get(c)!.push({ r, spot: spotFromHeader(t, right) });
    }

  const spots: BunkerSpot[] = [];
  const seen = new Set<string>();
  for (let r = range.s.r; r <= range.e.r; r++)
    for (let c = range.s.c; c <= range.e.c; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const m = text(r, c).replace(/\s+/g, '').match(/^([A-Z]{4}\d{7})(?:-([A-Z]+))?/);
      if (!m || seen.has(m[1])) continue;
      const head = (headers.get(c) ?? []).filter((h) => h.r < r).at(-1)?.spot ?? null;
      let spot = spotFromLabel(text(r, c + 1));
      if (!spot && head && head[1]) spot = head;
      if (!spot) continue;
      // QUBU (GEO interstate) containers in Bay 1, and Visy 20', are interstate. Everything else is Import/Export.
      const interstate = INTERSTATE_ONLY.has(spot[0]) || (spot[0] === 'import' && spot[1] === 'bay-1' && m[1].startsWith('QUBU'));
      seen.add(m[1]);
      const cell = ws[addr] as XLSX.CellObject & { s?: { fgColor?: { rgb?: string }; patternType?: string } };
      spots.push({ id: m[1], board: interstate ? 'interstate' : 'import-export', zone: spot[0], slot: spot[1], line: m[2] ? SUFFIX_LINE[m[2]] ?? null : null, tag: tagFromRgb(cell?.s?.fgColor?.rgb), cell: addr });
    }
  return { tab, spots };
}

export type BunkerPlan = { ops: Op[]; placed: number; added: number; already: number; tagged: number; toPlace: number; otherBoard: string[] };

// Yard spots the Bunker sheet covers. A container in one of these that isn't on today's tab goes back to "To place".
const MIRRORED = new Set(['import', 'asphalt', 'dock', 'at-customer', 'export']);

export function planBunker(spots: BunkerSpot[], board: Container[]): BunkerPlan {
  const have = new Map(board.map((c) => [c.id, c]));
  const at = new Date().toISOString();
  const op = () => ({ opId: crypto.randomUUID(), at });
  const plan: BunkerPlan = { ops: [], placed: 0, added: 0, already: 0, tagged: 0, toPlace: 0, otherBoard: [] };
  const moves: Op[] = [];
  for (const s of spots) {
    const c = have.get(s.id);
    if (!c) {
      moves.push({ ...op(), type: 'gate-in', container: s.id, board: s.board, zone: s.zone, slot: s.slot, line: s.line, tag: s.board === 'import-export' ? s.tag : null });
      plan.added++;
      continue;
    }
    // A container already on the Interstate/Rail board stays there if that board has this spot too.
    const target = c.board === 'interstate' && isValidPlace('interstate', s.zone, s.slot) ? 'interstate' : s.board;
    if (c.board === target && c.zone === s.zone && c.slot === s.slot) plan.already++;
    else {
      moves.push({ ...op(), type: 'move', container: s.id, board: target, zone: s.zone, slot: s.slot });
      plan.placed++;
    }
    const fields: Extract<Op, { type: 'update' }>['fields'] = {};
    if (s.tag && s.tag !== c.tag && s.board === 'import-export') fields.tag = s.tag;
    if (s.line && !c.line) fields.line = s.line;
    if (Object.keys(fields).length) {
      plan.ops.push({ ...op(), type: 'update', container: s.id, fields });
      if (fields.tag) plan.tagged++;
    }
  }
  const onSheet = new Set(spots.map((s) => s.id));
  for (const c of board)
    if (((c.board === 'import-export' && MIRRORED.has(c.zone)) || (c.board === 'interstate' && (MIRRORED.has(c.zone) || INTERSTATE_ONLY.has(c.zone)))) && !onSheet.has(c.id)) {
      moves.push({ ...op(), type: 'move', container: c.id, board: c.board, zone: 'tray', slot: 'tray' });
      plan.toPlace++;
    }
  // Moves out of a dock first, so a dock freed today can take the next container.
  moves.sort((a, b) => Number(have.get(b.container)?.zone === 'dock') - Number(have.get(a.container)?.zone === 'dock'));
  plan.ops.unshift(...moves);
  return plan;
}
