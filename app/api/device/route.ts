import { NextResponse } from 'next/server';
import { clearSession, forgetDevice, getSession, isRegisteredDevice, registerDevice } from '@/lib/session';

export const dynamic = 'force-dynamic';

// Is this device a registered yard tablet (name + PIN sign in)?
export async function GET() {
  return NextResponse.json({ tablet: await isRegisteredDevice() });
}

// A manager makes this device a yard tablet.
export async function POST() {
  const s = await getSession();
  if (!s?.isAdmin) return NextResponse.json({ error: 'Only a manager can set up a yard tablet.' }, { status: 403 });
  await registerDevice(s.name);
  // Sign the manager out so the tablet isn't left signed in as them; staff then pick their own name.
  await clearSession();
  return NextResponse.json({ tablet: true, signedOut: true });
}

// A manager stops this device being a yard tablet (it will need email + password again).
export async function DELETE() {
  const s = await getSession();
  if (!s?.isAdmin) return NextResponse.json({ error: 'Only a manager can change this.' }, { status: 403 });
  await forgetDevice();
  return NextResponse.json({ tablet: false });
}
