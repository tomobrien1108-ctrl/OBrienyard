import 'server-only';
import { createSign } from 'node:crypto';

// Reads Google Sheets that stay shared inside the company only, through a Google service account.
// Share the sheet with the account's email as a Viewer, and set GOOGLE_CLIENT_EMAIL and
// GOOGLE_PRIVATE_KEY in Vercel (from the account's JSON key).

export const hasGoogle = () => !!(process.env.GOOGLE_CLIENT_EMAIL && process.env.GOOGLE_PRIVATE_KEY);

export const isGoogleLink = (link: string) => /^https:\/\/docs\.google\.com\/spreadsheets\/d\/[\w-]+/i.test(link.trim());

export function googleSheetId(link: string): string | null {
  return link.trim().match(/\/spreadsheets\/d\/([\w-]+)/)?.[1] ?? null;
}

const b64url = (s: string | Buffer) => Buffer.from(s).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

let cached: { token: string; until: number } | null = null;

async function token(): Promise<string> {
  if (cached && cached.until > Date.now() + 60e3) return cached.token;
  const email = process.env.GOOGLE_CLIENT_EMAIL!.trim();
  // Vercel often keeps the key's line breaks as "\n" text.
  const key = process.env.GOOGLE_PRIVATE_KEY!.replace(/\\n/g, '\n').replace(/^"|"$/g, '');
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claims = b64url(JSON.stringify({ iss: email, scope: 'https://www.googleapis.com/auth/drive.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const signer = createSign('RSA-SHA256');
  signer.update(`${head}.${claims}`);
  const jwt = `${head}.${claims}.${b64url(signer.sign(key))}`;
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }),
    signal: AbortSignal.timeout(20e3),
  });
  const d = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
  if (!r.ok || !d.access_token) throw new Error(`Google sign-in failed: ${d.error_description ?? d.error ?? `code ${r.status}`}`);
  cached = { token: d.access_token, until: Date.now() + (d.expires_in ?? 3600) * 1e3 };
  return d.access_token;
}

// Downloads the whole Google Sheet as an Excel file, so the same readers work for both.
export async function googleDownload(link: string): Promise<Buffer> {
  const id = googleSheetId(link);
  if (!id) throw new Error("That doesn't look like a Google Sheets link.");
  if (!hasGoogle()) throw new Error('The board has no Google account set up yet (GOOGLE_CLIENT_EMAIL and GOOGLE_PRIVATE_KEY in Vercel).');
  const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=${encodeURIComponent(mime)}&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${await token()}` },
    signal: AbortSignal.timeout(30e3),
  });
  if (r.status === 404 || r.status === 403)
    throw new Error(`Google won't let the board open that sheet. Share it with ${process.env.GOOGLE_CLIENT_EMAIL} as a Viewer, and check the Google Drive API is enabled.`);
  if (!r.ok) throw new Error(`Google sent code ${r.status} for the sheet.`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return buf;
  throw new Error('Google sent something that is not a spreadsheet.');
}
