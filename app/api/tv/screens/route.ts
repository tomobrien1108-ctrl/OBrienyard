import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { cleanCode, isCode } from '@/lib/pair-code';
import { track } from '@/lib/security';
import { getSession } from '@/lib/session';
import { dockRoleOf } from '@/lib/roles';
import { getStore } from '@/lib/store';
import { addScreen, removeScreen, screens, screensSeen } from '@/lib/tv';

export const dynamic = 'force-dynamic';

// The list of bookings TVs. Super users and Supervisors, checked fresh so a role change applies straight away.
async function superUser() {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  return p && (p.is_admin || dockRoleOf(p) === 'supervisor') ? p : null;
}
const denied = () => NextResponse.json({ error: 'Only a Super user or Supervisor can manage TV screens.' }, { status: 403 });
async function answer() {
  const [list, seen] = await Promise.all([screens(), screensSeen()]);
  return NextResponse.json({ screens: list.map(({ code: _code, ...s }) => ({ ...s, seen: seen[s.id] ?? null })) }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function GET() {
  try {
    if (!(await superUser())) return denied();
    return await answer();
  } catch (e) {
    return serverError('TV screens', e);
  }
}

// { code: 'the code on the TV', name: 'Lunch room' } connects that TV.
export async function POST(req: Request) {
  try {
    const p = await superUser();
    if (!p) return denied();
    const b = (await req.json().catch(() => null)) as { code?: unknown; name?: unknown } | null;
    const code = cleanCode(b?.code);
    if (!isCode(code)) return NextResponse.json({ error: 'Type the 6 letters and numbers shown on the TV.' }, { status: 400 });
    const name = (typeof b?.name === 'string' ? b.name.trim().slice(0, 40) : '') || 'TV';
    await addScreen(code, name, p.name);
    await track({ kind: 'tv-added', staffId: p.id, name: p.name, detail: `${p.name} connected a bookings TV: ${name}` });
    return await answer();
  } catch (e) {
    return serverError('TV screens', e);
  }
}

// ?id= cuts one TV off.
export async function DELETE(req: Request) {
  try {
    const p = await superUser();
    if (!p) return denied();
    const gone = await removeScreen(new URL(req.url).searchParams.get('id') ?? '');
    if (gone) await track({ kind: 'tv-removed', staffId: p.id, name: p.name, detail: `${p.name} disconnected a bookings TV: ${gone.name}` });
    return await answer();
  } catch (e) {
    return serverError('TV screens', e);
  }
}
