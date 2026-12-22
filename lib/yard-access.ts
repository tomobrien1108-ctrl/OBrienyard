import 'server-only';
import { getStore } from './store';
import { yardOK } from './roles';
import type { Session } from './types';

// Read fresh: can this person change the yard board right now? (Not Forklift view, not view only, not removed.)
export async function canChangeYard(s: Session | null) {
  if (!s?.canMove) return false;
  const p = await getStore().getStaff(s.sub);
  if (p) s.name = p.name; // their name may have changed since they signed in
  return !!p && p.can_move !== false && yardOK(p);
}
