import 'server-only';
import { NextResponse } from 'next/server';

// Turn an unexpected server error into a readable JSON answer (and log it in Vercel's logs).
export function serverError(where: string, e: unknown) {
  const err = e as { message?: string; code?: string; details?: string; hint?: string };
  const msg = [err?.message, err?.code, err?.details, err?.hint].filter(Boolean).join(' · ') || String(e);
  console.error(`[${where}]`, e);
  return NextResponse.json({ error: `Server problem (${where}): ${msg.slice(0, 300)}` }, { status: 500 });
}
