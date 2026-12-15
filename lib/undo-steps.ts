import { newOpId } from './sync';
import type { Container, Op } from './types';

// Excel-style undo for changes made on this tablet: each change remembers how to put things back.
// A step is skipped (not undone) if the container has changed since, e.g. someone else moved it.

export type UndoStep = {
  id: string;
  label: string; // e.g. "move of OOCU6323280"
  container: string;
  // What the container should look like now, if nothing else has touched it.
  expect: { present: false } | { present: true; zone?: string; slot?: string };
  make: () => Op[]; // the changes that put it back, built at undo time
};

const UPDATE_KEYS = ['customer', 'line', 'tag', 'eta', 'reused_at', 'notes', 'size', 'import_weight', 'export_weight', 'load'] as const;

// How to undo `op`, given the container as it was just before (`before`). Null if it can't be undone.
export function stepFor(op: Op, before: Container | undefined): UndoStep | null {
  const id = op.container;
  const stamp = () => ({ opId: newOpId(), at: new Date().toISOString() });
  const step = (label: string, expect: UndoStep['expect'], make: () => Op[]): UndoStep => ({ id: newOpId(), label: `${label} ${id}`, container: id, expect, make });

  if (op.type === 'move') {
    if (!before) return null;
    const c = before;
    return step('move of', { present: true, zone: op.zone, slot: op.slot }, () => {
      const ops: Op[] = [{ ...stamp(), type: 'move', container: id, board: c.board, zone: c.zone, slot: c.slot }];
      // Moving into Export marks it reused; take that back too.
      if (op.zone === 'export' && !c.reused_at) ops.push({ ...stamp(), type: 'update', container: id, fields: { reused_at: null } });
      return ops;
    });
  }
  if (op.type === 'gate-in') {
    if (before) return null;
    return step('gate in of', { present: true }, () => [{ ...stamp(), type: 'gate-out', container: id }]);
  }
  if (op.type === 'gate-out') {
    if (!before) return null;
    const c = before;
    return step('gate out of', { present: false }, () => {
      const ops: Op[] = [{ ...stamp(), type: 'gate-in', container: id, board: c.board, zone: c.zone, slot: c.slot, customer: c.customer, line: c.line, eta: c.eta, tag: c.tag, size: c.size ?? null, import_weight: c.import_weight ?? null, load: c.load ?? null }];
      // A gate in clears these (and dates reuse in Export), so put back the ones it had.
      const fields: Extract<Op, { type: 'update' }>['fields'] = {};
      if (c.reused_at || c.zone === 'export') fields.reused_at = c.reused_at;
      if (c.notes) fields.notes = c.notes;
      if (c.export_weight != null) fields.export_weight = c.export_weight;
      if (Object.keys(fields).length) ops.push({ ...stamp(), type: 'update', container: id, fields });
      return ops;
    });
  }
  if (op.type === 'update') {
    if (!before) return null;
    const old: Record<string, unknown> = {};
    let changed = false;
    for (const k of UPDATE_KEYS) {
      if (!(k in op.fields)) continue;
      const was = before[k] ?? null;
      old[k] = was;
      if (was !== (op.fields[k] ?? null)) changed = true;
    }
    if (!changed) return null;
    return step('change to', { present: true }, () => [{ ...stamp(), type: 'update', container: id, fields: old as Extract<Op, { type: 'update' }>['fields'] }]);
  }
  return null;
}

// Is the container still as this step left it?
export function stillAsLeft(step: UndoStep, now: Container | undefined): boolean {
  if (!step.expect.present) return !now;
  if (!now) return false;
  if (step.expect.zone != null && (now.zone !== step.expect.zone || now.slot !== step.expect.slot)) return false;
  return true;
}
