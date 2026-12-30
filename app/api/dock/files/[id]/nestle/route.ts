import { NextResponse } from 'next/server';
import { dockStore } from '@/lib/dock';
import { readNestle } from '@/lib/nestle';
import { dockRoleOf } from '@/lib/roles';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// Reads an uploaded Nestle paperwork PDF: what each page is, where its boxes are, and the shipment number.
// Office, and View only (they can open the same PDF and download the filled-in one).
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  if (!p || ['forklift', 'requester'].includes(dockRoleOf(p))) return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
  const { id } = await params;
  const f = /^[0-9a-f-]{36}$/.test(id) ? await dockStore().getFile(id) : null;
  if (!f) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  try {
    return NextResponse.json(await readNestle(f.bytes));
  } catch (e) {
    console.error('[nestle paperwork] could not read', e);
    return NextResponse.json({ error: 'That PDF could not be opened. It may be damaged or password protected.' }, { status: 422 });
  }
}
