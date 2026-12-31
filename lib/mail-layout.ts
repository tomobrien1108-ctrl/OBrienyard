import type { Outgoing } from './gmail';
import { LOGO_PNG } from './logo-png';

// The O'Brien look every email from the app gets: logo, heading, details, and who to contact.
// Emails are written as plain text (or `parts`, for a table of details). `branded` is called just before one is sent.

// The app reads the inbox it sends from, and nobody watches it. So emails say to write here instead,
// and a reply goes here too if someone sends one anyway.
export const CONTACT_EMAIL = 'Barnawarthawarehousebookings@gmail.com';
export const FROM_NAME = "O'Brien Logistics";

export type MailPart = string | { title?: string; rows: [string, string][] };

const LOGO_ID = 'obrien-logo';
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const lines = (s: string) => esc(s).replace(/https:\/\/[^\s<]+/g, (u) => `<a href="${u}" style="color:#0f5ea8">${u}</a>`).replace(/\r?\n/g, '<br>');

export const partsText = (parts: MailPart[]) =>
  parts.map((p) => (typeof p === 'string' ? p : [...(p.title ? [p.title] : []), ...p.rows.map(([k, v]) => `${k}: ${v}`)].join('\n'))).join('\n\n');

// Tables and inline styles, because Outlook ignores most other layout.
function partHtml(p: MailPart) {
  if (typeof p === 'string') return `<p style="margin:0 0 16px">${lines(p)}</p>`;
  const cell = 'padding:9px 0;border-bottom:1px solid #e3e7eb;vertical-align:top;font-family:Arial,sans-serif;font-size:14px;line-height:20px';
  return (
    (p.title ? `<h2 style="margin:8px 0 6px;font-size:16px;line-height:22px;color:#0f2a44">${esc(p.title)}</h2>` : '') +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;margin:0 0 20px">` +
    p.rows.map(([k, v]) => `<tr><td width="38%" style="${cell};padding-right:16px;color:#5d6670">${esc(k)}</td><td style="${cell};color:#16191d;font-weight:bold">${esc(v).replace(/\r?\n/g, '<br>')}</td></tr>`).join('') +
    '</table>'
  );
}

export function branded(m: Outgoing): Outgoing {
  const parts = m.parts ?? m.text.split(/\n\s*\n/).filter((s) => s.trim());
  const title = m.title ?? m.subject;
  // An email that asks for an answer has its own reply address, so it mustn't say not to reply.
  const [auto, ask] = m.replyTo
    ? ['This is an automatic email.', 'For questions, email']
    : [m.sentBy ? `Sent by ${m.sentBy} from the O'Brien dock app. Please don't reply to this email.` : "This is an automatic email, so please don't reply to it.", 'For bookings and questions, email'];
  const text = [m.banner, partsText(parts), `${auto}\n${ask} ${CONTACT_EMAIL}`, FROM_NAME].filter(Boolean).join('\n\n');
  const font = 'font-family:Arial,sans-serif';
  const html =
    `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(title)}</title></head><body style="margin:0;padding:0;background:#eef1f4">` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef1f4"><tr><td align="center" style="padding:24px 12px">` +
    `<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #d9dee3">` +
    `<tr><td style="padding:22px 28px;border-bottom:3px solid #0f2a44"><img src="cid:${LOGO_ID}" width="200" height="40" alt="${FROM_NAME}" style="display:block;border:0;${font};font-size:20px;font-weight:bold;color:#0f2a44"></td></tr>` +
    (m.banner ? `<tr><td style="padding:12px 28px;background:#fff4d6;${font};font-size:14px;line-height:20px;color:#5c4300"><b>${esc(m.banner)}</b></td></tr>` : '') +
    `<tr><td style="padding:26px 28px 10px;${font};font-size:14px;line-height:21px;color:#16191d"><h1 style="margin:0 0 16px;font-size:20px;line-height:27px;color:#0f2a44">${esc(title)}</h1>${parts.map(partHtml).join('')}</td></tr>` +
    `<tr><td style="padding:18px 28px;background:#f6f8fa;border-top:1px solid #d9dee3;${font};font-size:13px;line-height:20px;color:#5d6670">${esc(auto)}<br>${ask} <a href="mailto:${CONTACT_EMAIL}" style="color:#0f5ea8;font-weight:bold">${CONTACT_EMAIL}</a></td></tr>` +
    '</table></td></tr></table></body></html>';
  return {
    to: m.to,
    subject: m.subject,
    text,
    html,
    replyTo: m.replyTo ?? CONTACT_EMAIL,
    attachments: [...(m.attachments ?? []), { filename: 'obrien-logistics.png', content: Buffer.from(LOGO_PNG, 'base64'), cid: LOGO_ID }],
  };
}
