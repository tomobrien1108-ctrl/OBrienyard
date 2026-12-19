// What each person can use in the Dock bookings app. Set under Bays & carriers > Users and sign in.
//   forklift    Forklift view: only the Forklift screen (their bay's trucks and the check sheet).
//   supervisor  Bookings, Dock timeline, Driver check-in and Forklift. Can't change bays, carriers or users.
//   super       Super user: everything, including Bays & carriers and adding sign-in users.
// A Super user is the same person as a yard board Manager (is_admin), so the two can't disagree.
export const DOCK_ROLES = ['forklift', 'supervisor', 'super'] as const;
export type DockRole = (typeof DOCK_ROLES)[number];
export const isDockRole = (r: unknown): r is DockRole => typeof r === 'string' && (DOCK_ROLES as readonly string[]).includes(r);

export function dockRoleOf(s: { is_admin?: boolean; dock_role?: string | null }): DockRole {
  if (s.is_admin) return 'super';
  return s.dock_role === 'forklift' ? 'forklift' : 'supervisor';
}
