import 'server-only';
import { addresses, getMailSettings } from './dock-mail';
import { dockStore, type Doc } from './dock';
import { gmailSend, gmailSender, hasGmail, isGmail, type Outgoing } from './gmail';
import { graphSendMail, hasGraph } from './graph';
import { mapsLink, siteAddress } from './site';
import { getStore } from './store';

// Emails to carriers: sending them, and the "we've received your request" one for a booking link.
// The day-before reminder is in lib/carrier-remind.ts.

// Whatever can send right now, best first: the dock app's Microsoft 365 mailbox, then its Gmail account.
export async function senders(): Promise<{ from: string; send: (m: Outgoing) => Promise<void> }[]> {
  const mailbox = (await getMailSettings(getStore())).mailbox.trim().toLowerCase();
  const out = [];
  if (mailbox && !isGmail(mailbox) && hasGraph()) out.push({ from: mailbox, send: (m: Outgoing) => graphSendMail(mailbox, m) });
  const gmail = hasGmail() ? gmailSender(mailbox) : '';
  if (gmail) out.push({ from: gmail, send: (m: Outgoing) => gmailSend(gmail, m) });
  return out;
}
export const canConfirm = async () => (await senders()).length > 0;

// Tries each in turn. False if none could send it.
export async function sendToCarrier(m: Outgoing, what: string) {
  for (const s of await senders()) {
    try {
      await s.send(m);
      return true;
    } catch (e) {
      console.error(`[${what}]`, s.from, e);
    }
  }
  return false;
}

// The page is open to anyone with the link and the email goes to whatever address they typed, so it can't be
// used to pass on a message: only short one-line fields go in, and anything that looks like a link is left out.
export const plain = (v: unknown, max = 60) => {
  const s = String(v ?? '').replace(/[\s\p{C}]+/gu, ' ').trim();
  return s.length > max || /:\/\/|www\.|@|[a-z0-9-]\.[a-z]{2,}/i.test(s) ? '' : s;
};

export function receivedEmail(a: Doc, address: string): Omit<Outgoing, 'to'> {
  const asked = a.asked as { date: string; start: string };
  const day = new Date(asked.date + 'T12:00:00Z').toLocaleDateString('en-AU', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const rows = [
    ['Booking number', a.no],
    ['Carrier', plain(a.carrier)],
    ['Type', a.task],
    ['Time requested', `${day} at ${asked.start}`],
    ['PO / reference', plain(a.ref)],
    ['Your job reference', plain(a.jobref)],
    ['Pallets', a.pallets],
  ].filter(([, v]) => v !== '' && v != null);
  return {
    subject: `Booking request ${a.no} received - O'Brien Logistics`,
    text: `Hello,

We've received your dock booking request. It isn't confirmed yet: our team will check it, and may offer another time.

${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}

Site address: ${address}
Map: ${mapsLink(address)}

To see if it's been approved, open the same booking link on the phone or computer you sent it from.

O'Brien Logistics
This is an automatic email. If you didn't ask for this booking, you can ignore it.`,
  };
}

// Sends it and notes the result in the booking's history. The request is already saved, so nothing here can lose it.
export async function confirmReceived(id: string) {
  const store = dockStore();
  const a = await store.get('appts', id);
  const to = addresses(String((a?.contact as { email?: string } | undefined)?.email ?? ''));
  if (!a || to?.length !== 1) return;
  const mail = receivedEmail(a, siteAddress(await store.get('settings', 'docklists')));
  if (!(await canConfirm())) return;
  const sent = await sendToCarrier({ to, ...mail }, 'carrier confirmation');
  const cur = await store.get('appts', id); // read again: sending takes a few seconds
  if (!cur) return;
  const entry = { t: Date.now(), what: sent ? `Emailed ${to[0]} that the request was received` : `Couldn't email ${to[0]} that the request was received`, by: 'Booking link' };
  await store.put('appts', id, { ...cur, history: [...((cur.history as unknown[]) ?? []), entry] });
}
