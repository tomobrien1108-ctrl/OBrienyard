import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { dockStore, MAX_FILE } from '@/lib/dock';
import { getSession } from '@/lib/session';

export const dynamic = 'force-dynamic';

const OK = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf)$/;

// Upload a photo or document (body is the file). Drivers' phones (no sign in) may send only photos and PDFs.
export async function POST(req: Request) {
  const mime = (req.headers.get('content-type') || '').split(';')[0].trim().toLowerCase() || 'application/octet-stream';
  if (!OK.test(mime) && !(await getSession())) return NextResponse.json({ error: 'Only photos and PDFs can be uploaded.' }, { status: 415 });
  const bytes = new Uint8Array(await req.arrayBuffer());
  if (!bytes.length) return NextResponse.json({ error: 'Empty file' }, { status: 400 });
  if (bytes.length > MAX_FILE) return NextResponse.json({ error: 'That file is too big (8 MB max).' }, { status: 413 });
  try {
    const id = await dockStore().saveFile(bytes, mime);
    return NextResponse.json({ url: '/api/dock/files/' + id });
  } catch (e) {
    return serverError('dock upload', e);
  }
}
