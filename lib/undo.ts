import 'server-only';
import crypto from 'node:crypto';
import type { Store } from './store';
import type { Movement, Op } from './types';
import { isValidPlace, type TagKey } from './config';

// Undo a sheet upload. Every upload logs its changes under "<name> (sheet upload)" or
// "<name> (Bunker sheet upload)" with one shared time, so one upload = one batch.
// - Containers the upload added (and that weren't on the board before) are removed completely.
// - Containers it moved go back where they were, if nobody has moved them since.
// - Loading colours it changed go back to what they were.
// - ETA, line and customer changes from the containers sheet stay (the old values weren't recorded).

export type Batch = { key: string; who: string; at: string; added: number; moved: number; updated: number };
const UNDONE_KEY = 'undone_uploads';

const batchKey = (m: Movement) => `${m.staff_name}|${m.at}`;

export async function listBatches(store: Store, hours = 24): Promise<Batch[]> {
  const since = new Date(Date.now() - hours * 3600e3).toISOString();
  const [ms, undone] = await Promise.all([store.uploadMovements(since), store.getSetting<string[]>(UNDONE_KEY)]);
  const skip = new Set(undone ?? []);
  const map = new Map<string, Batch>();
  for (const m of ms) {
    const key = batchKey(m);
    if (skip.has(key)) continue;
    const b = map.get(key) ?? { key, who: m.staff_name, at: m.at, added: 0, moved: 0, updated: 0 };
    if (m.action === 'gate-in') b.added++;
    else if (m.action === 'move') b.moved++;
    else if (m.action === 'update') b.updated++;
    map.set(key, b);
  }
  return [...map.values()].sort((a, b) => b.at.localeCompare(a.at));
}

function tagFrom(detail: string | null): TagKey | null | undefined {
  const m = detail?.match(/(?:^|, )tag: ([a-z()]+)/);
  if (!m) return undefined;
  return m[1] === '(none)' ? null : (m[1] as TagKey);
}

export async function undoBatch(store: Store, key: string, who: string) {
  const all = await store.uploadMovements(new Date(Date.now() - 7 * 864e5).toISOString());
  const batch = all.filter((m) => batchKey(m) === key);
  if (!batch.length) throw new Error('That upload was not found (it may already be undone).');
  const minId = Math.min(...batch.map((m) => m.id));
  const ids = [...new Set(batch.map((m) => m.container_id))];
  const history = await store.movementsFor(ids);
  const at = new Date().toISOString();
  const op = () => ({ opId: crypto.randomUUID(), at });
  const res = { removed: 0, movedBack: 0, coloursBack: 0, skipped: [] as string[], kept: 0 };

  for (const id of ids) {
    const mine = batch.filter((m) => m.container_id === id).sort((a, b) => a.id - b.id);
    const before = history.filter((m) => m.container_id === id && m.id < minId);
    const after = history.filter((m) => m.container_id === id && m.id > minId && batchKey(m) !== key && !/(sheet upload|undo upload)\)$/i.test(m.staff_name));
    const c = await store.getContainer(id);
    if (!c) continue;

    const gateIn = mine.find((m) => m.action === 'gate-in');
    if (gateIn) {
      if (after.length) {
        res.skipped.push(`${id} (changed on the board since)`);
        continue;
      }
      if (!before.length) {
        await store.deleteContainer(id);
        res.removed++;
      } else {
        // It had been on the board before and gone; send it back out.
        await store.apply({ ...op(), type: 'gate-out', container: id }, who);
        res.removed++;
      }
      continue;
    }

    const move = mine.find((m) => m.action === 'move');
    if (move?.from_place) {
      const lastPlace = [...history].filter((m) => m.container_id === id && m.to_place).at(-1)?.to_place;
      if (c.active && `${c.zone}/${c.slot}` === move.to_place && lastPlace === move.to_place) {
        const [zone, slot] = move.from_place.split('/');
        // The Bunker sheet can move a container between boards (Visy 20' is interstate); the log keeps only the new board.
        const board = zone !== 'tray' && isValidPlace(c.board, zone, slot) ? c.board : isValidPlace('import-export', zone, slot) ? 'import-export' : c.board;
        const r = await store.apply({ ...op(), type: 'move', container: id, board, zone, slot } as Op, who);
        if (r.ok) res.movedBack++;
        else res.skipped.push(`${id} (${r.error})`);
      } else res.skipped.push(`${id} (moved on the board since)`);
    }

    const upd = mine.find((m) => m.action === 'update' && tagFrom(m.detail) !== undefined);
    if (upd && c.active) {
      const prev = [...before].reverse().map((m) => (m.action === 'update' ? tagFrom(m.detail) : undefined)).find((x) => x !== undefined);
      const back = prev ?? null;
      if (c.tag !== back) {
        const r = await store.apply({ ...op(), type: 'update', container: id, fields: { tag: back } }, who);
        if (r.ok) res.coloursBack++;
      }
    }
    if (mine.some((m) => m.action === 'update' && !/tag:/.test(m.detail ?? ''))) res.kept++;
  }

  const undone = (await store.getSetting<string[]>(UNDONE_KEY)) ?? [];
  await store.setSetting(UNDONE_KEY, [...undone.slice(-200), key]);
  return res;
}
