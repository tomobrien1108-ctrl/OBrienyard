import { serverError } from '@/lib/api-error';
import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';
import { clearSession, createSession, isRegisteredDevice, registerDevice } from '@/lib/session';
import { dockRoleOf, pinAllowed, yardOK } from '@/lib/roles';
import { checkCode, newSecret, otpauthUrl } from '@/lib/totp';
import QRCode from 'qrcode';
import bcrypt from 'bcryptjs';
import { randomInt } from 'node:crypto';
import { maskMobile, sendSms, smsConfigured } from '@/lib/sms';

export const dynamic = 'force-dynamic';

// Two ways in:
// - email + password (computers, and a manager registering a yard tablet with tablet: true)
// - name + PIN, only on a registered yard tablet (or anywhere until the first email sign in is set up)
export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => null)) as { staffId?: string; pin?: string; email?: string; password?: string; tablet?: boolean; code?: string; resend?: boolean } | null;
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
            return NextResponse.json({ error: f === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'That code is wrong or has expired. Try the newest code.', needCode: true }, { status: 401 });
          }
          await store.codeOk(r.staff.id);
          if (!t.secret) await store.setTotp(r.staff.id, { secret: t.pending, pending: null });
        }
      }
      // A Forklift view account with a password is a yard tablet login: signing in with it sets this device up as a
      // yard tablet, so forklift operators then sign in here with their name and PIN.
      const tabletLogin = dockRoleOf(r.staff) === 'forklift';
      if (body.tablet && !r.staff.is_admin && !tabletLogin) return NextResponse.json({ error: 'Only a manager or the yard tablet login can set up a yard tablet.' }, { status: 403 });
      // Setting up a yard tablet doesn't leave anyone signed in on it: the tablet goes straight to the name + PIN screen.
      if (body.tablet || tabletLogin) {
        await registerDevice(r.staff.name);
        await clearSession();
        return NextResponse.json({ tablet: true });
      }
      await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
      return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
    }

    if (!body?.staffId || !/^\d{4}$/.test(body.pin ?? '')) return NextResponse.json({ error: 'Enter your 4-digit PIN' }, { status: 400 });
    if (!(await isRegisteredDevice()) && (await store.hasEmailLogins()))
      return NextResponse.json({ error: 'This device is not a yard tablet. Sign in with your email and password.' }, { status: 403 });
    // Name + PIN is only for Forklift view users (once email sign in is set up). Everyone else uses email and password.
    const who = await store.getStaff(body.staffId);
    if (who && !pinAllowed(who, await store.hasEmailLogins())) return NextResponse.json({ error: 'Sign in with your email and password.' }, { status: 403 });
    const r = await store.checkPin(body.staffId, body.pin!);
    if (!r.ok) {
      const msg = r.error === 'locked' ? 'Too many tries. Wait 5 minutes and try again.' : 'Wrong PIN. Try again.';
      return NextResponse.json({ error: msg }, { status: 401 });
    }
    // Yard tablets are for forklift operators only once email sign in is on; office staff use their email there.
    if (dockRoleOf(r.staff) !== 'forklift' && (await isRegisteredDevice()) && ((await store.hasEmailLogins()) || (await store.listStaff()).some((p) => !!p.email)))
      return NextResponse.json({ error: 'This tablet is for forklift operators. Use Office sign in with your email and password.' }, { status: 403 });
    await createSession({ sub: r.staff.id, name: r.staff.name, canMove: r.staff.can_move, isAdmin: r.staff.is_admin });
    return NextResponse.json({ name: r.staff.name, canMove: r.staff.can_move, dockRole: dockRoleOf(r.staff), yard: yardOK(r.staff) });
  } catch (e) {
    return serverError('sign-in', e);
  }
}
