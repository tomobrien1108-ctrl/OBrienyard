import 'server-only';

// Sign-in codes by text message, sent through ClickSend (an Australian SMS service, pay as you go).
// Set CLICKSEND_USERNAME and CLICKSEND_API_KEY in Vercel to turn it on.
export const smsConfigured = () => !!(process.env.CLICKSEND_USERNAME && process.env.CLICKSEND_API_KEY);

// Australian mobiles: 04xx xxx xxx, 4xx xxx xxx, 614xx... or +614xx... all become +614xxxxxxxx.
export function cleanMobile(v: unknown): string | null {
  const d = String(v ?? '').replace(/[^\d+]/g, '');
  if (!d) return null;
  const n = d.replace(/^\+/, '');
  if (/^04\d{8}$/.test(n)) return '+61' + n.slice(1);
  if (/^4\d{8}$/.test(n)) return '+61' + n;
  if (/^614\d{8}$/.test(n)) return '+' + n;
  return 'bad';
}

export const maskMobile = (m: string) => '•••• ' + m.slice(-3);

export async function sendSms(to: string, body: string) {
  const auth = Buffer.from(`${process.env.CLICKSEND_USERNAME}:${process.env.CLICKSEND_API_KEY}`).toString('base64');
  const r = await fetch('https://rest.clicksend.com/v3/sms/send', {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages: [{ source: 'obrienyard', to, body }] }),
  });
  const j = (await r.json().catch(() => null)) as { response_code?: string; data?: { messages?: { status?: string }[] } } | null;
  const st = j?.data?.messages?.[0]?.status;
  if (!r.ok || j?.response_code !== 'SUCCESS' || (st && st !== 'SUCCESS')) throw new Error(`SMS not sent (${st || j?.response_code || r.status})`);
}
