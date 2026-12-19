import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { getSession } from '@/lib/session';
import { dockRoleOf, yardOK } from '@/lib/roles';
import { track } from '@/lib/security';
import type { Op, OpResult } from '@/lib/types';

export const dynamic = 'force-dynamic';

// Receives one or more changes from a device (several at once when it comes back online).
export async function POST(req: Request) {
  try {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
  const body = (await req.json().catch(() => null)) as { ops?: Op[] } | null;
  const ops = Array.isArray(body?.ops) ? body!.ops.slice(0, 200) : [];
  const store = getStore();
  const p = await store.getStaff(session.sub);
  if (!p) return NextResponse.json({ error: 'signed-out' }, { status: 401 });
  if (!yardOK(p)) {
    await track({ kind: 'access-refused', staffId: p.id, name: p.name, role: dockRoleOf(p), detail: 'Tried to change the yard board' });
    return NextResponse.json({ error: 'no-yard' }, { status: 403 });
  }
  const results: OpResult[] = [];
  for (const op of ops) {
    if (!op || typeof op.opId !== 'string' || typeof op.container !== 'string' || typeof op.type !== 'string') {
      results.push({ opId: String(op?.opId ?? ''), ok: false, error: 'bad-op' });
      continue;
    }
    if (!session.canMove) {
      results.push({ opId: op.opId, ok: false, error: 'view-only' });
      continue;
    }
    // Device clocks can be off; never accept a time in the future.
    const at = new Date(op.at);
    const safeAt = isNaN(+at) || +at > Date.now() + 60e3 ? new Date() : at;
    const r = await store.apply({ ...op, at: safeAt.toISOString() } as Op, session.name);
    results.push(r);
    if (r.ok && op.type === 'gate-out') await track({ kind: 'gate-out', staffId: p.id, name: session.name, detail: `Gated out ${String(op.container).slice(0, 20)}` });
  }
  return NextResponse.json({ results });
  } catch (e) {
    return serverError('save', e);
  }
}
