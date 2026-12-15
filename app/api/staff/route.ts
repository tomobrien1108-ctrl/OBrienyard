import { NextResponse } from 'next/server';
import { getStore } from '@/lib/store';

export const dynamic = 'force-dynamic';

// Names for the sign-in screen.
export async function GET() {
  const store = getStore();
  const staff = await store.listStaff();
  return NextResponse.json({ staff: staff.map(({ id, name }) => ({ id, name })), demo: store.demo });
}
