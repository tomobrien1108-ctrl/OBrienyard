import 'server-only';
import { SignJWT, jwtVerify } from 'jose';
import { cookies } from 'next/headers';
import type { Session } from './types';
import { hasDatabase, sessionSecret } from './env';

const COOKIE = 'yard_session';
const HOURS = 14; // one long shift

function secret() {
  const s = sessionSecret();
  if (!s) {
    if (hasDatabase()) throw new Error('No session secret available');
    return new TextEncoder().encode('demo-mode-only-not-secret');
  }
  return new TextEncoder().encode(s);
}

export async function createSession(s: Session) {
  const token = await new SignJWT({ name: s.name, canMove: s.canMove, isAdmin: s.isAdmin })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(s.sub)
    .setIssuedAt()
    .setExpirationTime(`${HOURS}h`)
    .sign(secret());
  (await cookies()).set(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: HOURS * 3600 });
}

export async function getSession(): Promise<Session | null> {
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret());
    if (payload.typ || !payload.sub) return null;
    return { sub: String(payload.sub), name: String(payload.name), canMove: payload.canMove === true, isAdmin: payload.isAdmin === true };
  } catch {
    return null;
  }
}

export async function clearSession() {
  (await cookies()).delete(COOKIE);
}

// A registered yard tablet: set once by a manager under Settings > This device, or by the yard tablet login.
// It lets the device use the quick name + PIN sign in. Browsers cap cookies at 400 days, so each PIN sign in
// starts the time again (renewDevice): a tablet in use never has to be set up twice.
const DEVICE = 'yard_device';
const DEVICE_DAYS = 395;

export async function registerDevice(by: string) {
  const token = await new SignJWT({ typ: 'device', by }).setProtectedHeader({ alg: 'HS256' }).setIssuedAt().setExpirationTime(`${DEVICE_DAYS}d`).sign(secret());
  (await cookies()).set(DEVICE, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: DEVICE_DAYS * 86400 });
}

export async function isRegisteredDevice(): Promise<boolean> {
  const token = (await cookies()).get(DEVICE)?.value;
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, secret());
    return payload.typ === 'device';
  } catch {
    return false;
  }
}

export async function renewDevice() {
  const token = (await cookies()).get(DEVICE)?.value;
  if (!token) return;
  try {
    const { payload } = await jwtVerify(token, secret());
    if (payload.typ === 'device') await registerDevice(String(payload.by ?? ''));
  } catch {}
}

export async function forgetDevice() {
  (await cookies()).delete(DEVICE);
}

// A driver's phone, signed in to the Driver portal with name + PIN. Separate from staff sign in:
// it can only see and update that driver's own jobs. Lasts 30 days so drivers rarely type the PIN.
const DRIVER = 'driver_session';
const DRIVER_DAYS = 30;

export async function createDriverSession(id: string, name: string) {
  const token = await new SignJWT({ typ: 'driver', name }).setProtectedHeader({ alg: 'HS256' }).setSubject(id).setIssuedAt().setExpirationTime(`${DRIVER_DAYS}d`).sign(secret());
  (await cookies()).set(DRIVER, token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/', maxAge: DRIVER_DAYS * 86400 });
}

export async function getDriverSession(): Promise<{ id: string; name: string } | null> {
  const token = (await cookies()).get(DRIVER)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, secret());
    if (payload.typ !== 'driver' || !payload.sub) return null;
    return { id: String(payload.sub), name: String(payload.name) };
  } catch {
    return null;
  }
}

export async function clearDriverSession() {
  (await cookies()).delete(DRIVER);
}
