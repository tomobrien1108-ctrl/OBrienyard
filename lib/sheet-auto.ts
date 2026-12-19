import 'server-only';
import type { Store } from './store';
import { parseSheet, planSync } from './sheet';
import { parseBunker, planBunker } from './bunker';
import { todayISO } from './days';
import { graphDownload, hasGraph } from './graph';
import { googleDownload, isGoogleLink } from './google';

// Reads the containers workbook straight from a OneDrive/SharePoint share link, or a Google Sheets link.
// The link must allow viewing without signing in ("Anyone with the link can view").

export type SheetStatus = { lastTry?: string; lastOk?: string; ok?: boolean; error?: string; summary?: { added: number; moved: number; updated: number; completeStillOnBoard: number };
  bunker?: { tab: string; found: number; placed: number; added: number; toPlace: number; failed: number; errors: string[] };
};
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
  // Google Sheets: read through the board's Google service account, so the sheet can stay company-only.
  if (isGoogleLink(link)) return googleDownload(link);
  // With the company's Microsoft app set up, read through Microsoft Graph (no public link needed).
  if (hasGraph()) {
    const buf = await graphDownload(link);
    if (buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b) return buf;
    throw new Error('Microsoft sent something that is not an Excel file.');
  }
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
  throw new Error(`Couldn't download the sheet (${lastErr}). Check the link is set to "Anyone with the link can view", or ask IT to set up the board's Microsoft app.`);
}

export async function syncBuffer(store: Store, buf: Buffer, who: string, preview = false) {
  const parsed = parseSheet(buf, todayISO());
  const [{ containers }, gone] = await Promise.all([store.getState(), store.gatedOut()]);
  const plan = planSync(parsed.rows, parsed.complete, containers, gone);
  let failed = 0;
  if (!preview) for (const op of plan.ops) if (!(await store.apply(op, who)).ok) failed++;
  return { added: plan.added, moved: plan.moved, updated: plan.updated, skippedOld: parsed.skippedOld, completeStillOnBoard: plan.completeStillOnBoard, failed };
}

// The Bunker daily operations workbook: the board mirrors where the latest day's tab puts each container.
export async function syncBunker(store: Store, buf: Buffer, who: string, preview = false) {
  const parsed = parseBunker(buf, todayISO());
  const { containers } = await store.getState();
  const plan = planBunker(parsed.spots, containers);
  const errors: string[] = [];
  if (!preview)
    for (const op of plan.ops) {
      const r = await store.apply(op, who);
      if (!r.ok) errors.push(`${op.container}: ${r.error}`);
    }
  return { tab: parsed.tab, found: parsed.spots.length, placed: plan.placed, added: plan.added, already: plan.already, tagged: plan.tagged, toPlace: plan.toPlace, otherBoard: plan.otherBoard, failed: errors.length, errors: errors.slice(0, 10) };
}

export type SheetKind = 'containers' | 'bunker';
const KEYS: Record<SheetKind, { url: string; status: string; who: string }> = {
  containers: { url: URL_KEY, status: STATUS_KEY, who: 'Containers sheet' },
  bunker: { url: 'bunker_url', status: 'bunker_status', who: 'Bunker sheet' },
};
export const sheetKind = (v: string | null | undefined): SheetKind => (v === 'bunker' ? 'bunker' : 'containers');

export const getSheetUrl = (store: Store, kind: SheetKind = 'containers') => store.getSetting<string>(KEYS[kind].url);
export const setSheetUrl = (store: Store, url: string | null, kind: SheetKind = 'containers') => store.setSetting(KEYS[kind].url, url);
export const getSheetStatus = async (store: Store, kind: SheetKind = 'containers') => (await store.getSetting<SheetStatus>(KEYS[kind].status)) ?? {};

// Runs at most every 10 minutes (or now, if forced). Called in the background when the board is open.
export async function autoSync(store: Store, force = false, kind: SheetKind = 'containers'): Promise<SheetStatus | null> {
  const K = KEYS[kind];
  const url = await getSheetUrl(store, kind);
  if (!url) return null;
  const status = await getSheetStatus(store, kind);
  if (!force && status.lastTry && Date.now() - Date.parse(status.lastTry) < EVERY_MS) return null;
  const now = new Date().toISOString();
  await store.setSetting(K.status, { ...status, lastTry: now });
  let next: SheetStatus;
  try {
    const buf = await downloadSheet(url);
    if (kind === 'bunker') {
      const r = await syncBunker(store, buf, K.who);
      next = { lastTry: now, lastOk: now, ok: true, bunker: { tab: r.tab, found: r.found, placed: r.placed, added: r.added, toPlace: r.toPlace, failed: r.failed, errors: r.errors } };
    } else {
      const r = await syncBuffer(store, buf, K.who);
      next = { lastTry: now, lastOk: now, ok: true, summary: { added: r.added, moved: r.moved, updated: r.updated, completeStillOnBoard: r.completeStillOnBoard.length } };
    }
  } catch (e) {
    next = { ...status, lastTry: now, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  await store.setSetting(K.status, next);
  return next;
}

// Both sheets, one after the other (containers first, so new arrivals exist before the Bunker sheet places them).
export async function autoSyncAll(store: Store) {
  await autoSync(store, false, 'containers');
  await autoSync(store, false, 'bunker');
}
