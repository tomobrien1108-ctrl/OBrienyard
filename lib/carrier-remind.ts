import 'server-only';
import { plain, sendToCarrier } from './carrier-mail';
import { todayISO } from './days';
import { dockStore, type Doc } from './dock';
import { addresses } from './dock-mail';
import { siteAddress } from './site';
import { getStore } from './store';

// The day before a load goes out, at 14:00, email its carrier if the booking still has no pick-up time.
// Runs from the 5-minute timer only (app/api/dock/mail/cron), so two devices can never both send one.

export type RemindSettings = { on: boolean; replyTo: string };
// The latest day it ran. sent and failed are booking ids; done means there's nothing left to try that day.
export type RemindRun = { day: string; sent: string[]; failed: string[]; done: boolean };
const SETTINGS_KEY = 'dock-remind';
const RUN_KEY = 'dock-remind-last';
const FROM_HOUR = 14;
const UNTIL_HOUR = 17; // keep trying a failed email until then

export const getRemind = async () => (await getStore().getSetting<RemindSettings>(SETTINGS_KEY)) ?? { on: false, replyTo: '' };
export const lastRun = () => getStore().getSetting<RemindRun>(RUN_KEY);
const saveRun = (r: RemindRun) => getStore().setSetting(RUN_KEY, r);

const hour = (now: Date) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Australia/Melbourne', hour: '2-digit', hourCycle: 'h23' }).format(now));
export const isLate = (now = new Date()) => hour(now) >= FROM_HOUR;
const dayAfter = (iso: string) => new Date(Date.parse(iso + 'T12:00:00Z') + 864e5).toISOString().slice(0, 10);

export async function setRemind(s: RemindSettings) {
  const was = await getRemind();
  await getStore().setSetting(SETTINGS_KEY, s);
  // Turned on after 14:00: start tomorrow, rather than emailing carriers within minutes.
  const day = todayISO();
  if (s.on && !was.on && isLate() && (await lastRun())?.day !== day) await saveRun({ day, sent: [], failed: [], done: true });
}

type Reminder = { carrier: string; to: string[]; ids: string[]; nos: unknown[]; subject: string; text: string };
type Problem = { id: string; no: unknown; carrier: string; why: string };

const longDate = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });

function compose(date: string, loads: Doc[], address: string) {
  const one = loads.length === 1;
  const blocks = loads.map((a) =>
    [
      ['Booking number', a.no],
      ['PO / reference', plain(a.ref)],
      ['Your job reference', plain(a.jobref)],
      ['Customer', plain(a.supplier)],
      ['Destination', plain(a.dest)],
      ['Pallets', a.pallets],
    ]
      .filter(([, v]) => v !== '' && v != null)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')
  );
  return {
    subject: one ? `Pick-up time needed for ${longDate(date)}: booking ${loads[0].no}` : `Pick-up times needed for ${longDate(date)}: ${loads.length} bookings`,
    text: `Hello,

${one ? 'This load is' : 'These loads are'} booked to go out tomorrow, ${longDate(date)}, but we don't have a pick-up time from you yet.

${blocks.join('\n\n')}

Please reply to this email with your pick-up time${one ? '' : ' for each booking'}.

Pick up from: ${address}

O'Brien Logistics
This is an automatic reminder. If you've already told us the time, please reply with it again so we can update the booking.`,
  };
}

const OVER = ['Cancelled', 'No-show', 'Completed'];

// Tomorrow's loads with no time: one email per carrier (a booking may have no carrier, only a contact), and the loads that can't be emailed about.
export async function plan(now = new Date(), skip: string[] = []) {
  const date = dayAfter(todayISO(now));
  const { appts, lists } = await dockStore().window(date, date);
  const contacts = Object.entries(((lists?.contacts as { carriers?: Record<string, { email?: string }> } | undefined)?.carriers ?? {}));
  const name = (v: unknown) => String(v ?? '').trim();
  const emailOf = (carrier: string) => (carrier && contacts.find(([n]) => name(n).toLowerCase() === carrier.toLowerCase())?.[1]?.email) || '';
  const groups = new Map<string, { carrier: string; to: string[]; loads: Doc[] }>();
  const problems: Problem[] = [];
  const loads = appts
    .filter((a) => a.task === 'Load' && !a.start && !OVER.includes(String(a.status)) && !(a.steps as { arrived?: unknown } | undefined)?.arrived && !skip.includes(a.id))
    .sort((a, b) => Number(a.no) - Number(b.no));
  for (const a of loads) {
    const carrier = name(a.carrier);
    const to = addresses(emailOf(carrier) || name((a.contact as { email?: string } | undefined)?.email));
    const why = a.status === 'Requested' ? 'the booking is still waiting for approval' : !to ? "the carrier's email address doesn't look right" : to.length ? '' : carrier ? 'there is no email address for this carrier' : 'no carrier is set on the booking';
    if (why || !to) {
      problems.push({ id: a.id, no: a.no, carrier, why });
      continue;
    }
    const k = carrier.toLowerCase() + '|' + to.join();
    const g = groups.get(k) ?? { carrier, to, loads: [] };
    g.loads.push(a);
    groups.set(k, g);
  }
  const address = siteAddress(lists);
  const emails: Reminder[] = [...groups.values()].map((g) => ({ carrier: g.carrier, to: g.to, ids: g.loads.map((a) => a.id), nos: g.loads.map((a) => a.no), ...compose(date, g.loads, address) }));
  return { date, emails, problems };
}

async function note(id: string, what: string) {
  const cur = await dockStore().get('appts', id); // read again: sending takes a few seconds
  if (cur) await dockStore().put('appts', id, { ...cur, history: [...((cur.history as unknown[]) ?? []), { t: Date.now(), what, by: 'Reminder' }] });
}

// Returns how many loads were reminded about.
export async function remindCarriers(now = new Date()) {
  const h = hour(now);
  if (h < FROM_HOUR || h >= UNTIL_HOUR) return 0;
  const s = await getRemind();
  if (!s.on) return 0;
  const day = todayISO(now);
  const last = await lastRun();
  if (last?.day === day && last.done) return 0;
  const run: RemindRun = last?.day === day ? last : { day, sent: [], failed: [], done: false };
  const first = last?.day !== day;
  const { emails } = await plan(now, run.sent);
  // Retries are only for emails that failed at 14:00, not bookings added since.
  const due = first ? emails : emails.filter((m) => m.ids.some((id) => run.failed.includes(id)));
  let count = 0;
  let left = 0;
  for (const m of due) {
    const ok = await sendToCarrier({ to: m.to, replyTo: s.replyTo, subject: m.subject, text: m.text }, 'carrier reminder');
    const news = m.ids.filter((id) => !run.failed.includes(id));
    if (ok) {
      run.sent.push(...m.ids);
      run.failed = run.failed.filter((id) => !m.ids.includes(id));
      count += m.ids.length;
    } else {
      run.failed.push(...news);
      left++;
    }
    await saveRun(run); // after each one, so stopping part way never sends the same email twice
    for (const id of ok ? m.ids : news) await note(id, ok ? `Emailed ${m.to.join(', ')} that there's no pick-up time yet` : `Couldn't email ${m.to.join(', ')} that there's no pick-up time yet`).catch((e) => console.error('[carrier reminder] history', e));
  }
  run.done = !left;
  await saveRun(run);
  return count;
}

// What a reminder looks like, sent to our own reply address.
export async function sendTest(to: string) {
  const { date, emails } = await plan();
  const lists = await dockStore().get('settings', 'docklists');
  const m = emails[0] ?? compose(date, [{ id: 'sample', no: 0, ref: 'SAMPLE', supplier: 'Sample customer', dest: 'Sample destination', pallets: 24 }], siteAddress(lists));
  return sendToCarrier({ to: [to], replyTo: to, subject: 'TEST: ' + m.subject, text: `This is a test. ${emails[0] ? `It would go to ${emails[0].carrier}.` : 'The details are made up.'}\n\n${m.text}` }, 'carrier reminder test');
}
