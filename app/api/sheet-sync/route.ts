import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { getSession } from '@/lib/session';
import { canChangeYard } from '@/lib/yard-access';
import { syncBuffer, syncBunker } from '@/lib/sheet-auto';
import { serverError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Upload the containers workbook (.xlsx). ?preview=1 only reports what would change.
export async function POST(req: Request) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
    if (!(await canChangeYard(session))) return NextResponse.json({ error: 'Your sign-in is view only.' }, { status: 403 });
    const form = await req.formData().catch(() => null);
    const file = form?.get('file');
    if (!(file instanceof File)) return NextResponse.json({ error: 'Choose the containers workbook (.xlsx).' }, { status: 400 });
    if (file.size > 20e6) return NextResponse.json({ error: 'That file is too big.' }, { status: 400 });
    const q = new URL(req.url).searchParams;
    const preview = !!q.get('preview');
    try {
      const buf = Buffer.from(await file.arrayBuffer());
      if (q.get('kind') === 'bunker') return NextResponse.json({ preview, ...(await syncBunker(getStore(), buf, session.name + ' (Bunker sheet upload)', preview)) });
      const r = await syncBuffer(getStore(), buf, session.name + ' (sheet upload)', preview);
      return NextResponse.json({ preview, ...r });
    } catch (e) {
      if (e instanceof Error && /IMPORT tab|Column "|day tab/.test(e.message)) return NextResponse.json({ error: e.message }, { status: 400 });
      throw e;
    }
  } catch (e) {
    return serverError('sheet', e);
  }
}
