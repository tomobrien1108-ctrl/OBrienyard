'use client';
// Offline-first sync for the board.
// Every change is saved to this device first (localStorage), shown straight away,
// and sent to the server when there is signal. Each change has its own id, so
// sending it twice never logs it twice.

import type { BoardState, Container, Op, OpResult } from './types';

const QUEUE_KEY = 'yard-queue-v1';
const CACHE_KEY = 'yard-cache-v1';

export type Me = { name: string; canMove: boolean; isAdmin?: boolean; portal?: boolean };
export type Cached = BoardState & { me: Me; fetchedAt: string };

export function loadQueue(): Op[] {
  try {
    return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
  } catch {
    return [];
  }
}
export function saveQueue(q: Op[]) {
  try {
    localStorage.setItem(QUEUE_KEY, JSON.stringify(q));
  } catch {}
}
export function loadCache(): Cached | null {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
  } catch {
    return null;
  }
}
export function saveCache(c: Cached) {
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(c));
  } catch {}
}
export function clearCache() {
  try {
    localStorage.removeItem(CACHE_KEY);
  } catch {}
}

export function newOpId(): string {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  // Older tablets without randomUUID.
  const b = (globalThis.crypto as Crypto).getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Show queued changes on top of the last known server state.
export function applyPending(containers: Container[], queue: Op[], me: string): Container[] {
  const map = new Map(containers.map((c) => [c.id, { ...c }]));
  const now = new Date().toISOString();
  for (const op of queue) {
    const id = op.container.replace(/\s/g, '').toUpperCase();
    const c = map.get(id);
    if (op.type === 'move' && c) {
      Object.assign(c, { board: op.board, zone: op.zone, slot: op.slot, updated_at: now, updated_by: me });
      if (op.zone === 'export' && !c.reused_at) c.reused_at = op.at.slice(0, 10);
    } else if (op.type === 'gate-in' && !c) {
      map.set(id, { id, board: op.board, zone: op.zone, slot: op.slot, customer: op.customer ?? null, line: op.line ?? null, tag: op.tag ?? null, eta: op.eta ?? null, reused_at: null, notes: null, size: op.size ?? null, import_weight: op.import_weight ?? null, export_weight: null, load: op.load ?? null, updated_at: now, updated_by: me });
    } else if (op.type === 'gate-out') {
      map.delete(id);
    } else if (op.type === 'update' && c) {
      Object.assign(c, op.fields);
    }
  }
  return [...map.values()];
}

export type SendResult = { kind: 'ok'; results: OpResult[] } | { kind: 'offline' } | { kind: 'signed-out' } | { kind: 'error' };

export async function sendOps(ops: Op[]): Promise<SendResult> {
  try {
    const r = await fetch('/api/ops', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ops }) });
    if (r.status === 401) return { kind: 'signed-out' };
    if (!r.ok) return { kind: 'error' };
    return { kind: 'ok', ...(await r.json()) };
  } catch {
    return { kind: 'offline' };
  }
}

export async function fetchBoard(): Promise<{ kind: 'ok'; data: Cached } | { kind: 'offline' } | { kind: 'signed-out' } | { kind: 'leaving' } | { kind: 'error'; message?: string }> {
  try {
    const r = await fetch('/api/board', { cache: 'no-store' });
    if (r.status === 401) return { kind: 'signed-out' };
    // Signed in, but only for the dock app: go there instead.
    if (r.status === 403 && (await r.clone().json().catch(() => null))?.error === 'no-yard') {
      clearCache();
      location.replace('/dock');
      return { kind: 'leaving' };
    }
    if (!r.ok) return { kind: 'error', message: (await r.json().catch(() => null))?.error ?? `Server problem (code ${r.status})` };
    const data = await r.json();
    return { kind: 'ok', data: { ...data, fetchedAt: new Date().toISOString() } };
  } catch {
    return { kind: 'offline' };
  }
}

export const ERROR_TEXT: Record<string, string> = {
  'slot-full': 'that spot already has a container in it',
  'already-in-yard': 'it is already on the board',
  'not-found': 'it is no longer on the board',
  'bad-place': 'that spot no longer exists',
  'bad-container-number': 'the container number looks wrong',
  'view-only': 'your sign-in is view only',
  'bad-op': 'the change was not understood',
};
