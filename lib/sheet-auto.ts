import 'server-only';
import type { Store } from './store';
import { parseSheet, planSync } from './sheet';
import { todayISO } from './days';

// Reads the containers workbook straight from a OneDrive/SharePoint share link.
// The link must allow viewing without signing in ("Anyone with the link can view").

export type SheetStatus = { lastTry?: string; lastOk?: string; ok?: boolean; error?: string; summary?: { added: number; moved: number; updated: number; completeStillOnBoard: number } };
const URL_KEY = 'sheet_url';
const STATUS_KEY = 'sheet_status';
const EVERY_MS = 10 * 60e3;

export function downloadCandidates(link: string): string[] {
  const u = new URL(link.trim());
  const out: string[] = [];
  // SharePoint / OneDrive for Business: add download=1
  const d = new URL(u);
  d.searchParams.set('download', '1');
  out.push(d.toString());
  // Personal OneDrive (1drv.ms / onedrive.live.com): the public shares API
  const b64 = Buffer.from(link.trim()).toString('base64').replace(/=+$/, '').replace(/\//g, '_').replace(/\+/g, '-');
  out.push(`https://api.onedrive.com/v1.0/shares/u!${b64}/root/content`);
  return out;
}

export async function downloadSheet(link: string): Promise<Buffer> {
  let lastErr = '';
  for (const url of downloadCandidates(link)) {
    try {
      const r = await fetch(url, { redirect: 'follow', headers: { 'User-Agent': 'obrienyard-board' }, signal: AbortSignal.timeout(30e3) });
      if (!r.ok) {
        lastErr = `code ${r.status}`;
        continue;
      }
      const buf = Buffer.from(await r.arrayBuffer());
      // An .xlsx file is a zip, which starts with "PK". Anything else is usually a Microsoft sign-in page.
      if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return buf;
      lastErr = 'got a web page instead of the file';
    } catch (e) {
      lastErr = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(`Couldn't download the sheet (${lastErr}). Check the link is set to "Anyone with the link can view".`);
}

export async function syncBuffer(store: Store, buf: Buffer, who: string, preview = false) {
  const parsed = parseSheet(buf, todayISO());
  const [{ containers }, gone] = await Promise.all([store.getState(), store.gatedOut()]);
  const plan = planSync(parsed.rows, parsed.complete, containers, gone);
  let failed = 0;
  if (!preview) for (const op of plan.ops) if (!(await store.apply(op, who)).ok) failed++;
  return { added: plan.added, moved: plan.moved, updated: plan.updated, skippedOld: parsed.skippedOld, completeStillOnBoard: plan.completeStillOnBoard, failed };
}

export const getSheetUrl = (store: Store) => store.getSetting<string>(URL_KEY);
export const setSheetUrl = (store: Store, url: string | null) => store.setSetting(URL_KEY, url);
export const getSheetStatus = async (store: Store) => (await store.getSetting<SheetStatus>(STATUS_KEY)) ?? {};

// Runs at most every 10 minutes (or now, if forced). Called in the background when the board is open.
export async function autoSync(store: Store, force = false): Promise<SheetStatus | null> {
  const url = await getSheetUrl(store);
  if (!url) return null;
  const status = await getSheetStatus(store);
  if (!force && status.lastTry && Date.now() - Date.parse(status.lastTry) < EVERY_MS) return null;
  const now = new Date().toISOString();
  await store.setSetting(STATUS_KEY, { ...status, lastTry: now });
  let next: SheetStatus;
  try {
    const r = await syncBuffer(store, await downloadSheet(url), 'Containers sheet');
    next = { lastTry: now, lastOk: now, ok: true, summary: { added: r.added, moved: r.moved, updated: r.updated, completeStillOnBoard: r.completeStillOnBoard.length } };
  } catch (e) {
    next = { ...status, lastTry: now, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  await store.setSetting(STATUS_KEY, next);
  return next;
}
