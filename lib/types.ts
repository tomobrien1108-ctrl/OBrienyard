import type { TagKey } from './config';

export type Container = {
  id: string; // container number, e.g. OOCU6323280
  board: string;
  zone: string;
  slot: string;
  customer: string | null;
  line: string | null;
  tag: TagKey | null; // loading colour
  eta: string | null; // YYYY-MM-DD
  reused_at: string | null; // YYYY-MM-DD, set when it first goes to Export
  notes: string | null;
  size?: '20' | '40' | null; // feet
  import_weight?: number | null; // tonnes
  export_weight?: number | null; // tonnes
  load?: 'full' | 'empty' | null; // set on the board; when not set, see loadOf() in config
  updated_at: string;
  updated_by: string | null;
};

export type Movement = {
  id: number;
  container_id: string;
  board: string;
  action: 'gate-in' | 'move' | 'gate-out' | 'update';
  from_place: string | null;
  to_place: string | null;
  detail: string | null;
  staff_name: string;
  at: string; // when it happened on the device
};

export type Staff = { id: string; name: string; packer_id?: string | null; mobile?: string | null; can_move: boolean; is_admin: boolean; email?: string | null; has_password?: boolean; has_totp?: boolean; dock_role?: string | null; yard_access?: boolean | null; portal_access?: boolean | null };
// Email + password sign in (computers). email: null removes it; password: null keeps the current one.
// dockRole: what they can use in the Dock bookings app (undefined = leave as is). A Super user is set with isAdmin.
export type StaffLogin = { packerId?: string | null; mobile?: string | null; email?: string | null; password?: string | null; dockRole?: 'view' | 'booker' | 'requester' | 'forklift' | 'supervisor'; yardAccess?: boolean; portalAccess?: boolean };

export type Op =
  | { opId: string; at: string; type: 'gate-in'; container: string; board: string; zone: string; slot: string; customer?: string | null; line?: string | null; eta?: string | null; tag?: TagKey | null; size?: '20' | '40' | null; import_weight?: number | null; load?: 'full' | 'empty' | null }
  | { opId: string; at: string; type: 'move'; container: string; board: string; zone: string; slot: string }
  | { opId: string; at: string; type: 'gate-out'; container: string; truck?: string | null; dest?: string | null; out?: 'dehire' | 'export' | null; export_weight?: number | null }
  | { opId: string; at: string; type: 'update'; container: string; fields: Partial<Pick<Container, 'customer' | 'line' | 'tag' | 'eta' | 'reused_at' | 'notes' | 'size' | 'import_weight' | 'export_weight' | 'load'>> };

export type OpResult = { opId: string; ok: boolean; error?: string };

export type BoardState = { containers: Container[]; movements: Movement[]; demo: boolean };

export type Session = { sub: string; name: string; canMove: boolean; isAdmin: boolean };
export type { DockRole } from './roles';
