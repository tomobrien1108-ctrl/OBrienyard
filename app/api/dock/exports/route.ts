import crypto from 'node:crypto';
import { NextResponse } from 'next/server';
import { serverError } from '@/lib/api-error';
import { senders } from '@/lib/carrier-mail';
import { dayBefore, dayReport } from '@/lib/day-report';
import { docList, docMisfit, docType, isDoc } from '@/lib/dock-docs';
import { allColumns, getExports, isType, setExports, startNext, taskList, TASKS, type DayCond, type ExportDef } from '@/lib/dock-exports';
import { logAdmin } from '@/lib/dock-log';
import { addresses } from '@/lib/dock-mail';
import { NOTIFY_EVENTS, notifyLog, ruleMatches, sendTest } from '@/lib/dock-notify';
import { getSession } from '@/lib/session';
import { getStore } from '@/lib/store';
import { yardNow } from '@/lib/tv';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

// File exports (Settings > File exports in the dock app). Super users only, read fresh so a role change applies at once.
async function superUser() {
  const s = await getSession();
  const p = s ? await getStore().getStaff(s.sub) : null;
  return p?.is_admin ? p : null;
}
const refuse = (error: string, status = 400) => NextResponse.json({ error }, { status });
const str = (v: unknown, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function cond(v: unknown, min: number, max: number): DayCond {
  const c = (v && typeof v === 'object' ? v : {}) as { is?: unknown; not?: unknown };
  return typeof c.is === 'number' && Number.isInteger(c.is) && c.is >= min && c.is <= max ? { is: c.is, not: c.not === true } : null;
}

function read(v: unknown): ExportDef | string {
  const r = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  if (!isType(r.type)) return 'Pick a file type.';
  const time = str(r.time, 5);
  if (r.type === 'daily' && !/^([01]\d|2[0-3]):[03]0$/.test(time)) return 'Pick the time to send it.';
  const to = addresses(str(r.to, 1000));
  if (!to) return "One of the email addresses doesn't look right. Use up to 10, with commas between them.";
  if (!to.length) return 'Add the email address to send it to.';
  const customer = str(r.customer), tasks = taskList(r);
  // A document is a PDF, so columns don't apply to it.
  const doc = isDoc(r.type);
  const misfit = isDoc(r.type) && docMisfit(r.type, customer, tasks);
  if (misfit) return misfit;
  const columns = allColumns().filter((c) => doc || Array.isArray(r.columns) && r.columns.includes(c));
  if (!columns.length) return 'Tick at least one column.';
  if (r.dom != null && !cond(r.dom, 1, 31)) return 'The day of the month is a number from 1 to 31.';
  return { id: str(r.id, 64) || crypto.randomUUID(), customer, carrier: str(r.carrier), tasks, type: r.type, time: r.type === 'daily' ? time : '', to, dow: cond(r.dow, 0, 6), dom: cond(r.dom, 1, 31), columns, on: r.on !== false };
}

// For the change log.
const inWords = (r: ExportDef) => [r.customer || 'all customers', r.carrier, r.tasks.join(' + '), `${r.type === 'daily' ? 'daily' : isDoc(r.type) ? docType(r.type).label : NOTIFY_EVENTS[r.type]}${r.time ? ` at ${r.time}` : ''}`, `to ${r.to.join(', ')}`, r.on ? '' : 'turned off'].filter(Boolean).join(', ');

async function state() {
  const [exports, log, via] = await Promise.all([getExports(), notifyLog(), senders()]);
  return NextResponse.json({ exports, log, sender: via[0]?.from ?? '', events: NOTIFY_EVENTS, papers: docList(), columns: allColumns(), tasks: TASKS, yesterday: dayBefore(yardNow().date) }, { headers: { 'Cache-Control': 'no-store' } });
}

// ?day=2026-12-30 downloads that day's bookings, and &customer= only that customer's.
export async function GET(req: Request) {
  try {
    if (!(await superUser())) return refuse('Only a Super user can use file exports.', 403);
    const q = new URL(req.url).searchParams;
    const day = q.get('day');
    if (day === null) return await state();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) return refuse('Pick a date.');
    const customer = str(q.get('customer'));
    const r = await dayReport(day, allColumns(), (a) => ruleMatches({ customer, carrier: '', tasks: [] }, a));
    return new NextResponse(new Uint8Array(r.content), {
      headers: { 'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'Content-Disposition': `attachment; filename="Dock bookings ${day}.xlsx"`, 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return serverError('dock exports', e);
  }
}

// { op: 'save' | 'test', export } or { op: 'del', id }
export async function POST(req: Request) {
  try {
    const p = await superUser();
    if (!p) return refuse('Only a Super user can use file exports.', 403);
    const b = (await req.json().catch(() => null)) as { op?: unknown; export?: unknown; id?: unknown } | null;
    if (b?.op === 'del') {
      const list = await getExports();
      const gone = list.find((r) => r.id === b.id);
      await setExports(list.filter((r) => r.id !== b.id));
      if (gone) await logAdmin(p.name, `File export deleted: ${inWords(gone)}`);
      return await state();
    }
    if (b?.op !== 'save' && b?.op !== 'test') return refuse('Bad request');
    const r = read(b.export);
    if (typeof r === 'string') return refuse(r);
    if (b.op === 'test') {
      try {
        await sendTest(r);
      } catch (e) {
        console.error('[dock export] test', e);
        return refuse(`The test wasn't sent. ${e instanceof Error ? e.message : ''}`, 502);
      }
      return NextResponse.json({ to: r.to });
    }
    const list = await getExports();
    const was = list.find((x) => x.id === r.id);
    if (!was && list.length >= 100) return refuse("That's the most exports there can be (100). Delete one first.");
    await startNext(r, was);
    await setExports(was ? list.map((x) => (x.id === r.id ? r : x)) : [...list, r]);
    if (!was) await logAdmin(p.name, `File export added: ${inWords(r)}`);
    else if (JSON.stringify(was) !== JSON.stringify(r)) await logAdmin(p.name, `File export changed: ${inWords(r)}${inWords(was) === inWords(r) ? ' (days or columns)' : `. It was: ${inWords(was)}`}`);
    return await state();
  } catch (e) {
    return serverError('dock exports', e);
  }
}
