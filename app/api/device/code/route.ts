import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { cleanCode, isCode } from '@/lib/pair-code';
import { track } from '@/lib/security';
import { approveTablet, clearSession, getSession, tabletByCode } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// The tablet's side (/tablet), asked every few seconds with nobody signed in: the code to show,
// or { tablet: true } once a Super user has typed that code in.
export async function POST(req: Request) {
  try {
    const r = await tabletByCode(req.headers.get('user-agent') ?? '');
    if ('code' in r) return NextResponse.json(r, { headers: { 'Cache-Control': 'no-store' } });
    if (r.added) {
      // Nobody stays signed in on a new yard tablet; operators sign in with their own user code and PIN.
      await clearSession();
      await track({ kind: 'tablet-registered', name: r.added.by, tablet: true, detail: `${r.added.name} was set up as a yard tablet with a code typed in by ${r.added.by}` });
    }
    return NextResponse.json({ tablet: true }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    console.error('[tablet code]', e);
    // Anyone can open /tablet, so no details in the answer.
    return NextResponse.json({ error: 'Server problem' }, { status: 500 });
  }
}

// { code: 'the code on the tablet', name: 'Dock 1' }: a Super user, on their own phone or computer, lets that tablet in.
export async function PUT(req: Request) {
  try {
    const s = await getSession();
    const p = s ? await getStore().getStaff(s.sub) : null;
    if (!p?.is_admin) {
      if (s) await track({ kind: 'access-refused', staffId: s.sub, name: s.name, detail: 'Tried to set up a yard tablet' });
      return NextResponse.json({ error: 'Only a Super user can set up a yard tablet.' }, { status: 403 });
    }
    const b = (await req.json().catch(() => null)) as { code?: unknown; name?: unknown } | null;
    const code = cleanCode(b?.code);
    if (!isCode(code)) return NextResponse.json({ error: 'Type the 6 letters and numbers shown on the tablet.' }, { status: 400 });
    const name = typeof b?.name === 'string' ? b.name.trim().replace(/\s+/g, ' ').slice(0, 40) : '';
    if (!(await approveTablet(code, name, p.name))) return NextResponse.json({ error: 'That code has already been used. Get a new code on the tablet.' }, { status: 400 });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('tablet code', e);
  }
}
