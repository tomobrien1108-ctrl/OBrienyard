import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { bookFromEmail, sheetsToOrders } from '@/lib/dock-mail';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// For a helper on someone's own computer (e.g. a Claude Desktop scheduled task) that saves the .wms
// attachments from Outlook and sends them here, instead of the server reading the mailbox.
//   curl -H "Authorization: Bearer <DOCK_IMPORT_TOKEN>" -F "file=@Pack Job details.XLS" https://<site>/api/dock/mail/import
// Sending the same file twice changes nothing.
export async function POST(req: Request) {
  const token = process.env.DOCK_IMPORT_TOKEN;
  const got = req.headers.get('authorization') ?? '';
  if (!token || token.length < 16 || got.length !== `Bearer ${token}`.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(`Bearer ${token}`)))
    return NextResponse.json({ error: 'Not allowed' }, { status: 401 });
  const form = await req.formData().catch(() => null);
  const files = (form?.getAll('file') ?? []).filter((f): f is File => f instanceof File);
  if (!files.length) return NextResponse.json({ error: 'Send the attachment as "file".' }, { status: 400 });
  try {
    const out = [];
    for (const f of files.slice(0, 20)) {
      if (f.size > 5e6) {
        out.push({ file: f.name, results: [{ result: 'too big' }] });
        continue;
      }
      const buf = Buffer.from(await f.arrayBuffer());
      const orders = sheetsToOrders([buf]);
      if (!orders.length) {
        out.push({ file: f.name, results: [{ result: 'not a Pack Job or Pack Manifest file' }] });
        continue;
      }
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      const subject = String(form?.get('subject') ?? f.name).slice(0, 200);
      const received = String(form?.get('received') ?? '');
      const results = await bookFromEmail({
        id: 'file:' + hash,
        internetMessageId: 'file:' + hash,
        subject,
        receivedDateTime: Number.isNaN(Date.parse(received)) ? new Date().toISOString() : new Date(received).toISOString(),
        from: { emailAddress: { address: 'no-reply@dotwms.com' } },
        orders,
      });
      out.push({ file: f.name, results });
    }
    return NextResponse.json({ ok: true, files: out });
  } catch (e) {
    return serverError('dock import', e);
  }
}
