import 'server-only';
import crypto from 'node:crypto';
import { getStore } from './store';
import type { Doc } from './dock';
import { mapsLink, siteAddress } from './site';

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

// What a carrier needs on the day. The address and instructions can be changed by a Super user under Carrier booking links.
// The fallback name and rules match SITE and INDUCT in public/dock/app.html (what the driver check-in page shows).
const RULES = [
  'Hi-vis vest and safety boots must be worn at all times outside the truck cab',
  'Site speed limit is 10 km/h. Give way to forklifts and pedestrians',
  'Stay in the driver safe zone while your truck is being loaded or unloaded',
  'Keys out of the ignition and wheels chocked before any loading or unloading starts',
  "Do not enter the warehouse unless escorted by O'Brien staff",
  'No smoking, vaping, drugs or alcohol on site',
  'Report any incident, near miss, spill or damage to the office straight away',
  'In an emergency, go to the assembly point at the front gate and wait for instructions',
];
export function arrivalInfo(l: Record<string, unknown> | null) {
  const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const rules = Array.isArray(l?.induct) ? l.induct.map(text).filter(Boolean) : [];
  const address = siteAddress(l);
  return { site: text(l?.site) || "O'Brien Logistics Barnawartha", address, map: mapsLink(address), info: text(l?.carrierInfo), rules: rules.length ? rules : RULES };
}

// The booking as the carrier gave it, plus where it's up to. No operator, history, staff names or paperwork.
// Notes come from what the carrier wrote (kept in asked), because the office adds its own to the booking's notes.
export function forCarrier(a: Doc) {
  const s = String(a.status);
  const state = s === 'Requested' ? 'waiting' : ['Cancelled', 'No-show'].includes(s) ? 'declined' : s === 'Completed' ? 'done' : 'approved';
  const asked = (a.asked ?? {}) as { date?: string; start?: string; notes?: string };
  const contact = (a.contact as { name?: string } | undefined)?.name;
  const { id, no, task, carrier, supplier, dest, ref, jobref, pallets, ptype, date, start, duration, rego, ttype, driver, phone, created } = a;
  return { id, no, task, carrier, supplier, dest, ref, jobref, pallets, ptype, date, start, duration, rego, ttype, driver, phone, notes: asked.notes, contact, asked: { date: asked.date, start: asked.start }, state, created };
}
