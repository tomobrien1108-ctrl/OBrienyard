import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { clearSession, createSession, currentDevice, registerDevice, renewDevice, tabletFree, tabletUsed } from '@/lib/session';
import { dockRoleOf, pinAllowed, yardOK } from '@/lib/roles';
import { checkCode, newSecret, otpauthUrl } from '@/lib/totp';
import QRCode from 'qrcode';
import bcrypt from 'bcryptjs';
import { randomInt } from 'node:crypto';
import { maskMobile, sendSms, smsConfigured } from '@/lib/sms';
import { track } from '@/lib/security';

export const dynamic = 'force-dynamic';

// Two ways in:
// - email + password (computers; a Super user sets up a yard tablet afterwards, under Settings: see /api/device)
// - name + PIN, only on a registered yard tablet (or anywhere until the first email sign in is set up)
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => null)) as { staffId?: string; pin?: string; email?: string; password?: string; code?: string; resend?: boolean } | null;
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
      // Every office sign in also needs a 6-digit code. Only the yard tablet login (a Forklift view account) skips it:
      // it just sets the tablet up. The code is texted to their mobile; anyone without a mobile on file (or before
      // text messages are set up) signs in with email and password only, unless LOGIN_APP_CODE=on turns the
      // authenticator app on as the fallback.
      if (dockRoleOf(r.staff) !== 'forklift') {
        const code = String(body.code ?? '').replace(/\s/g, '');
        const mobile = r.staff.mobile;
        if (mobile && (smsConfigured() || store.demo)) {
          const c = await store.getSmsCode(r.staff.id);
          if (!code || body.resend) {
            // A fresh code at most every 30 seconds; it works for 5 minutes.
            if (c.hash && c.expires > Date.now() && Date.now() - c.sent < 30_000) return NextResponse.json({ needCode: true, sms: maskMobile(mobile) });
            const fresh = String(randomInt(0, 1e6)).padStart(6, '0');
            await store.setSmsCode(r.staff.id, { hash: await bcrypt.hash(fresh, 8), expires: Date.now() + 5 * 60e3, sent: Date.now() });
            if (store.demo && !smsConfigured()) return NextResponse.json({ needCode: true, sms: maskMobile(mobile), demoCode: fresh });
            try {
              await sendSms(mobile, `${fresh} is your O'Brien Logistics sign-in code. It works for 5 minutes. Don't share it with anyone.`);
            } catch (e) {
              console.error('[sms]', e);
              await store.setSmsCode(r.staff.id, null);
              return NextResponse.json({ error: "Couldn't send the text message. Try again in a minute." }, { status: 502 });
            }
            return NextResponse.json({ needCode: true, sms: maskMobile(mobile) });
          }
          if (!c.hash || c.expires < Date.now()) return NextResponse.json({ error: 'That code has run out. Tap "Text me a new code".', needCode: true, sms: maskMobile(mobile) }, { status: 401 });
          if (!(await bcrypt.compare(code, c.hash))) {
            const f = await store.noteFail(r.staff.id);
            if (f === 'locked') await store.setSmsCode(r.staff.id, null);
            await track({ kind: f === 'locked' ? 'login-locked' : 'login-failed', staffId: r.staff.id, name: r.staff.name, detail: 'Right password, wrong texted code' });
            return NextResponse.json({ error: f === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'That code is wrong. Check the latest text.', needCode: true, sms: maskMobile(mobile) }, { status: 401 });
          }
          await store.setSmsCode(r.staff.id, null);
          await store.codeOk(r.staff.id);
        } else if (process.env.LOGIN_APP_CODE === 'on') {
          const t = await store.getTotp(r.staff.id);
          const secret = t.secret ?? t.pending;
          if (!code || !secret) {
            if (t.secret) return NextResponse.json({ needCode: true });
            const pending = t.pending ?? newSecret();
            if (!t.pending) await store.setTotp(r.staff.id, { pending });
            const url = otpauthUrl(pending, email);
            return NextResponse.json({ needCode: true, setup: { qr: await QRCode.toDataURL(url, { margin: 1, width: 220 }), key: pending.replace(/(.{4})/g, '$1 ').trim() } });
          }
          if (!checkCode(secret, code)) {
            const f = await store.noteFail(r.staff.id);
            await track({ kind: f === 'locked' ? 'login-locked' : 'login-failed', staffId: r.staff.id, name: r.staff.name, detail: 'Right password, wrong authenticator app code' });
            return NextResponse.json({ error: f === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'That code is wrong or has expired. Try the newest code.', needCode: true }, { status: 401 });
          }
          await store.codeOk(r.staff.id);
          if (!t.secret) await store.setTotp(r.staff.id, { secret: t.pending, pending: null });
        }
      }
      // A Forklift view account with a password is a yard tablet login: signing in with it sets this device up as a
      // yard tablet, so forklift operators then sign in here with their name and PIN.
      const tabletLogin = dockRoleOf(r.staff) === 'forklift';
      // Setting up a yard tablet doesn't leave anyone signed in on it: the tablet goes straight to the name + PIN screen.
      if (tabletLogin) {
        await registerDevice(r.staff.name, req.headers.get('user-agent') ?? '');
        await clearSession();
        await track({ kind: 'tablet-registered', staffId: r.staff.id, name: r.staff.name, tablet: true, detail: `${r.staff.name} signed in with email + password and set up a new yard tablet` });
        return NextResponse.json({ tablet: true });
      }
      await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
      await tabletFree().catch(() => {}); // on a yard tablet: whoever was signed in there isn't any more
      await track({ kind: 'login-ok', staffId: r.staff.id, name: r.staff.name, admin: r.staff.is_admin, detail: 'Email + password' });
      return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
    }

    if (!body?.staffId || !/^\d{4}$/.test(body.pin ?? '')) return NextResponse.json({ error: 'Enter your 4-digit PIN' }, { status: 400 });
    const dev = await currentDevice();
    const tablet = !!dev;
    if (!tablet && (await store.hasEmailLogins())) {
      const p = await store.getStaff(body.staffId).catch(() => null);
      await track({ kind: 'device-refused', staffId: body.staffId, name: p?.name, role: p ? dockRoleOf(p) : null });
      return NextResponse.json({ error: 'This device is not a yard tablet. Sign in with your email and password.' }, { status: 403 });
    }
    // Name + PIN is only for Forklift view users (once email sign in is set up). Everyone else uses email and password.
    const who = await store.getStaff(body.staffId);
    if (who && !pinAllowed(who, await store.hasEmailLogins())) {
      await track({ kind: 'access-refused', staffId: who.id, name: who.name, role: dockRoleOf(who), tablet, detail: 'Office sign-in tried with a PIN' });
      return NextResponse.json({ error: 'Sign in with your email and password.' }, { status: 403 });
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
    await renewDevice();
    // Tied to this tablet: unregistering it signs this person out too.
    await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin }, dev);
    if (dev) await tabletUsed(dev, r.staff.name).catch(() => {});
    await track({ kind: 'login-ok', staffId: r.staff.id, name: r.staff.name, admin: r.staff.is_admin, tablet, detail: tablet ? 'Name + PIN on a yard tablet' : 'Name + PIN' });
    return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
  } catch (e) {
    return serverError('sign-in', e);
  }
}
