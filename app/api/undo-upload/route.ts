import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { getSession } from '@/lib/session';
import { listBatches, undoBatch } from '@/lib/undo';
import { serverError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Sheet uploads from the last day that can still be undone. Managers only.
export async function GET() {
  try {
    const session = await getSession();
    if (!session?.isAdmin) return NextResponse.json({ error: 'Only a manager can undo an upload.' }, { status: 403 });
    return NextResponse.json({ batches: await listBatches(getStore()) });
  } catch (e) {
    return serverError('undo upload', e);
  }
}

export async function POST(req: Request) {
  try {
    const session = await getSession();
    if (!session?.isAdmin) return NextResponse.json({ error: 'Only a manager can undo an upload.' }, { status: 403 });
    const b = (await req.json().catch(() => null)) as { key?: string } | null;
    if (!b?.key) return NextResponse.json({ error: 'Which upload?' }, { status: 400 });
    try {
      const r = await undoBatch(getStore(), b.key, `${session.name} (undo upload)`);
      return NextResponse.json(r);
    } catch (e) {
      if (e instanceof Error && /not found/.test(e.message)) return NextResponse.json({ error: e.message }, { status: 404 });
      throw e;
    }
  } catch (e) {
    return serverError('undo upload', e);
  }
}
