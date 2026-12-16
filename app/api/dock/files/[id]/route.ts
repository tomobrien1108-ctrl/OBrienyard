import { NextResponse } from 'next/server';
import { dockStore } from '@/lib/dock';

export const dynamic = 'force-dynamic';

// Files are named by a random id that only appears inside a booking, so the link itself is the key.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  const f = await dockStore().getFile(id);
  if (!f) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  // Photos and PDFs open in the browser; anything else downloads, so a file can never run as a page here.
  const inline = /^(image\/(jpeg|png|webp|gif|heic|heif)|application\/pdf)$/.test(f.mime);
  return new NextResponse(Buffer.from(f.bytes), {
    headers: {
      'Content-Type': inline ? f.mime : 'application/octet-stream',
      ...(inline ? {} : { 'Content-Disposition': 'attachment' }),
      'Cache-Control': 'private, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff',
    },
  });
}
