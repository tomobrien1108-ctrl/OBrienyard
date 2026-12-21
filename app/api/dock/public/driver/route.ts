import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { dockStore, ensureInductionNumbers } from '@/lib/dock';

export const dynamic = 'force-dynamic';

// Has this licence done the site induction? Answers one licence at a time, so the driver list isn't public.
export async function GET(req: Request) {
  const lic = new URL(req.url).searchParams.get('lic')?.toUpperCase().replace(/[^A-Z0-9]/g, '') ?? '';
  if (lic.length < 5) return NextResponse.json({ driver: null });
  try {
    const store = dockStore();
    const lists = await ensureInductionNumbers(store, await store.get('settings', 'docklists'));
    const all = Array.isArray(lists?.drivers) ? (lists.drivers as Record<string, unknown>[]) : [];
    const d = all.find((x) => x.lic === lic);
    return NextResponse.json({ driver: d ? { lic, name: d.name, carrier: d.carrier ?? '', inducted: d.inducted, site: d.site ?? '', ind: d.ind ?? '' } : null }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('dock driver lookup', e);
  }
}
