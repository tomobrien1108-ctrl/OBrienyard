import 'server-only';
import crypto from 'node:crypto';
import { getStore } from './store';
import type { Doc } from './dock';

// Booking links for carriers: anyone with the link can send booking requests, without signing in.
// The random code in the link is the only key, so the list is kept in the server's settings,
// not in the dock lists (those go to every signed-in screen).
export type CarrierLink = { id: string; token: string; carrier: string; by: string; at: string }; // carrier '': any carrier
const KEY = 'dock-carrier-links';

export async function carrierLinks(): Promise<CarrierLink[]> {
  const v = await getStore().getSetting<CarrierLink[]>(KEY);
  return Array.isArray(v) ? v : [];
}

// One link per carrier (and one for any carrier): asking again gives back the same one.
export async function addCarrierLink(carrier: string, by: string) {
  const list = await carrierLinks();
  if (list.some((l) => l.carrier.toLowerCase() === carrier.toLowerCase())) return list;
  const next = [...list, { id: crypto.randomUUID(), token: crypto.randomBytes(16).toString('base64url'), carrier, by, at: new Date().toISOString() }];
  await getStore().setSetting(KEY, next);
  return next;
}

export async function removeCarrierLink(id: string) {
  const next = (await carrierLinks()).filter((l) => l.id !== id);
  await getStore().setSetting(KEY, next);
  return next;
}

export async function findCarrierLink(token: unknown): Promise<CarrierLink | null> {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(token)) return null;
  return (await carrierLinks()).find((l) => l.token === token) ?? null;
}

// ---- What a carrier may ask for and see ----

export const BOOK_AHEAD_DAYS = 90;
export const MAX_PER_HOUR = 20; // requests from one link

const sydney = (d: Date) => ({
  date: d.toLocaleDateString('en-CA', { timeZone: 'Australia/Sydney' }),
  time: d.toLocaleTimeString('en-GB', { timeZone: 'Australia/Sydney', hour: '2-digit', minute: '2-digit' }),
});
export const bookingDays = () => ({ from: sydney(new Date()).date, to: sydney(new Date(Date.now() + BOOK_AHEAD_DAYS * 86400000)).date });

// Why this day and time can't be asked for, or null if it can.
export function whenProblem(date: unknown, start: unknown): string | null {
  const d = String(date ?? '');
  const t = String(start ?? '');
  const real = /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().slice(0, 10) === d;
  if (!real || !/^([01]\d|2[0-3]):(00|15|30|45)$/.test(t)) return 'Pick the day and time you would like.';
  const { from, to } = bookingDays();
  const now = sydney(new Date());
  if (d < from || (d === from && t <= now.time)) return 'That time has already passed. Pick a later one.';
  if (d > to) return `Bookings can be made up to ${BOOK_AHEAD_DAYS} days ahead.`;
  return null;
}

// Only what the carrier sent, plus where it's up to. No bay, history, staff names or paperwork.
export function forCarrier(a: Doc) {
  const s = String(a.status);
  const state = s === 'Requested' ? 'waiting' : ['Cancelled', 'No-show'].includes(s) ? 'declined' : s === 'Completed' ? 'done' : 'approved';
  return { id: a.id, no: a.no, task: a.task, carrier: a.carrier, ref: a.ref, date: a.date, start: a.start, duration: a.duration, asked: a.asked, state, created: a.created };
}
