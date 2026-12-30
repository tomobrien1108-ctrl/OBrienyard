import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import type { StaffLogin } from '@/lib/types';
import { createSession, getSession, isRegisteredDevice, renameOnTablets } from '@/lib/session';
import { renameInDock } from '@/lib/dock';
import { packerIdOf, cleanPackerId } from '@/lib/packer';
import { cleanMobile } from '@/lib/sms';
import { dockRoleOf, isDockRole, pinAllowed, portalOK, yardOK } from '@/lib/roles';
import { track } from '@/lib/security';

export const dynamic = 'force-dynamic';

// Supervisors manage the people below them: they can add, change and remove View only, Booker, Requester and
// Forklift view users, but never touch a Super user or another Supervisor, or make anyone either of those.
const LOWER = ['view', 'booker', 'requester', 'forklift'];
type Who = { is_admin?: boolean; dock_role?: string | null };
const isSupervisor = (p: Who | null | undefined) => !!p && !p.is_admin && dockRoleOf(p) === 'supervisor';
const isLower = (p: Who) => !p.is_admin && LOWER.includes(dockRoleOf(p));

// Names for the sign-in screen. needsSetup: nobody exists yet, so the first person sets themselves up.
export async function GET() {
  const store = getStore();
  try {
    const staff = await store.listStaff();
    const session = await getSession();
    // Read fresh, so someone who is no longer a Manager / Super user stops seeing everyone's details straight away.
    const me = session ? await store.getStaff(session.sub) : null;
    const full = !!me?.is_admin || isSupervisor(me);
    // A Supervisor sees everyone, so they know who's there, but only the people below them can be changed.
    const locked = (p: Who) => !me?.is_admin && !isLower(p);
    const tablet = await isRegisteredDevice();
    // Computers sign in with email + password once a manager has one; tablets keep the name + PIN screen.
    const emailOn = await store.hasEmailLogins();
    const mode = !tablet && emailOn ? 'email' : 'pin';
    // A yard tablet only lists forklift operators. Office staff use email + password (the "Office sign in" link).
    // Until someone has an email sign in, everyone is listed so nobody is locked out.
    const forkliftOnly = tablet && (emailOn || staff.some((p) => !!p.email));
    // A Forklift view account with an email is the yard tablet's own login, not a person, so it isn't listed.
    const names = forkliftOnly ? staff.filter((p) => dockRoleOf(p) === 'forklift' && !p.email) : staff;
    return NextResponse.json({ appCode: process.env.LOGIN_APP_CODE === 'on',
      manage: me?.is_admin ? 'all' : full ? 'lower' : null,
      staff: full ? staff.map((p) => ({ id: p.id, name: p.name, packer_id: p.packer_id ?? null, packer: packerIdOf(p), can_move: p.can_move, is_admin: p.is_admin, email: p.email ?? null, mobile: p.mobile ?? null, pin_ok: pinAllowed(p, emailOn), login: !!p.has_password, totp: !!p.has_totp, dock_role: dockRoleOf(p), yard: yardOK(p), portal: portalOK(p), ...(locked(p) ? { locked: true } : {}) })) : mode === 'pin' ? names.map((p) => ({ id: p.id, name: p.name, ...(forkliftOnly ? { code: packerIdOf(p) } : {}) })) : [],
      demo: store.demo,
      needsSetup: !store.demo && staff.length === 0,
      mode,
      tablet,
      forkliftOnly,
      // Lets a device that isn't a tablet yet reach the email sign in (e.g. to sign in with the yard tablet login).
      emailAny: emailOn || staff.some((p) => !!p.email),
    });
  } catch (e) {
    return serverError('staff list', e);
  }
}

// Add or change a person. Allowed for a manager, or for anyone when nobody exists yet (that person becomes a manager).
export async function POST(req: Request) {
  try {
  const store = getStore();
  const b = (await req.json().catch(() => null)) as { id?: string; name?: string; pin?: string; canMove?: boolean; isAdmin?: boolean; email?: string | null; password?: string | null; dockRole?: string; yardAccess?: boolean; portalAccess?: boolean; resetCode?: string; packerId?: string | null; mobile?: string | null } | null;
  const name = String(b?.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const pin = b?.pin ? String(b.pin) : null;
  if (!name) return NextResponse.json({ error: 'Enter a name.' }, { status: 400 });
  if (pin !== null && !/^\d{4}$/.test(pin)) return NextResponse.json({ error: 'The PIN must be 4 numbers.' }, { status: 400 });
  // id: change this person, whose name may be new. Without it, the name says who.
  const everyone = await store.listStaff();
  const target = b?.id ? everyone.find((s) => s.id === b.id) : everyone.find((s) => s.name === name);
  if (b?.id && !target) return NextResponse.json({ error: 'That person is no longer a user. Reload the page.' }, { status: 400 });
  const oldName = target?.name ?? name;
  const renamed = !!target && oldName !== name;
  // Email sign in: email undefined = leave as is, '' or null = remove it.
  const login: StaffLogin = {};
  if (b && 'email' in b) {
    const email = String(b.email ?? '').trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return NextResponse.json({ error: "That email doesn't look right." }, { status: 400 });
    login.email = email || null;
  }
  if (b?.password) {
    if (String(b.password).length < 8) return NextResponse.json({ error: 'The password needs at least 8 characters.' }, { status: 400 });
    login.password = String(b.password);
  }
  // Dock app role (from Operators, carriers & users > Users and sign in). A Super user is a Manager; the others aren't.
  let isAdmin = b?.isAdmin === true;
  if (b?.dockRole !== undefined) {
    if (!isDockRole(b.dockRole)) return NextResponse.json({ error: 'Pick View only, Booker, Requester, Forklift view, Supervisor or Super user.' }, { status: 400 });
    isAdmin = b.dockRole === 'super';
    if (b.dockRole !== 'super') login.dockRole = b.dockRole;
  }
  // User code for the yard tablets: undefined = leave as is, empty = use the initials rule.
  if (b && 'packerId' in b) {
    const code = cleanPackerId(b.packerId);
    if (code && code.length < 2) return NextResponse.json({ error: 'The user code needs at least 2 letters.' }, { status: 400 });
    const clash = (await store.listStaff()).find((s) => s.id !== target?.id && dockRoleOf(s) === 'forklift' && packerIdOf(s) === code);
    if (code && clash) return NextResponse.json({ error: `${clash.name} already uses user code ${code}.` }, { status: 400 });
    login.packerId = code || null;
  }
  // Mobile for texted sign-in codes: undefined = leave as is, empty = remove.
  if (b && 'mobile' in b) {
    const m = cleanMobile(b.mobile);
    if (m === 'bad') return NextResponse.json({ error: 'Enter an Australian mobile number, like 0412 345 678.' }, { status: 400 });
    login.mobile = m;
  }
  if (typeof b?.yardAccess === 'boolean') login.yardAccess = b.yardAccess;
  if (typeof b?.portalAccess === 'boolean') login.portalAccess = b.portalAccess;
  const session = await getSession();
  const first = everyone.length === 0;
  const actor = session ? await store.getStaff(session.sub) : null;
  if (!first && !actor?.is_admin && !isSupervisor(actor)) {
    await track({ kind: 'access-refused', staffId: session?.sub, name: session?.name ?? 'Not signed in', detail: `Tried to add or change ${name}` });
    return NextResponse.json({ error: 'Only a Super user or Supervisor can add people.' }, { status: 403 });
  }
  if (!first && !actor?.is_admin) {
    // A Supervisor: only people below them, and only into the roles below them.
    const role = login.dockRole ?? (target ? dockRoleOf(target) : 'forklift');
    const why = target && !isLower(target) ? `Only a Super user can change ${target.name}.` : b?.resetCode ? 'Only a Super user can reset a sign-in code app.' : isAdmin || !LOWER.includes(role) ? 'Only a Super user can make someone a Supervisor or Super user.' : '';
    if (why) {
      await track({ kind: 'access-refused', staffId: session?.sub, name: session?.name, detail: `Supervisor tried to change ${target?.name ?? name}` });
      return NextResponse.json({ error: why }, { status: 403 });
    }
    // The yard board and Driver portal aren't a Supervisor's to hand out: new people get neither, and the people
    // they change keep whatever a Super user gave them.
    delete login.yardAccess;
    delete login.portalAccess;
    if (!target) { login.yardAccess = false; login.portalAccess = false; }
  }
  const canMove = !first && !actor?.is_admin ? (target?.can_move ?? false) : b?.canMove !== false;
  // Another Super user can clear someone's authenticator app (lost phone). They set it up again at their next sign in.
  if (b?.resetCode) {
    if (b.resetCode === session!.sub) return NextResponse.json({ error: 'Ask another Super user to reset your sign-in code app.' }, { status: 400 });
    const who = await store.getStaff(b.resetCode);
    await store.setTotp(b.resetCode, { secret: null, pending: null });
    await track({ kind: 'staff-changed', staffId: session!.sub, name: session!.name, detail: `${session!.name} reset the sign-in code app for ${who?.name ?? 'someone'}` });
    return NextResponse.json({ ok: true });
  }
  if (renamed) {
    const taken = everyone.find((s) => s.id !== target.id && s.name.toLowerCase() === name.toLowerCase());
    if (taken) return NextResponse.json({ error: `${taken.name} is already a user. Remove that one first, or use a different name.` }, { status: 400 });
    // Without a user code of their own, their code comes from their name, so it can change with it.
    const own = 'packerId' in login ? login.packerId : target.packer_id;
    const code = packerIdOf({ name, packer_id: own });
    const clash = !own && code !== packerIdOf(target) && (login.dockRole ?? dockRoleOf(target)) === 'forklift' && everyone.find((s) => s.id !== target.id && dockRoleOf(s) === 'forklift' && packerIdOf(s) === code);
    if (clash) return NextResponse.json({ error: `With that name their user code would be ${code}, which ${clash.name} already uses. Type a different user code for them first.` }, { status: 400 });
  }
  if (first) {
    if (!pin) return NextResponse.json({ error: 'Choose a PIN.' }, { status: 400 });
    await store.saveStaff(name, pin, true, true);
    await track({ kind: 'staff-changed', name, detail: `${name} set up the first Super user` });
    const me = (await store.listStaff()).find((s) => s.name === name)!;
    await createSession({ sub: me.id, name: me.name, canMove: true, isAdmin: true });
    return NextResponse.json({ ok: true, signedIn: true });
  }
  try {
    if (login.password && !login.email && !target?.email) throw new Error('Add an email before setting a password.');
    if (!isAdmin && target?.id === session!.sub) throw new Error("You can't take your own Super user / Manager access away. Ask another Super user.");
    await store.saveStaff(oldName, pin, canMove, isAdmin, login);
    if (renamed) {
      await store.renameStaff(target.id, name);
      try {
        await renameInDock(oldName, name);
        await renameOnTablets(oldName, name).catch(() => {});
      } catch (e) {
        // Put the old name back, so pressing Save again does the whole change.
        await store.renameStaff(target.id, oldName);
        throw e;
      }
    }
    // What changed, in words, for the security log.
    const before = target;
    const bits = [
      !before && 'added',
      renamed && `renamed from ${oldName}`,
      isAdmin && !before?.is_admin && 'made a Super user',
      !isAdmin && before?.is_admin && 'no longer a Super user',
      login.dockRole && before && dockRoleOf(before) !== login.dockRole && `role now ${login.dockRole}`,
      pin && before && 'PIN changed',
      login.password && 'password set',
      'email' in login && (login.email ?? null) !== (before?.email ?? null) && (login.email ? 'email changed' : 'email removed'),
    ].filter(Boolean);
    if (bits.length) await track({ kind: 'staff-changed', staffId: session!.sub, name: session!.name, detail: `${session!.name} changed ${name}: ${bits.join(', ')}` });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : 'Could not save.' }, { status: 400 });
  }
  return NextResponse.json({ ok: true });
  } catch (e) {
    return serverError('staff', e);
  }
}

export async function DELETE(req: Request) {
  const session = await getSession();
  const id = new URL(req.url).searchParams.get('id');
  const actor = session ? await getStore().getStaff(session.sub) : null;
  if (!session || (!actor?.is_admin && !isSupervisor(actor))) {
    await track({ kind: 'access-refused', staffId: session?.sub, name: session?.name ?? 'Not signed in', detail: 'Tried to remove someone' });
    return NextResponse.json({ error: 'Only a Super user or Supervisor can remove people.' }, { status: 403 });
  }
  if (!id) return NextResponse.json({ error: 'Missing id' }, { status: 400 });
  if (id === session.sub) return NextResponse.json({ error: "You can't remove yourself." }, { status: 400 });
  const gone = await getStore().getStaff(id);
  if (!actor?.is_admin && (!gone || !isLower(gone))) {
    await track({ kind: 'access-refused', staffId: session.sub, name: session.name, detail: `Supervisor tried to remove ${gone?.name ?? 'someone'}` });
    return NextResponse.json({ error: `Only a Super user can remove ${gone?.name ?? 'that person'}.` }, { status: 403 });
  }
  await getStore().removeStaff(id);
  await track({ kind: 'staff-removed', staffId: session.sub, name: session.name, detail: `${session.name} removed ${gone?.name ?? 'someone'}` });
  return NextResponse.json({ ok: true });
}
