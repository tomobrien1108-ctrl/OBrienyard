import 'server-only';
import { receiptRule } from './carrier-receipt';
import { COLS, dayBefore, dayReport, longDay } from './day-report';
import { isDoc, type DocEvent } from './dock-docs';
import { isEvent, newRow, queue, ruleMatches, type NotifyEvent } from './dock-notify';
import type { Outgoing } from './gmail';
import { partsText, type MailPart } from './mail-layout';
import { getStore } from './store';
import { yardNow } from './tv';

// File exports: who gets which bookings as an Excel file, and when. Like File Export Setup in .wms.
// The daily ones are here. The ones set off by a booking, and the queue and log for all of them, are in lib/dock-notify.ts.

export const DAILY = 'daily';
export type DayCond = { is: number; not: boolean } | null; // not: every day except this one
export type ExportDef = {
  id: string;
  customer: string; // blank: all
  carrier: string;
  carriers?: string[]; // carrier receipts only (lib/carrier-receipt.ts): any of these
  tasks: string[]; // none: all. The names in TASKS
  type: typeof DAILY | NotifyEvent | DocEvent;
  time: string; // daily only, on the half hour
  to: string[];
  dow: DayCond; // 0 is Sunday
  dom: DayCond;
  columns: string[];
  on: boolean;
};

const KEY = 'dock_exports';
export const allColumns = () => COLS.map(([k]) => k);
export const TASKS = ['Load', 'Unload', 'Container unload', 'Cross-dock unload', 'Cross-dock load', 'Cross-dock', 'Task'];
// Exports used to have one task, and Load on its own took in cross-dock loads too. Ticking every one is the same as none.
export function taskList(r: { tasks?: unknown; task?: unknown }): string[] {
  const had = Array.isArray(r.tasks) ? r.tasks : r.task === 'Load' ? ['Load', 'Cross-dock load'] : [r.task];
  const list = TASKS.filter((t) => had.includes(t));
  return list.length === TASKS.length ? [] : list;
}
export const getExports = async () => ((await getStore().getSetting<(ExportDef & { task?: string })[]>(KEY)) ?? []).map(({ task, ...r }): ExportDef => ({ ...r, tasks: taskList({ tasks: r.tasks, task }) }));
export const setExports = (l: ExportDef[]) => getStore().setSetting(KEY, l);
// Everything a booking save can set off: the exports, and the receipts emailed to carriers.
export const eventRules = async () => (await Promise.all([getExports(), receiptRule()])).flat();
export const isType = (t: unknown): t is ExportDef['type'] => t === DAILY || isEvent(t) || isDoc(t);

// Both conditions have to allow the day (Melbourne time) it's sent on.
export function onThisDay(r: Pick<ExportDef, 'dow' | 'dom'>, date = yardNow().date) {
  const ok = (c: DayCond, v: number) => !c || (c.is === v) !== c.not;
  return ok(r.dow, new Date(date + 'T12:00:00Z').getUTCDay()) && ok(r.dom, Number(date.slice(8)));
}

// A slot is the day and time a daily file was due, e.g. "2026-12-31 02:00".
export const isDailySlot = (s: string) => /^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(s);
const LATE_MINS = 8 * 60; // how late one can still start, e.g. if the site was down
const covers = (slot: string) => (slot.slice(11) < '12:00' ? dayBefore(slot.slice(0, 10)) : slot.slice(0, 10));

function lastSlot(time: string, now = new Date()) {
  const y = yardNow(now);
  const at = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
  const late = y.mins - at;
  return late >= 0 ? { slot: `${y.date} ${time}`, late } : { slot: `${dayBefore(y.date)} ${time}`, late: late + 1440 };
}

const row = (r: ExportDef, slot: string) => newRow(r, { appt_id: DAILY, event: DAILY, dedupe: slot, no: null });

// Puts the daily files that are due in the queue. One that's already there is left alone.
export async function queueDaily() {
  const rows = (await getExports())
    .filter((r) => r.on && r.type === DAILY)
    .map((r) => ({ r, ...lastSlot(r.time) }))
    .filter((x) => x.late < LATE_MINS && onThisDay(x.r, x.slot.slice(0, 10)))
    .map((x) => row(x.r, x.slot));
  if (rows.length) await queue(rows);
}

// Added, turned on or given a new time just after that time: start at the next one, rather than emailing people within minutes.
export async function startNext(r: ExportDef, was: ExportDef | undefined) {
  if (!r.on || r.type !== DAILY || (was?.on && was.type === DAILY && was.time === r.time)) return;
  const { slot, late } = lastSlot(r.time);
  if (late < LATE_MINS && onThisDay(r, slot.slice(0, 10))) await queue([{ ...row(r, slot), status: 'skipped', error: `Set up after ${r.time}, so it starts at the next one.` }]);
}

export async function dailyMail(r: ExportDef, slot = lastSlot(r.time).slot): Promise<Omit<Outgoing, 'to'>> {
  const day = covers(slot);
  const x = await dayReport(day, r.columns, (a) => ruleMatches(r, a));
  const who = r.customer ? ` for ${r.customer}` : '';
  const parts: MailPart[] = x.total
    ? [`The dock bookings${who} on ${longDay(day)} are attached.`, { rows: [['Bookings', String(x.total)], ['Completed', String(x.done)], ['Pallets on completed jobs', String(x.pallets)]] }]
    : [`There were no dock bookings${who} on ${longDay(day)}. The attached file is empty.`];
  return {
    subject: `Dock bookings${who}: ${longDay(day)}`,
    parts,
    text: partsText(parts),
    attachments: [{ filename: `Dock bookings ${day}.xlsx`, content: x.content }],
  };
}
