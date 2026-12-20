import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { clearSession, createSession, isRegisteredDevice, registerDevice } from '@/lib/session';
import { dockRoleOf, yardOK } from '@/lib/roles';
import { track } from '@/lib/security';

export const dynamic = 'force-dynamic';

// Two ways in:
// - email + password (computers, and a manager registering a yard tablet with tablet: true)
// - name + PIN, only on a registered yard tablet (or anywhere until the first email sign in is set up)
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => null)) as { staffId?: string; pin?: string; email?: string; password?: string; tablet?: boolean } | null;
    const store = getStore();

    if (body?.email !== undefined) {
      const email = String(body.email).trim().toLowerCase();
      const password = String(body.password ?? '');
      if (!email || !password) return NextResponse.json({ error: 'Enter your email and password.' }, { status: 400 });
      const r = await store.checkPassword(email, password);
      if (!r.ok) {
        const known = (await store.listStaff()).find((x) => x.email?.toLowerCase() === email);
        await track({ kind: r.error === 'locked' ? 'login-locked' : 'login-failed', staffId: known?.id, name: known?.name, detail: `Email: ${email.slice(0, 80)}` });
        const msg = r.error === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'Wrong email or password.';
        return NextResponse.json({ error: msg }, { status: 401 });
      }
      // A Forklift view account with a password is a yard tablet login: signing in with it sets this device up as a
      // yard tablet, so forklift operators then sign in here with their name and PIN.
      const tabletLogin = dockRoleOf(r.staff) === 'forklift';
      if (body.tablet && !r.staff.is_admin && !tabletLogin) {
        await track({ kind: 'access-refused', staffId: r.staff.id, name: r.staff.name, role: dockRoleOf(r.staff), detail: 'Tried to set up a yard tablet' });
        return NextResponse.json({ error: 'Only a manager or the yard tablet login can set up a yard tablet.' }, { status: 403 });
      }
      // Setting up a yard tablet doesn't leave anyone signed in on it: the tablet goes straight to the name + PIN screen.
      if (body.tablet || tabletLogin) {
        await registerDevice(r.staff.name);
        await clearSession();
        await track({ kind: 'tablet-registered', staffId: r.staff.id, name: r.staff.name, tablet: true, detail: `${r.staff.name} signed in with email + password and set up a new yard tablet` });
        return NextResponse.json({ tablet: true });
      }
      await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
      await track({ kind: 'login-ok', staffId: r.staff.id, name: r.staff.name, admin: r.staff.is_admin, detail: 'Email + password' });
      return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
    }

    if (!body?.staffId || !/^\d{4}$/.test(body.pin ?? '')) return NextResponse.json({ error: 'Enter your 4-digit PIN' }, { status: 400 });
    const tablet = await isRegisteredDevice();
    if (!tablet && (await store.hasEmailLogins())) {
      const p = await store.getStaff(body.staffId).catch(() => null);
      await track({ kind: 'device-refused', staffId: body.staffId, name: p?.name, role: p ? dockRoleOf(p) : null });
      return NextResponse.json({ error: 'This device is not a yard tablet. Sign in with your email and password.' }, { status: 403 });
    }
    const r = await store.checkPin(body.staffId, body.pin!);
    if (!r.ok) {
      const p = await store.getStaff(body.staffId).catch(() => null);
      await track({ kind: r.error === 'locked' ? 'login-locked' : 'login-failed', staffId: body.staffId, name: p?.name ?? 'Unknown name', tablet, detail: 'Name + PIN' });
      const msg = r.error === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'Wrong PIN. Try again.';
      return NextResponse.json({ error: msg }, { status: 401 });
    }
    // Yard tablets are for forklift operators only once email sign in is on; office staff use their email there.
    if (dockRoleOf(r.staff) !== 'forklift' && tablet && ((await store.hasEmailLogins()) || (await store.listStaff()).some((p) => !!p.email))) {
      await track({ kind: 'access-refused', staffId: r.staff.id, name: r.staff.name, role: dockRoleOf(r.staff), tablet, detail: 'Office sign-in tried with a PIN on a yard tablet' });
      return NextResponse.json({ error: 'This tablet is for forklift operators. Use Office sign in with your email and password.' }, { status: 403 });
    }
    await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
    await track({ kind: 'login-ok', staffId: r.staff.id, name: r.staff.name, admin: r.staff.is_admin, tablet, detail: tablet ? 'Name + PIN on a yard tablet' : 'Name + PIN' });
    return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
  } catch (e) {
    return serverError('sign-in', e);
  }
}
