import 'server-only';
import { senders } from './carrier-mail';
import { dayBefore, dayReport, longDay } from './day-report';
import { addresses } from './dock-mail';
import { getStore } from './store';
import { yardNow } from './tv';

// Emails the Excel of yesterday's work once a day, from 02:00 Melbourne time.
// Runs from the 5-minute timer only (app/api/dock/mail/cron), so it goes whether or not anyone has the app open.

export type ReportSettings = { on: boolean; to: string };
// The latest day it tried to send. at: when. While sending is true no other run starts one.
export type ReportRun = { day: string; at: string; ok: boolean; sending?: boolean; skipped?: boolean; to?: string; total?: number; error?: string };
const SETTINGS_KEY = 'dock-day-report';
const RUN_KEY = 'dock-day-report-last';
const FROM = 2 * 60;
const UNTIL = 10 * 60; // if it can't be sent, keep trying until then
const STUCK_MS = 10 * 60e3; // a run cut off part way is tried again after this

export const getReport = async () => (await getStore().getSetting<ReportSettings>(SETTINGS_KEY)) ?? { on: false, to: '' };
export const lastReport = () => getStore().getSetting<ReportRun>(RUN_KEY);
const saveRun = (r: ReportRun) => getStore().setSetting(RUN_KEY, r);

export async function setReport(s: ReportSettings) {
  const was = await getReport();
  await getStore().setSetting(SETTINGS_KEY, s);
  // Turned on between 02:00 and 10:00: start tomorrow, rather than emailing everyone within minutes.
  const now = yardNow(), day = dayBefore(now.date);
  if (s.on && !was.on && now.mins >= FROM && now.mins < UNTIL && (await lastReport())?.day !== day) await saveRun({ day, at: new Date().toISOString(), ok: false, skipped: true });
}

async function email(day: string, to: string[], test = false) {
  const r = await dayReport(day);
  const n = (k: number, one: string) => `${k} ${one}${k === 1 ? '' : 's'}`;
  const text = `${test ? 'This is a test.\n\n' : ''}${r.total ? `The dock work for ${longDay(day)} is attached.\n\n${n(r.total, 'booking')}, ${r.done} completed.\n${n(r.pallets, 'pallet')} on the completed jobs.` : `There were no dock bookings for ${longDay(day)}. The attached file is empty.`}\n\nO'Brien Logistics\nThis is an automatic email from the dock bookings app.`;
  const mail = { to, subject: `${test ? 'TEST: ' : ''}Dock work for ${longDay(day)}`, text, attachments: [{ filename: r.filename, content: r.content }] };
  let error = "Emailing isn't set up yet. Check the mailbox under Warehouse booking emails.";
  for (const s of await senders()) {
    try {
      await s.send(mail);
      return { total: r.total };
    } catch (e) {
      console.error('[day report]', s.from, e);
      error = e instanceof Error ? e.message : String(e);
    }
  }
  return { error };
}

export async function sendDayReport(now = new Date()) {
  const { date, mins } = yardNow(now);
  if (mins < FROM || mins >= UNTIL) return 'not due';
  const s = await getReport();
  const to = addresses(s.to);
  if (!s.on || !to?.length) return 'off';
  const day = dayBefore(date);
  const last = await lastReport();
  if (last?.day === day && (last.ok || last.skipped || (last.sending && now.getTime() - Date.parse(last.at) < STUCK_MS))) return 'done';
  const run = { day, at: now.toISOString(), to: to.join(', ') };
  await saveRun({ ...run, ok: false, sending: true });
  const r = await email(day, to).catch((e) => (console.error('[day report]', e), { error: 'The Excel file could not be made.' }));
  await saveRun({ ...run, ok: !('error' in r), ...r });
  return 'error' in r ? 'failed' : 'sent';
}

export const testReport = (day: string, to: string[]) => email(day, to, true);
