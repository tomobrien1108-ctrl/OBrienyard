import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { clearSession, currentDevice, forgetDevice, getSession, registerDevice, tabletList, tablets, unregisterTablet } from '@/lib/session';
import { getStore } from '@/lib/store';
import { track } from '@/lib/security';

export const dynamic = 'force-dynamic';

// Super users / managers only, read fresh.
async function isSuper() {
  const s = await getSession();
  return s && (await getStore().getStaff(s.sub))?.is_admin ? s : null;
}

// Is this device a registered yard tablet (name + PIN sign in)? ?list=1 (Super users): every registered tablet.
export async function GET(req: Request) {
  try {
    const me = await currentDevice();
    if (!new URL(req.url).searchParams.get('list')) return NextResponse.json({ tablet: !!me });
    if (!(await isSuper())) return NextResponse.json({ error: 'Only a Super user can see the tablets.' }, { status: 403 });
    const list = await tabletList();
    return NextResponse.json({ tablet: !!me, tablets: list.map(({ code: _code, ...t }) => ({ ...t, current: t.id === me })), legacyOff: !!(await tablets()).legacyOff }, { headers: { 'Cache-Control': 'no-store' } });
  } catch (e) {
    return serverError('tablets', e);
  }
}

// A manager makes this device a yard tablet.
export async function POST(req: Request) {
  const s = await isSuper();
  if (!s) {
    const me = await getSession();
    if (me) await track({ kind: 'access-refused', staffId: me.sub, name: me.name, detail: 'Tried to set up a yard tablet' });
    return NextResponse.json({ error: 'Only a manager can set up a yard tablet.' }, { status: 403 });
  }
  await registerDevice(s.name, req.headers.get('user-agent') ?? '');
  await track({ kind: 'tablet-registered', staffId: s.sub, name: s.name, detail: `${s.name} set up a new yard tablet` });
  // Sign the manager out so the tablet isn't left signed in as them; staff then pick their own name.
  await clearSession();
  return NextResponse.json({ tablet: true, signedOut: true });
}

// Stop a device being a yard tablet. No id: this device. ?id=<tablet>: a lost or stolen one, from any computer.
// ?all=1: every tablet (each then needs setting up again).
// Its PINs stop working and anyone signed in on it is signed out within a few seconds.
export async function DELETE(req: Request) {
  const s = await isSuper();
  if (!s) return NextResponse.json({ error: 'Only a manager can change this.' }, { status: 403 });
  try {
    const u = new URL(req.url).searchParams;
    const id = u.get('id');
    let detail: string;
    if (u.get('all') === '1') {
      await unregisterTablet('all');
      detail = `${s.name} unregistered every yard tablet`;
    } else if (id) {
      const t = (await tablets(true)).list.find((x) => x.id === id);
      await unregisterTablet(id);
      detail = `${s.name} unregistered ${t?.name ?? 'a yard tablet'}`;
    } else {
      await forgetDevice();
      detail = `${s.name} stopped a device being a yard tablet`;
    }
    await track({ kind: 'tablet-removed', staffId: s.sub, name: s.name, detail });
    return NextResponse.json({ tablet: !!(await currentDevice()) });
  } catch (e) {
    return serverError('tablets', e);
  }
}
