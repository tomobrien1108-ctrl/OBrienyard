// What each person can use in the Dock bookings app. Set under Bays & carriers > Users and sign in.
//   view        View only: Bookings and Dock timeline, can't change anything.
//   booker      Booker: Bookings and Dock timeline, makes and changes bookings.
//   forklift    Forklift view: only the Forklift screen (their bay's trucks and the check sheet).
//   supervisor  Bookings, Dock timeline and Forklift (no Dashboard or Driver check-in).
//   super       Super user: everything, including Bays & carriers and adding sign-in users.
// A Super user is the same person as a yard board Manager (is_admin), so the two can't disagree.
export const DOCK_ROLES = ['view', 'booker', 'forklift', 'supervisor', 'super'] as const;
export type DockRole = (typeof DOCK_ROLES)[number];
export const isDockRole = (r: unknown): r is DockRole => typeof r === 'string' && (DOCK_ROLES as readonly string[]).includes(r);

// The yard board and the Driver portal are separate from the dock app. Managers / Super users always get both.
// Forklift view never gets either: their PIN only opens the Forklift screen, even if someone calls the server directly.
type Who = { is_admin?: boolean; dock_role?: string | null };
export const yardOK = (s: Who & { yard_access?: boolean | null }) => !!s.is_admin || (dockRoleOf(s) !== 'forklift' && s.yard_access !== false);
export const portalOK = (s: Who & { portal_access?: boolean | null }) => !!s.is_admin || (dockRoleOf(s) !== 'forklift' && s.portal_access !== false);

export function dockRoleOf(s: { is_admin?: boolean; dock_role?: string | null }): DockRole {
  if (s.is_admin) return 'super';
  return isDockRole(s.dock_role) && s.dock_role !== 'super' ? s.dock_role : 'supervisor';
}
