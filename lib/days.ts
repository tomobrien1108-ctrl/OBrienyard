import { freeDays } from './config';
import type { Container } from './types';

const DAY = 864e5;
// A container still at import with this many free days left (or fewer) counts as at risk.
export const AT_RISK_DAYS = 3;
// Calendar days in Melbourne time, so the count ticks over at local midnight.
export function todayISO(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Melbourne', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
export function daysBetween(a: string, b: string) {
  return Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / DAY);
}

export type Clock = {
  notArrived: boolean;
  importDays: number | null; // ETA to reuse (or today)
  exportDays: number | null; // since reuse
  free: number | null;
  left: number | null; // free days left (only while still at import)
  level: 'ok' | 'near' | 'over' | null;
};

export function clockFor(c: Container, today = todayISO()): Clock {
  const free = freeDays(c.line, c.customer);
  if (!c.eta) return { notArrived: false, importDays: null, exportDays: c.reused_at ? daysBetween(c.reused_at, today) : null, free, left: null, level: null };
  if (c.eta > today) return { notArrived: true, importDays: null, exportDays: null, free, left: null, level: null };
  const importDays = daysBetween(c.eta, c.reused_at && c.reused_at < today ? c.reused_at : today);
  const exportDays = c.reused_at ? daysBetween(c.reused_at, today) : null;
  const left = free != null && !c.reused_at ? free - importDays : null;
  const level = left == null ? null : left < 0 ? 'over' : left <= 7 ? 'near' : 'ok';
  return { notArrived: false, importDays, exportDays, free, left, level };
}

// The short count shown on a tile: days at export once reused, else days at import.
export function tileDays(c: Container, today = todayISO()): string {
  const k = clockFor(c, today);
  if (k.exportDays != null) return `${k.exportDays}d`;
  if (k.importDays != null) return `${k.importDays}d`;
  return '';
}

export function fmtDate(iso: string) {
  return new Date(iso.length === 10 ? iso + 'T00:00:00' : iso).toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });
}
export function fmtDateTime(iso: string) {
  const d = new Date(iso);
  return d.toLocaleDateString('en-AU', { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString('en-AU', { hour: '2-digit', minute: '2-digit', hour12: false });
}
