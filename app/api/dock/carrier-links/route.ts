import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { addCarrierLink, carrierLinks, removeCarrierLink } from '@/lib/carrier-links';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// The booking links sent to carriers. Super users only, checked fresh so a role change applies straight away.
async function superUser() {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  return p?.is_admin ? p : null;
}
const denied = () => NextResponse.json({ error: 'Only a Super user can manage booking links.' }, { status: 403 });
const answer = (links: unknown) => NextResponse.json({ links }, { headers: { 'Cache-Control': 'no-store' } });

export async function GET() {
  try {
    if (!(await superUser())) return denied();
    return answer(await carrierLinks());
  } catch (e) {
    return serverError('booking links', e);
  }
}

// { carrier: 'Name' } for one carrier, { carrier: '' } for a link any carrier can use.
export async function POST(req: Request) {
  try {
    const p = await superUser();
    if (!p) return denied();
    const b = (await req.json().catch(() => null)) as { carrier?: unknown } | null;
    if (typeof b?.carrier !== 'string') return NextResponse.json({ error: 'Bad request' }, { status: 400 });
    return answer(await addCarrierLink(b.carrier.trim().slice(0, 80), p.name));
  } catch (e) {
    return serverError('booking links', e);
  }
}

// ?id= turns one link off. Bookings already made with it stay.
export async function DELETE(req: Request) {
  try {
    const p = await superUser();
    if (!p) return denied();
    return answer(await removeCarrierLink(new URL(req.url).searchParams.get('id') ?? '', p.name));
  } catch (e) {
    return serverError('booking links', e);
  }
}
