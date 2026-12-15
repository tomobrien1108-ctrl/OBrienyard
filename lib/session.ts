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
    return { sub: String(payload.sub), name: String(payload.name), canMove: payload.canMove === true, isAdmin: payload.isAdmin === true };
  } catch {
    return null;
  }
}

export async function clearSession() {
  (await cookies()).delete(COOKIE);
}
