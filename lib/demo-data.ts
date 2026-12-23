// Sample data for demo mode only (no database connected). Taken from the 11-12-26 mockup.
import type { Container } from './types';
import type { TagKey } from './config';

export const demoStaff: { id: string; name: string; packer_id?: string | null; mobile?: string | null; pin: string; can_move: boolean; is_admin: boolean; active?: boolean; email?: string | null; password?: string | null; dock_role?: string | null; yard_access?: boolean | null; portal_access?: boolean | null }[] = [
  { id: 'demo-tom', name: 'Tom', pin: '1234', can_move: true, is_admin: true },
  { id: 'demo-yard1', name: 'Yard 1', pin: '1234', can_move: true, is_admin: false },
  { id: 'demo-yard2', name: 'Yard 2', pin: '1234', can_move: true, is_admin: false },
  { id: 'demo-forklift', name: 'Forklift 1', pin: '1234', can_move: false, is_admin: false, dock_role: 'forklift', yard_access: false, portal_access: false },
  { id: 'demo-office', name: 'Office (view only)', pin: '1234', can_move: false, is_admin: false },
];

type Row = [id: string, line: string, customer: string | null, board: string, zone: string, slot: string, tag?: TagKey | null, eta?: string, reused?: string];

const rows: Row[] = [
  ['CSNU5579019', 'OOCL', 'Mars', 'import-export', 'on-vessel', 'not-yet-at-mit', null, '2026-12-07'],
  ['OOLU6886613', 'OOCL', 'Mars', 'import-export', 'on-vessel', 'not-yet-at-mit', null, '2026-12-07'],
  ['CSGU6473188', 'OOCL', 'Mars', 'import-export', 'on-vessel', 'not-yet-at-mit', null, '2026-12-07'],
  ['BSIU9569166', 'OOCL', 'Mars', 'import-export', 'on-vessel', 'not-yet-at-mit', null, '2026-12-07'],
  ['FFAU5491635', 'OOCL', 'Mars', 'import-export', 'on-vessel', 'not-yet-at-mit', null, '2026-12-09'],
  ['OOLU6799000', 'OOCL', 'Mars', 'import-export', 'on-vessel', 'not-yet-at-mit', null, '2026-12-09'],
  ['TRHU5795845', 'OOCL', 'Mars', 'import-export', 'mit', 'at-mit', null, '2026-11-28'],
  ['QUBU9101250', 'ANL', 'GEO', 'interstate', 'import', 'bay-1', null, '2026-12-01'],
  ['OOCU6323280', 'OOCL', 'Mars', 'import-export', 'import', 'bay-2', 'this', '2026-11-28', '2026-12-07'],
  ['FFAU6377592', 'OOCL', 'Mars', 'import-export', 'import', 'bay-2', 'this', '2026-11-28', '2026-12-04'],
  ['OOCU8684425', 'OOCL', 'Mars', 'import-export', 'import', 'bay-2', 'this', '2026-11-28', '2026-12-04'],
  ['OOCU9072682', 'OOCL', 'Mars', 'import-export', 'import', 'bay-2', 'next', '2026-12-09'],
  ['CSNU6721386', 'OOCL', 'Mars', 'import-export', 'import', 'bay-3', 'next', '2026-12-09'],
  ['MRSU6873560', 'MAERSK', 'Mars', 'import-export', 'import', 'bay-3', null, '2026-11-08'],
  ['CBHU9436390', 'OOCL', 'Mars', 'import-export', 'dock', 'dock-4', 'next', '2026-12-09'],
  ['TIIU7196538', 'OOCL', 'Mars', 'import-export', 'at-customer', 'linfox', null, '2026-11-20'],
  ['TCKU7785766', 'OOCL', 'Mars', 'import-export', 'export', 'packed', 'this', '2026-11-20', '2026-12-10'],
  ['TCLU9457953', 'CMA CGM', 'Mars', 'import-export', 'mit-exports', 'at-mit', 'next', '2026-12-01', '2026-12-11'],
  ['MRSU8729802', 'MAERSK', 'Mars', 'import-export', 'mit-exports', 'at-mit', null, '2026-12-01'],
  ['CMAU6125740', 'CMA CGM', 'Mars', 'import-export', 'mit-exports', 'at-mit', null, '2026-12-01'],
  ['MRSU6727610', 'MAERSK', 'Mars', 'import-export', 'mit-exports', 'at-mit', null, '2026-12-01'],
  ['CAAU7002004', 'MAERSK', 'Mars', 'import-export', 'mit-exports', 'at-mit', null, '2026-12-01'],
  ['QUBU9102889', 'ANL', 'GEO', 'interstate', 'import', 'bay-1'],
  ['CBHU5867486', 'Visy', null, 'interstate', 'visy', 'visy-20'],
  ['RWLU8354630', 'Visy', null, 'interstate', 'visy', 'visy-20'],
  ['RWLU8381682', 'Visy', null, 'interstate', 'visy', 'visy-20'],
];

export function demoContainers(): Container[] {
  const now = new Date().toISOString();
  return rows.map(([id, line, customer, board, zone, slot, tag, eta, reused]) => ({
    id, line, customer, board, zone, slot, tag: tag ?? null, eta: eta ?? null, reused_at: reused ?? null, notes: null, updated_at: now, updated_by: 'Demo',
  }));
}
