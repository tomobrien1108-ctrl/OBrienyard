import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { createSession, isRegisteredDevice, registerDevice } from '@/lib/session';
import { dockRoleOf, pinBlocked, yardOK } from '@/lib/roles';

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
        const msg = r.error === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'Wrong email or password.';
        return NextResponse.json({ error: msg }, { status: 401 });
      }
      if (body.tablet && !r.staff.is_admin) return NextResponse.json({ error: 'Only a manager can set up a yard tablet.' }, { status: 403 });
      await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
      if (body.tablet) await registerDevice(r.staff.name);
      return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
    }

    if (!body?.staffId || !/^\d{4}$/.test(body.pin ?? '')) return NextResponse.json({ error: 'Enter your 4-digit PIN' }, { status: 400 });
    if (!(await isRegisteredDevice()) && (await store.hasEmailLogins()))
      return NextResponse.json({ error: 'This device is not a yard tablet. Sign in with your email and password.' }, { status: 403 });
    // Super users with an email and password sign in on a computer only, never with a PIN on a tablet.
    const who = await store.getStaff(body.staffId);
    if (who && pinBlocked(who)) return NextResponse.json({ error: 'Super users sign in with their email and password on a computer.' }, { status: 403 });
    const r = await store.checkPin(body.staffId, body.pin!);
    if (!r.ok) {
      const msg = r.error === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'Wrong PIN. Try again.';
      return NextResponse.json({ error: msg }, { status: 401 });
    }
    await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
    return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
  } catch (e) {
    return serverError('sign-in', e);
  }
}
