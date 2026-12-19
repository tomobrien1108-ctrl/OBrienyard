import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { getSession } from '@/lib/session';
import { canChangeYard } from '@/lib/yard-access';
import { autoSync, getSheetStatus, getSheetUrl, setSheetUrl, sheetKind } from '@/lib/sheet-auto';
import { serverError } from '@/lib/api-error';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// The OneDrive link for automatic updates. Anyone who can move containers can see the status and
// press "Check now"; only a manager can change the link.
export async function GET(req: Request) {
  try {
    const session = await getSession();
    if (!session || !(await canChangeYard(session))) return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
    const store = getStore();
    const kind = sheetKind(new URL(req.url).searchParams.get('kind'));
    const url = await getSheetUrl(store, kind);
    return NextResponse.json({ linked: !!url, url: session.isAdmin ? url : null, status: await getSheetStatus(store, kind), canEdit: session.isAdmin });
  } catch (e) {
    return serverError('sheet link', e);
  }
}

// { url } to save a link (and read it straight away), { url: null } to stop, { check: true } to read now.
export async function POST(req: Request) {
  try {
    const session = await getSession();
    if (!session || !(await canChangeYard(session))) return NextResponse.json({ error: 'Not allowed' }, { status: 403 });
    const b = (await req.json().catch(() => null)) as { url?: string | null; check?: boolean } | null;
    const store = getStore();
    const kind = sheetKind(new URL(req.url).searchParams.get('kind'));
    if (b && 'url' in b) {
      if (!session.isAdmin) return NextResponse.json({ error: 'Only a manager can change the link.' }, { status: 403 });
      const url = b.url ? String(b.url).trim() : null;
      if (url && !/^https:\/\/([a-z0-9-]+\.)*(sharepoint\.com|1drv\.ms|onedrive\.live\.com)\//i.test(url) && !/^drives\/[^/\s]+\/items\/[^/\s]+$/.test(url))
        return NextResponse.json({ error: 'That doesn\'t look like a OneDrive or SharePoint link.' }, { status: 400 });
      await setSheetUrl(store, url, kind);
      if (!url) return NextResponse.json({ linked: false, status: await getSheetStatus(store, kind) });
    }
    const status = await autoSync(store, true, kind);
    return NextResponse.json({ linked: !!(await getSheetUrl(store, kind)), status });
  } catch (e) {
    return serverError('sheet link', e);
  }
}
