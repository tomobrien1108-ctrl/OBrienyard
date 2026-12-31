import 'server-only';
import { ImapFlow } from 'imapflow';
import { simpleParser, type Attachment } from 'mailparser';
import type { Mail } from './dock-mail';
import { FROM_NAME, type MailPart } from './mail-layout';
import type { PdfMail } from './nestle-mail';

// Reads a Gmail inbox (a free @gmail.com account, or Google Workspace) over IMAP with an app password.
// Set GMAIL_APP_PASSWORD in Vercel (and GMAIL_USER if the address isn't an @gmail.com one).
// The inbox is opened read-only: nothing is marked read, moved or deleted.

export const gmailUser = () => (process.env.GMAIL_USER || '').trim().toLowerCase();

// This mailbox is read through Gmail (not Microsoft).
export const isGmail = (mailbox: string) => {
  const m = mailbox.trim().toLowerCase();
  return !!m && (/@(gmail|googlemail)\.com$/.test(m) || m === gmailUser());
};

export const hasGmail = () => !!(process.env.GMAIL_APP_PASSWORD || '').replace(/\s/g, '');

const SHEET = /\.(xls|xlsx|csv)$/i;

// at: told what's about to happen, so a check that gets stuck can say where. signal: hang up now.
export type Watch = { at?: (step: string) => Promise<void>; signal?: AbortSignal };

// Signed in and ready. Whoever calls it logs out.
async function connect(mailbox: string, w: Watch = {}) {
  await w.at?.('signing in to Gmail');
  const client = new ImapFlow({
    host: 'imap.gmail.com',
    port: 993,
    secure: true,
    auth: { user: mailbox.trim(), pass: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s/g, '') },
    logger: false,
    // Short, as a check only has a minute: left alone, imapflow waits 90 seconds to connect.
    connectionTimeout: 10e3,
    greetingTimeout: 10e3,
    socketTimeout: 20e3,
  });
  // A dropped connection also fails whatever was being read, which is where it's reported. Not listening would stop the server.
  client.on('error', () => {});
  if (w.signal?.aborted) throw new Error('Stopped');
  w.signal?.addEventListener('abort', () => client.close(), { once: true });
  try {
    await client.connect();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const auth = /auth|credential|password|login/i.test(msg) || (e as { authenticationFailed?: boolean }).authenticationFailed;
    throw new Error(auth ? 'Gmail said no to signing in. Check the address and the app password (GMAIL_APP_PASSWORD), and that 2-Step Verification is on for that Google account.' : `Couldn't reach Gmail: ${msg.slice(0, 120)}`);
  }
  return client;
}

// Hands over each email that arrived at or after `since`, oldest first, until `each` says stop. Only who it's from, its
// subject and time are read to begin with: `open` downloads the rest, so emails nobody wants cost nothing.
export type Opened = Pick<Mail, 'body' | 'hasAttachments'> & { sheets: Buffer[] };
export type EachMail = (m: Mail, open: () => Promise<Opened>) => Promise<boolean>;
export async function gmailMessages(mailbox: string, since: string, each: EachMail, w: Watch = {}) {
  const client = await connect(mailbox, w);
  try {
    await w.at?.('opening the inbox');
    const lock = await client.getMailboxLock('INBOX', { readOnly: true });
    try {
      const sinceMs = Date.parse(since) || Date.now() - 864e5;
      await w.at?.('searching the inbox');
      // IMAP "since" is by day, so search from the day before and filter by the exact time below.
      const uids = ((await client.search({ since: new Date(sinceMs - 864e5) }, { uid: true })) || []) as number[];
      if (!uids.length) return;
      const list: (Mail & { uid: number })[] = [];
      await w.at?.(`listing ${uids.length} emails`);
      for await (const msg of client.fetch(uids, { uid: true, internalDate: true, size: true, envelope: true }, { uid: true })) {
        const got = msg.internalDate ? new Date(msg.internalDate).getTime() : 0;
        if (got < sinceMs || (msg.size ?? 0) > 15e6) continue;
        const from = msg.envelope?.from?.[0];
        list.push({
          uid: msg.uid,
          id: 'gmail-' + msg.uid,
          internetMessageId: msg.envelope?.messageId || undefined,
          subject: msg.envelope?.subject ?? '',
          receivedDateTime: new Date(got).toISOString(),
          from: { emailAddress: { address: from?.address ?? '', name: from?.name ?? '' } },
        });
      }
      list.sort((a, b) => a.receivedDateTime.localeCompare(b.receivedDateTime));
      for (const { uid, ...m } of list) {
        const open = async (): Promise<Opened> => {
          const msg = await client.fetchOne(String(uid), { source: true }, { uid: true });
          if (!msg || !msg.source) throw new Error("Gmail didn't send the email");
          const p = await simpleParser(msg.source);
          return {
            hasAttachments: p.attachments.length > 0,
            body: p.html ? { contentType: 'html', content: p.html } : { contentType: 'text', content: p.text ?? '' },
            sheets: p.attachments.filter((a) => SHEET.test(a.filename ?? '') && a.size < 5e6).map((a) => a.content),
          };
        };
        if (!(await each(m, open))) break;
      }
    } finally {
      lock.release();
    }
  } finally {
    await w.at?.('signing out of Gmail').catch(() => {});
    await client.logout().catch(() => client.close());
  }
}

// ---------------- PDFs (Nestle's paperwork, lib/nestle-mail.ts) ----------------

type Part = { type?: string; childNodes?: Part[] };
const maybePdf = (p?: Part): boolean => !!p && (/^application\/(pdf|x-pdf|octet-stream)$|^message\/rfc822$/i.test(p.type ?? '') || !!p.childNodes?.some(maybePdf));
export const isPdf = (name: string, type: string, bytes: Uint8Array) => (/\.pdf$/i.test(name) || /pdf/i.test(type) || /octet-stream/i.test(type)) && Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-');

// An email can be forwarded as an attachment: the PDFs inside it count too.
async function withForwarded(list: Attachment[], deep = 0): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const a of list) out.push(...(a.contentType === 'message/rfc822' && deep < 3 ? await withForwarded((await simpleParser(a.content)).attachments, deep + 1) : [a]));
  return out;
}

// Hands over each email with a PDF on it, oldest first, until `each` says stop. Only those emails are downloaded in full.
// `upTo` is how far it got, for the next check to start from.
export type WantPdf = (key: string, m: { t: string; subject: string }) => boolean | Promise<boolean>;
export async function gmailPdfs(mailbox: string, since: string, want: WantPdf, each: (m: PdfMail) => Promise<boolean>, w: Watch = {}) {
  const client = await connect(mailbox, w);
  try {
    return await inboxPdfs(client, since, want, each, w);
  } finally {
    await w.at?.('signing out of Gmail').catch(() => {});
    await client.logout().catch(() => client.close());
  }
}
export async function inboxPdfs(client: ImapFlow, since: string, want: WantPdf, each: (m: PdfMail) => Promise<boolean>, w: Watch = {}) {
  await w.at?.('searching the inbox');
  const lock = await client.getMailboxLock('INBOX', { readOnly: true });
  try {
    const sinceMs = Date.parse(since);
    let upTo = since;
    const uids = ((await client.search({ since: new Date(sinceMs - 864e5) }, { uid: true })) || []) as number[];
    if (!uids.length) return { upTo };
    const list: { uid: number; t: string; key: string; subject: string; pdf: boolean }[] = [];
    await w.at?.(`listing ${uids.length} emails`);
    for await (const msg of client.fetch(uids, { uid: true, internalDate: true, size: true, envelope: true, bodyStructure: true }, { uid: true })) {
      const got = msg.internalDate ? new Date(msg.internalDate).getTime() : 0;
      if (got < sinceMs) continue;
      list.push({ uid: msg.uid, t: new Date(got).toISOString(), key: msg.envelope?.messageId || 'gmail-' + msg.uid, subject: (msg.envelope?.subject ?? '').slice(0, 120), pdf: (msg.size ?? 0) < 40e6 && maybePdf(msg.bodyStructure as Part) });
    }
    list.sort((a, b) => a.t.localeCompare(b.t));
    for (const x of list) {
      let more = true;
      if (x.pdf && (await want(x.key, x))) {
        await w.at?.(`downloading "${x.subject.slice(0, 60)}"`);
        const msg = await client.fetchOne(String(x.uid), { source: true }, { uid: true });
        if (msg && msg.source) {
          const p = await simpleParser(msg.source);
          const pdfs = (await withForwarded(p.attachments)).filter((a) => isPdf(a.filename ?? '', a.contentType, a.content)).map((a) => ({ name: a.filename ?? '', bytes: new Uint8Array(a.content) }));
          await w.at?.(`reading the PDFs on "${x.subject.slice(0, 60)}"`);
          more = await each({ key: x.key, subject: p.subject ?? '', from: p.from?.value?.[0]?.address ?? '', t: x.t, pdfs });
        }
      }
      upTo = x.t;
      if (!more) break;
    }
    return { upTo };
  } finally {
    lock.release();
  }
}

// ---------------- Sending ----------------

// The Gmail address that sends: GMAIL_USER, or else the inbox set in the dock app if it's a Gmail address.
export const gmailSender = (mailbox = '') => gmailUser() || (isGmail(mailbox) ? mailbox.trim().toLowerCase() : '');

// title, banner, sentBy and parts are for the layout (lib/mail-layout.ts), which turns them into text and html.
// cid: a picture shown in the email itself, not a file to open.
export type Outgoing = {
  to: string[];
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  attachments?: { filename: string; content: Buffer; cid?: string }[];
  title?: string; // the heading, if it isn't the subject
  banner?: string; // a line above everything, e.g. "This is a test."
  sentBy?: string; // the person who sent it, if it isn't automatic
  parts?: MailPart[];
};

export async function gmailSend(from: string, m: Outgoing) {
  const nodemailer = (await import('nodemailer')).default;
  const t = nodemailer.createTransport({ host: 'smtp.gmail.com', port: 465, secure: true, auth: { user: from, pass: (process.env.GMAIL_APP_PASSWORD || '').replace(/\s/g, '') }, connectionTimeout: 20e3, socketTimeout: 40e3 });
  try {
    await t.sendMail({ from: { name: FROM_NAME, address: from }, to: m.to, replyTo: m.replyTo, subject: m.subject, text: m.text, html: m.html, attachments: m.attachments?.map((a) => (a.cid ? { ...a, contentDisposition: 'inline' as const } : a)), headers: { 'X-Auto-Response-Suppress': 'All' } });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new Error(/auth|535|534|credential|password/i.test(msg) ? 'Gmail said no to signing in. Check the app password (GMAIL_APP_PASSWORD).' : `Gmail couldn't send it: ${msg.slice(0, 140)}`);
  }
}
