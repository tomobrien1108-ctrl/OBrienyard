import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { getSession } from '@/lib/session';
import { parseSheet, planSync } from '@/lib/sheet';
import { todayISO } from '@/lib/days';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// Upload the containers workbook (.xlsx). ?preview=1 only reports what would change.
export async function POST(req: Request) {
  try {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
  if (!session.canMove) return NextResponse.json({ error: 'Your sign-in is view only.' }, { status: 403 });
  const form = await req.formData().catch(() => null);
  const file = form?.get('file');
  if (!(file instanceof File)) return NextResponse.json({ error: 'Choose the containers workbook (.xlsx).' }, { status: 400 });
  if (file.size > 20e6) return NextResponse.json({ error: 'That file is too big.' }, { status: 400 });

  let parsed;
  try {
    parsed = parseSheet(Buffer.from(await file.arrayBuffer()), todayISO());
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not read that file.' }, { status: 400 });
  }
  const store = getStore();
  const [{ containers }, gone] = await Promise.all([store.getState(), store.gatedOut()]);
  const plan = planSync(parsed.rows, parsed.complete, containers, gone);
  const summary = { added: plan.added, moved: plan.moved, updated: plan.updated, skippedOld: parsed.skippedOld, completeStillOnBoard: plan.completeStillOnBoard };
  if (new URL(req.url).searchParams.get('preview')) return NextResponse.json({ preview: true, ...summary });

  let failed = 0;
  for (const op of plan.ops) {
    const r = await store.apply(op, 'Containers sheet');
    if (!r.ok) failed++;
  }
  return NextResponse.json({ preview: false, failed, ...summary });
  } catch (e) {
    return serverError('sheet', e);
  }
}
