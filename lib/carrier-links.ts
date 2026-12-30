import 'server-only';
import crypto from 'node:crypto';
import { logAdmin } from './dock-log';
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
  await logAdmin(by, `Booking link made for ${carrier || 'any carrier'}`);
  return next;
}

export async function removeCarrierLink(id: string, by: string) {
  const list = await carrierLinks();
  const gone = list.find((l) => l.id === id);
  const next = list.filter((l) => l.id !== id);
  await getStore().setSetting(KEY, next);
  if (gone) await logAdmin(by, `Booking link for ${gone.carrier || 'any carrier'} turned off`);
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
// The fallback name and rules match SITE and INDUCT in public/dock/app.html (what the driver check-in page shows). A line starting with # is a heading.
const RULES = [
  '# Coming on site',
  'Access to site is strictly for authorised personnel only.',
  'No unauthorised children or pets on site.',
  'Trucks MUST enter site through truck entry.',
  'NO plant or heavy vehicles are permitted to enter the car park.',
  'Light vehicles must present to exclusion zone and office for loading.',
  'Declare any illness or symptoms of illness before entering the site.',
  'Warning: CCTV 24 hr video surveillance',
  '# Loading zone and forklifts',
  'A pedestrian shall not enter the loading exclusion zone if the forklift is in operation.',
  'A pedestrian may only enter the exclusion zone with the full knowledge of the forklift driver',
  'A forklift shall only enter or operate in an exclusion zone when there are no pedestrians present in that zone.',
  'Only licensed forklift operators are to operate the forklift.',
  'Under no circumstances is any person to ride on the tines of a forklift.',
  'All operators must wear a seat belt when operating a forklift.',
  'If a pedestrian / driver is not required to be in the exclusion zones (loading zone), then the pedestrian / driver must move to a designated Driver Room or behind the safety barriers!!',
  '# On foot',
  'High visibility vest/shirt and enclosed footwear must be worn whilst on site.',
  'Visitors and pedestrians must use the designated walkways at all times.',
  'Walking on foot through roller doors is prohibited',
  "Do not enter the warehouse unless escorted by O'Brien staff",
  '# Your truck',
  'Site speed limit is 10 km/h. Give way to forklifts and pedestrians',
  'Keys out of the ignition and wheels chocked before any loading or unloading starts',
  '# Smoking, alcohol and drugs',
  'No smoking or vaping on the premises outside of designated zone. Max 2 people at a time.',
  'Alcohol and illicit drugs are not permitted at this workplace',
  '# If something goes wrong',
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
