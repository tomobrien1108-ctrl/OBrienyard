import 'server-only';
import type { Outgoing, WantPdf, Watch } from './gmail';
import type { PdfMail } from './nestle-mail';

// Reads the workbooks (and the dock bookings mailbox) through Microsoft Graph with an Entra app registration (app-only).
// IT grants the app read access to just the two files (Files.SelectedOperations.Selected),
// so the sheets can stay shared inside the company only.
// Set MS_TENANT_ID, MS_CLIENT_ID and MS_CLIENT_SECRET in Vercel to switch this on.

export const hasGraph = () => !!(process.env.MS_TENANT_ID && process.env.MS_CLIENT_ID && process.env.MS_CLIENT_SECRET);

let cached: { token: string; until: number } | null = null;

async function token(): Promise<string> {
  if (cached && cached.until > Date.now() + 60e3) return cached.token;
  const body = new URLSearchParams({
    client_id: process.env.MS_CLIENT_ID!,
    client_secret: process.env.MS_CLIENT_SECRET!,
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
  });
  const r = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(process.env.MS_TENANT_ID!)}/oauth2/v2.0/token`, { method: 'POST', body, signal: AbortSignal.timeout(20e3) });
  const d = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string };
  if (!r.ok || !d.access_token) throw new Error(`Microsoft sign-in failed: ${(d.error_description ?? `code ${r.status}`).split('\n')[0]}`);
  cached = { token: d.access_token, until: Date.now() + (d.expires_in ?? 3600) * 1e3 };
  return d.access_token;
}

// A share link -> the Graph "shares" id (u!<base64url of the link>).
export const shareId = (link: string) => 'u!' + Buffer.from(link.trim()).toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');

// Where to fetch the file: "drives/{driveId}/items/{itemId}" if given, otherwise the share link.
export function graphPaths(link: string): string[] {
  const t = link.trim();
  const ids = t.match(/drives\/([^/\s]+)\/items\/([^/\s?]+)/);
  if (ids) return [`drives/${ids[1]}/items/${ids[2]}/content`];
  return [`shares/${shareId(t)}/driveItem/content`];
}

export async function graphDownload(link: string): Promise<Buffer> {
  const t = await token();
  let last = '';
  for (const p of graphPaths(link)) {
    const r = await fetch(`https://graph.microsoft.com/v1.0/${p}`, { headers: { Authorization: `Bearer ${t}` }, redirect: 'follow', signal: AbortSignal.timeout(30e3) });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    const e = (await r.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
    last = `${r.status} ${e?.error?.code ?? ''}`.trim();
  }
  throw new Error(`Microsoft said no to reading the file (${last}). Check IT gave the board app read access to this file.`);
}

// A Graph read (JSON), e.g. "users/bookings@company.com/mailFolders/inbox/messages?...".
export async function graphGet(path: string, headers: Record<string, string> = {}): Promise<unknown> {
  const t = await token();
  const r = await fetch(`https://graph.microsoft.com/v1.0/${path}`, { headers: { Authorization: `Bearer ${t}`, ...headers }, signal: AbortSignal.timeout(30e3) });
  const d = (await r.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  if (r.ok) return d;
  const why = d?.error?.code === 'ErrorAccessDenied' || r.status === 403 ? 'the board app has not been given access to this mailbox yet' : d?.error?.code === 'ResourceNotFound' || d?.error?.code === 'MailboxNotEnabledForRESTAPI' ? 'that mailbox was not found' : d?.error?.message?.split('\n')[0] ?? `code ${r.status}`;
  throw new Error(`Microsoft said no to reading the mailbox: ${why}.`);
}

// The emails with a PDF on them, oldest first, until `each` says stop (Nestle's paperwork; Gmail's version is in lib/gmail.ts).
export async function graphPdfs(mailbox: string, since: string, want: WantPdf, each: (m: PdfMail) => Promise<boolean>, w: Watch = {}) {
  await w.at?.('listing the emails');
  const box = `users/${encodeURIComponent(mailbox)}`;
  const q = new URLSearchParams({ $filter: `receivedDateTime ge ${since}`, $orderby: 'receivedDateTime asc', $select: 'id,internetMessageId,subject,from,receivedDateTime,hasAttachments', $top: '200' });
  const r = (await graphGet(`${box}/mailFolders/inbox/messages?${q}`)) as { value?: { id: string; internetMessageId?: string; subject?: string; receivedDateTime: string; hasAttachments?: boolean; from?: { emailAddress?: { address?: string } } }[] };
  let upTo = since;
  for (const m of r.value ?? []) {
    let more = true;
    const key = m.internetMessageId || m.id;
    if (m.hasAttachments && (await want(key, { t: m.receivedDateTime, subject: (m.subject ?? '').slice(0, 120) }))) {
      await w.at?.(`reading the PDFs on "${(m.subject ?? '').slice(0, 60)}"`);
      const at = (await graphGet(`${box}/messages/${encodeURIComponent(m.id)}/attachments`)) as { value?: { name?: string; contentType?: string; contentBytes?: string }[] };
      const pdfs = (at.value ?? []).filter((a) => a.contentBytes && (/\.pdf$/i.test(a.name ?? '') || /pdf/i.test(a.contentType ?? ''))).map((a) => ({ name: a.name ?? '', bytes: new Uint8Array(Buffer.from(a.contentBytes!, 'base64')) }));
      more = await each({ key, subject: m.subject ?? '', from: m.from?.emailAddress?.address ?? '', t: m.receivedDateTime, pdfs });
    }
    upTo = m.receivedDateTime;
    if (!more) break;
  }
  return { upTo };
}

// Sends an email from a Microsoft 365 mailbox (needs "Application Mail.Send" for that mailbox, given by IT).
// Microsoft takes at most about 4 MB in one send, so a bigger attachment is refused before trying.
export const GRAPH_SEND_MAX = 3e6;
export async function graphSendMail(from: string, m: Outgoing) {
  const size = (m.attachments ?? []).reduce((n, a) => n + a.content.length, 0);
  if (size > GRAPH_SEND_MAX) throw new Error(`Microsoft 365 can't send attachments over 3 MB from the app (this one is ${(size / 1e6).toFixed(1)} MB). Download the PDF and email it from Outlook instead.`);
  const t = await token();
  const message = {
    subject: m.subject,
    body: m.html ? { contentType: 'HTML', content: m.html } : { contentType: 'Text', content: m.text },
    toRecipients: m.to.map((address) => ({ emailAddress: { address } })),
    ...(m.replyTo ? { replyTo: [{ emailAddress: { address: m.replyTo } }] } : {}),
    internetMessageHeaders: [{ name: 'X-Auto-Response-Suppress', value: 'All' }],
    attachments: (m.attachments ?? []).map((a) => ({ '@odata.type': '#microsoft.graph.fileAttachment', name: a.filename, contentType: /\.xlsx$/i.test(a.filename) ? 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' : a.cid ? 'image/png' : 'application/pdf', contentBytes: a.content.toString('base64'), ...(a.cid ? { isInline: true, contentId: a.cid } : {}) })),
  };
  const r = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(from)}/sendMail`, { method: 'POST', headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ message, saveToSentItems: true }), signal: AbortSignal.timeout(40e3) });
  if (r.ok) return;
  const d = (await r.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
  const why = d?.error?.code === 'ErrorAccessDenied' || r.status === 403 ? 'the board app has not been given permission to send from this mailbox yet (Application Mail.Send)' : d?.error?.message?.split('\n')[0] ?? `code ${r.status}`;
  throw new Error(`Microsoft 365 couldn't send it: ${why}.`);
}
